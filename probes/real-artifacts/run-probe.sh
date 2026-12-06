#!/usr/bin/env bash
# run-probe.sh: measure real Cloudflare Artifacts behaviour for holdout.
#
#   ./run-probe.sh                  real Artifacts; prints the operation budget and asks first
#   ./run-probe.sh --yes            same, without asking
#   ./run-probe.sh --plan-only      print the operation budget and exit (touches nothing)
#   ./run-probe.sh --cleanup-stale  delete probe-* repos left by earlier runs (asks first)
#   ./run-probe.sh --emulator       offline dry run against ../../emulator (numbers are NOT real)
#
# probe.mjs options passed through: --big-mb N --race-rounds N --samples N --fork-samples N
#                                   --max-ops N --skip LIST --deadline-min N
# Ports: --port N (probe Worker, default 8789)  --emulator-port N (default 8830)
# Env:   CLOUDFLARE_ACCOUNT_ID  choose the account when your login sees more than one
#
# Never deploys and never touches billing settings. Starts `cf dev` (and, with --emulator, the
# emulator) in their own process groups and stops exactly those groups on exit, cleaning up
# any probe repos first if the probe did not finish. Tokens never pass through this script.
# Works with the bash 3.2 that ships with macOS.

set -euo pipefail
set +x
umask 077

YES=0
EMULATOR=0
PLAN_ONLY=0
CLEANUP_STALE=0
PORT=8789
EMU_PORT=8830
EMU_ACCOUNT="0123456789abcdef0123456789abcdef"
PROBE_ARGS=()

# ---------------------------------------------------------------- output ----
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32mok\033[0m  %s\n' "$*"; }
info() { printf '        %s\n' "$*"; }
warn() { printf '    \033[33m!!\033[0m  %s\n' "$*" >&2; }
die()  { printf '\n\033[31mBLOCKED:\033[0m %s\n' "$*" >&2; exit 1; }

# Mask anything that looks like a credential before it is printed.
redact() {
	sed -E \
		-e 's/art_v[0-9]+_[A-Za-z0-9_]+(\?expires=[0-9]+)?/art_v1_<redacted>/g' \
		-e 's/(Bearer |Basic )[A-Za-z0-9._~+\/-]{8,}=*/\1<redacted>/g' \
		-e 's#(https?://)[^/@[:space:]]+@#\1<redacted>@#g'
}

while [ $# -gt 0 ]; do
	case "$1" in
		--yes|-y) YES=1; shift ;;
		--emulator) EMULATOR=1; shift ;;
		--plan-only) PLAN_ONLY=1; shift ;;
		--cleanup-stale) CLEANUP_STALE=1; shift ;;
		--port) [ $# -ge 2 ] || die "--port needs a value"; PORT="$2"; shift 2 ;;
		--emulator-port) [ $# -ge 2 ] || die "--emulator-port needs a value"; EMU_PORT="$2"; shift 2 ;;
		--big-mb|--race-rounds|--samples|--fork-samples|--max-ops|--skip|--deadline-min)
			[ $# -ge 2 ] || die "$1 needs a value"
			PROBE_ARGS+=("$1" "$2"); shift 2 ;;
		-h|--help) sed -n '2,18p' "$0"; exit 0 ;;
		*) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
	esac
done
case "$PORT" in ''|*[!0-9]*) die "--port must be a number" ;; esac
case "$EMU_PORT" in ''|*[!0-9]*) die "--emulator-port must be a number" ;; esac
[ "$PORT" != "$EMU_PORT" ] || die "--port and --emulator-port must differ"

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EMULATOR_SERVER="$PROJECT_DIR/../../emulator/server.mjs"
LOG_DIR="$PROJECT_DIR/logs"
RESULTS_DIR="$PROJECT_DIR/results"
BASE="http://127.0.0.1:${PORT}"
RUN_ID="probe-$(date -u +%Y%m%d%H%M%S)-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
LEDGER="$LOG_DIR/ledger-$RUN_ID.json"
DEV_LOG="$LOG_DIR/cf-dev-$RUN_ID.log"
EMU_LOG="$LOG_DIR/emulator-$RUN_ID.log"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/holdout-probe.XXXXXX")"
if [ "$EMULATOR" = 1 ]; then MODE=emulator; else MODE=remote; fi

# cf, the Vite plugin and Miniflare: no telemetry and no Request.cf download. In --emulator
# mode nothing in this run talks to Cloudflare at all.
export CF_SEND_TELEMETRY=false WRANGLER_SEND_METRICS=false DO_NOT_TRACK=1 CLOUDFLARE_CF_FETCH_ENABLED=false

DEV_PID=""
EMU_PID=""
PROBE_STARTED=0
PROBE_CODE=""
TARGET_ARGS=()

# --------------------------------------------------------------- helpers ----
port_listening() {
	if command -v lsof >/dev/null 2>&1; then
		lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
	else
		curl -s --noproxy '*' -o /dev/null -m 2 "http://127.0.0.1:$1/"
	fi
}

# json_get PATH: read JSON on stdin, print the value at a dotted path (exit 3 if missing).
json_get() {
	node -e '
		let s = "";
		process.stdin.on("data", (d) => (s += d)).on("end", () => {
			let v;
			try { v = JSON.parse(s); } catch { process.exit(4); }
			for (const k of process.argv[1].split(".").filter(Boolean)) v = v == null ? v : v[k];
			if (v === undefined || v === null) process.exit(3);
			process.stdout.write(typeof v === "object" ? JSON.stringify(v) : String(v));
		});
	' "$1"
}

# stop_group PID LABEL PORT: stop the process group this script started, nothing else.
# shellcheck disable=SC2329 # called from the EXIT trap
stop_group() {
	local pid="$1" label="$2" port="$3" i=0
	[ -n "$pid" ] || return 0
	if kill -0 -- "-$pid" 2>/dev/null; then
		kill -TERM -- "-$pid" 2>/dev/null || true
		while [ "$i" -lt 15 ] && kill -0 -- "-$pid" 2>/dev/null; do sleep 1; i=$((i + 1)); done
		if kill -0 -- "-$pid" 2>/dev/null; then
			warn "$label did not stop after 15 s; sending SIGKILL to its process group"
			kill -KILL -- "-$pid" 2>/dev/null || true
		fi
	fi
	wait "$pid" 2>/dev/null || true
	if port_listening "$port"; then warn "Something is still listening on port $port."; else ok "$label stopped; port $port is closed"; fi
}

worker_up() {
	case "$(curl -s --noproxy '*' -m 3 "$BASE/health" 2>/dev/null || true)" in
		*'"worker":"holdout-artifacts-probe"'*) return 0 ;;
		*) return 1 ;;
	esac
}

# shellcheck disable=SC2329 # called from the EXIT trap
audit() {
	step "Auditing for leaked credentials"
	local pattern='art_v[0-9]+_[A-Za-z0-9_]{8,}|[Aa]uthorization: *(Bearer|Basic) +[A-Za-z0-9]' hits leaks=0
	hits="$(grep -rIlE --exclude-dir=node_modules --exclude-dir=.cloudflare "$pattern" "$RESULTS_DIR" "$LOG_DIR" "$TMP_ROOT" 2>/dev/null || true)"
	if [ -n "$hits" ]; then leaks=1; warn "Token-like text found in:"; printf '%s\n' "$hits" | sed 's/^/        /' >&2; fi
	if git config --global --get-regexp '^http\..*extraheader' 2>/dev/null | grep -qi 'bearer\|art_v[0-9]'; then
		leaks=1; warn "Your global git config has an Authorization extraHeader (the probe never writes one)."
	fi
	if [ "$leaks" = 0 ]; then ok "Clean: no tokens in results/, logs/, the work directories or your global git config"; fi
	return "$leaks"
}

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
	local code=$?
	trap - EXIT INT TERM
	set +e
	if [ "$PROBE_STARTED" = 1 ] && [ "$PROBE_CODE" != 0 ] && [ "$PROBE_CODE" != 2 ] && [ -f "$LEDGER" ]; then
		if worker_up; then
			step "Making sure everything this run created is deleted"
			node "$PROJECT_DIR/probe.mjs" --cleanup-only --ledger "$LEDGER" --worker "$BASE" --mode "$MODE" \
				${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"} 2>&1 | redact | sed 's/^/        /'
		else
			warn "The probe Worker is down, so leftovers cannot be checked here. Re-run with --cleanup-stale,"
			warn "or delete them with: cf artifacts namespaces repos delete <name> --namespace default"
			warn "(names are in $LEDGER)"
		fi
	fi
	if [ -n "$DEV_PID" ] || [ -n "$EMU_PID" ]; then step "Stopping local servers"; fi
	stop_group "$DEV_PID" "cf dev" "$PORT"; DEV_PID=""
	stop_group "$EMU_PID" "emulator" "$EMU_PORT"; EMU_PID=""
	if [ "$PROBE_STARTED" = 1 ]; then audit || code=3; fi
	rm -rf "$TMP_ROOT" 2>/dev/null
	exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# ------------------------------------------------------------- preflight ----
step "Checking local tools"
command -v node >/dev/null || die "Node.js 22.18 or newer is required (https://nodejs.org/)."
NODE_OK="$(node -e 'const [a,b]=process.versions.node.split(".").map(Number);console.log(a>22||(a===22&&b>=18)?1:0)')"
[ "$NODE_OK" = 1 ] || die "Node.js $(node -v) is too old; cf needs 22.18 or newer."

if [ "$PLAN_ONLY" = 1 ]; then
	node "$PROJECT_DIR/probe.mjs" --plan-only ${PROBE_ARGS[@]+"${PROBE_ARGS[@]}"}
	exit 0
fi

command -v npm >/dev/null || die "npm is required."
command -v git >/dev/null || die "git is required."
command -v curl >/dev/null || die "curl is required."
GIT_V="$(git --version | sed -E 's/[^0-9]*([0-9]+)\.([0-9]+).*/\1 \2/')"
# shellcheck disable=SC2086 # split "MAJOR MINOR" into $1 $2 on purpose
set -- $GIT_V
{ [ "$1" -gt 2 ] || { [ "$1" -eq 2 ] && [ "$2" -ge 31 ]; }; } || die "git $1.$2 is too old; 2.31 or newer is needed (per-command auth through GIT_CONFIG_COUNT)."
ok "node $(node -v), $(git --version)"

# node_modules holds native binaries (workerd, rolldown, lightningcss): reinstall when it was
# installed on another OS or CPU, e.g. copied over from a Linux sandbox.
PLATFORM="$(uname -s)-$(uname -m)-node$(node -p 'process.versions.modules')"
MARKER="$PROJECT_DIR/node_modules/.probe-platform"
if [ ! -x "$PROJECT_DIR/node_modules/.bin/cf" ] || [ "$(cat "$MARKER" 2>/dev/null || true)" != "$PLATFORM" ]; then
	info "Installing the pinned dependencies for $PLATFORM (cf, vite, the Cloudflare Vite plugin, typescript)..."
	rm -rf "$PROJECT_DIR/node_modules"
	if [ -f "$PROJECT_DIR/package-lock.json" ]; then
		(cd "$PROJECT_DIR" && npm ci --no-fund --no-audit >/dev/null) || die "npm ci failed in $PROJECT_DIR."
	else
		(cd "$PROJECT_DIR" && npm install --no-fund --no-audit >/dev/null) || die "npm install failed in $PROJECT_DIR."
	fi
	printf '%s\n' "$PLATFORM" >"$MARKER"
fi
CF="$PROJECT_DIR/node_modules/.bin/cf"
ok "$("$CF" --version 2>/dev/null | grep -Eo 'v[0-9][^ ]*' | head -1 | sed 's/^/cf /')"

# ------------------------------------------------------- account / target ----
if [ "$MODE" = remote ]; then
	step "Checking your Cloudflare login"
	WHO="$("$CF" auth whoami 2>/dev/null || true)"
	[ "$(printf '%s' "$WHO" | json_get authenticated 2>/dev/null || echo false)" = "true" ] \
		|| die "cf is not signed in. Run 'cf auth login' (or ~/Projects/artifacts-worker/scripts/setup-artifacts.sh) first."
	[ "$(printf '%s' "$WHO" | json_get tokenValid 2>/dev/null || echo false)" = "true" ] \
		|| die "cf has stored credentials, but Cloudflare rejected them. Run 'cf auth login --force'."
	ACCOUNT_LINES="$(printf '%s' "$WHO" | json_get accounts 2>/dev/null | node -e '
		let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
			for (const a of JSON.parse(s || "[]")) {
				const id = a.id ?? a.account?.id ?? a.account_id;
				const name = a.name ?? a.account?.name ?? a.account_name ?? "";
				if (id) console.log(id + "\t" + name);
			}
		});' || true)"
	ACCOUNT_COUNT="$(printf '%s' "$ACCOUNT_LINES" | grep -c . || true)"
	[ "$ACCOUNT_COUNT" -gt 0 ] || die "No Cloudflare accounts are visible to this login."
	if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
		printf '%s\n' "$ACCOUNT_LINES" | cut -f1 | grep -qx "$CLOUDFLARE_ACCOUNT_ID" \
			|| die "CLOUDFLARE_ACCOUNT_ID=$CLOUDFLARE_ACCOUNT_ID is not one of the accounts this login can see."
	elif [ "$ACCOUNT_COUNT" -eq 1 ]; then
		CLOUDFLARE_ACCOUNT_ID="$(printf '%s\n' "$ACCOUNT_LINES" | head -1 | cut -f1)"
	else
		echo "    This login can see $ACCOUNT_COUNT accounts:"
		printf '%s\n' "$ACCOUNT_LINES" | awk -F '\t' '{printf "      %d) %s  %s\n", NR, $2, $1}'
		[ -t 0 ] || die "Several accounts are available. Re-run with CLOUDFLARE_ACCOUNT_ID=<id>."
		printf '    Pick one [1-%s]: ' "$ACCOUNT_COUNT"
		read -r PICK
		CLOUDFLARE_ACCOUNT_ID="$(printf '%s\n' "$ACCOUNT_LINES" | awk -v n="$PICK" 'NR == n' | cut -f1)"
		[ -n "$CLOUDFLARE_ACCOUNT_ID" ] || die "No account selected."
	fi
	case "$CLOUDFLARE_ACCOUNT_ID" in *[!0-9a-f]*|'') die "Unexpected account id format: $CLOUDFLARE_ACCOUNT_ID" ;; esac
	export CLOUDFLARE_ACCOUNT_ID
	ACCOUNT_NAME="$(printf '%s\n' "$ACCOUNT_LINES" | awk -F '\t' -v id="$CLOUDFLARE_ACCOUNT_ID" '$1==id {print $2}')"
	ok "Signed in as $(printf '%s' "$WHO" | json_get email 2>/dev/null || echo '<unknown>'); account ${ACCOUNT_NAME:-<unnamed>} ($CLOUDFLARE_ACCOUNT_ID)"
	WHO=""
	TARGET="REAL Artifacts in account ${ACCOUNT_NAME:-<unnamed>} ($CLOUDFLARE_ACCOUNT_ID), namespace \"default\""
	TARGET_ARGS=(--account "$CLOUDFLARE_ACCOUNT_ID")
else
	[ -f "$EMULATOR_SERVER" ] || die "--emulator needs the emulator at $EMULATOR_SERVER (it ships in the holdout-spike tree)."
	TARGET="the LOCAL EMULATOR (offline dry run; the numbers are not real)"
	TARGET_ARGS=(--git-origin "http://127.0.0.1:$EMU_PORT")
fi

# ------------------------------------------------------------- confirm ------
if [ "$CLEANUP_STALE" = 0 ]; then
	step "Plan"
	node "$PROJECT_DIR/probe.mjs" --plan-only ${PROBE_ARGS[@]+"${PROBE_ARGS[@]}"} | sed 's/^/    /'
	info ""
	info "Target: $TARGET"
	info "Repos are named $RUN_ID-*; every one is deleted at the end."
	if [ "$YES" != 1 ]; then
		[ -t 0 ] || die "Not running in a terminal, so the plan cannot be confirmed. Re-run with --yes."
		printf '\n    Proceed? [y/N] '
		read -r ANSWER
		case "$ANSWER" in y|Y|yes|YES) ;; *) echo "    Nothing was done."; exit 0 ;; esac
	fi
fi

# ------------------------------------------------------------- servers ------
mkdir -p "$LOG_DIR" "$RESULTS_DIR"
chmod 700 "$LOG_DIR"
port_listening "$PORT" && die "Port $PORT is already in use. Stop whatever listens there, or pass --port N."

if [ "$MODE" = emulator ]; then
	step "Starting the emulator on 127.0.0.1:$EMU_PORT"
	port_listening "$EMU_PORT" && die "Port $EMU_PORT is already in use. Pass --emulator-port N."
	mkdir -p "$TMP_ROOT/emulator-data"
	: >"$EMU_LOG"
	set -m
	( exec node "$EMULATOR_SERVER" --port "$EMU_PORT" --data "$TMP_ROOT/emulator-data" \
		--account "$EMU_ACCOUNT" --api-token local-dev-token ) >"$EMU_LOG" 2>&1 </dev/null &
	EMU_PID=$!
	set +m
	READY=0
	for _ in $(seq 1 30); do
		kill -0 "$EMU_PID" 2>/dev/null || break
		if grep -q "listening on http://127.0.0.1:$EMU_PORT" "$EMU_LOG" 2>/dev/null; then READY=1; break; fi
		sleep 1
	done
	[ "$READY" = 1 ] || { tail -20 "$EMU_LOG" >&2; die "The emulator did not start."; }
	ok "Emulator up (logs: ${EMU_LOG#"$PROJECT_DIR"/})"
fi

step "Starting the probe Worker (cf dev on $BASE)"
: >"$DEV_LOG"
set -m
(
	cd "$PROJECT_DIR"
	export PROBE_PORT="$PORT"
	if [ "$MODE" = emulator ]; then
		export PROBE_EMULATOR_URL="http://127.0.0.1:$EMU_PORT" PROBE_EMULATOR_ACCOUNT="$EMU_ACCOUNT"
	else
		unset PROBE_EMULATOR_URL PROBE_EMULATOR_ACCOUNT
	fi
	exec "$CF" dev
) >"$DEV_LOG" 2>&1 </dev/null &
DEV_PID=$!
set +m
READY=0
for _ in $(seq 1 120); do
	kill -0 "$DEV_PID" 2>/dev/null || break
	if worker_up; then READY=1; break; fi
	sleep 1
done
if [ "$READY" != 1 ]; then
	warn "cf dev output (redacted):"
	tail -30 "$DEV_LOG" | redact | sed 's/^/        /' >&2
	die "The probe Worker did not start. If cf dev asks for CLOUDFLARE_API_TOKEN, run 'cf auth login --force'."
fi
HEALTH="$(curl -s --noproxy '*' -m 3 "$BASE/health")"
[ "$(printf '%s' "$HEALTH" | json_get mode 2>/dev/null || true)" = "$MODE" ] \
	|| die "The Worker reports mode '$(printf '%s' "$HEALTH" | json_get mode 2>/dev/null || echo '?')', expected '$MODE'."
ok "Worker is up in $MODE mode (logs: ${DEV_LOG#"$PROJECT_DIR"/})"

# --------------------------------------------------------------- probe ------
if [ "$CLEANUP_STALE" = 1 ]; then
	step "Looking for probe repos left by earlier runs"
	node "$PROJECT_DIR/probe.mjs" --cleanup-stale --worker "$BASE" --mode "$MODE" ${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"}
	if [ "$YES" != 1 ]; then
		[ -t 0 ] || die "Not running in a terminal. Re-run with --yes to delete them."
		printf '\n    Delete the repos listed above? [y/N] '
		read -r ANSWER
		case "$ANSWER" in y|Y|yes|YES) ;; *) echo "    Nothing was deleted."; exit 0 ;; esac
	fi
	node "$PROJECT_DIR/probe.mjs" --cleanup-stale --yes --worker "$BASE" --mode "$MODE" ${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"}
	exit $?
fi

step "Running the probe ($RUN_ID)"
PROBE_STARTED=1
set +e
node "$PROJECT_DIR/probe.mjs" --yes --worker "$BASE" --mode "$MODE" ${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"} \
	--run-id "$RUN_ID" --ledger "$LEDGER" --log-dir "$LOG_DIR" --out "$RESULTS_DIR" --work-dir "$TMP_ROOT/work" \
	${PROBE_ARGS[@]+"${PROBE_ARGS[@]}"}
PROBE_CODE=$?
set -e
case "$PROBE_CODE" in
	0) ok "Probe finished; results are in results/" ;;
	2) warn "Probe finished, but some sections failed (see the results file)." ;;
	3) warn "Probe finished, but cleanup or the credential audit reported problems." ;;
	4) warn "Blocked during setup (reason above); nothing was measured. Cleanup still ran." ;;
	130) warn "Probe interrupted." ;;
	*) warn "Probe exited with code $PROBE_CODE." ;;
esac
exit "$PROBE_CODE"
