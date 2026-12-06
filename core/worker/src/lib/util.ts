// Small shared helpers: HTTP errors and JSON responses, ids, hashing, token redaction,
// a concurrency limiter, and a durable task scheduler built on Durable Object alarms.

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** RPC-safe result for DO methods that map to HTTP statuses (thrown errors lose their class over RPC). */
export interface Reply<T = unknown> {
  status: number;
  body: T;
  headers?: Record<string, string>;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(redactTokens(body)), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Like json() but does NOT redact: only for the claim response, which must carry the agent's token. */
export function jsonWithSecret(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function reply<T>(status: number, body: T, headers?: Record<string, string>): Reply<T> {
  return headers ? { status, body, headers } : { status, body };
}

export async function readJson<T = Record<string, unknown>>(request: Request, maxBytes = 4 << 20): Promise<T> {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > maxBytes) throw new HttpError(413, `body too large (${len} bytes)`);
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "body too large");
  if (!text) return {} as T;
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as T;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "body must be a JSON object");
}

// ---------------------------------------------------------------------------------------------
// ids and hashing

export function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export const ZERO_OID = "0".repeat(40);

// ---------------------------------------------------------------------------------------------
// secrets hygiene

// Artifacts repo tokens, and holdout attempt secrets (REVIEW S6: claim response only, stored as a hash)
const TOKEN_RE = /art_v[0-9]+_[A-Za-z0-9_]{20,}(?:\?expires=\d+)?|ngat_[0-9a-f]{64}/g;

/** Replaces anything that looks like an Artifacts repo token. Applied to every log line, event and response. */
export function redactTokens<T>(value: T): T {
  if (typeof value === "string") return value.replace(TOKEN_RE, "[redacted-token]") as T;
  if (value === null || typeof value !== "object") return value;
  const text = JSON.stringify(value);
  if (!TOKEN_RE.test(text)) return value;
  TOKEN_RE.lastIndex = 0;
  return JSON.parse(text.replace(TOKEN_RE, "[redacted-token]"));
}

export function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}… [+${s.length - n} chars]`;
}

export function errMsg(e: unknown): string {
  return redactTokens(e instanceof Error ? e.message : String(e));
}

/** Console logging that can never print a token. */
export function log(scope: string, msg: string, extra?: unknown): void {
  const line = `[${scope}] ${msg}${extra === undefined ? "" : " " + JSON.stringify(extra)}`;
  console.log(redactTokens(line));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// concurrency limiter (Dynamic Workers: 4 in flight per request, 10 per Durable Object)

export class Semaphore {
  private active = 0;
  private waiters: (() => void)[] = [];
  constructor(readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
  get inFlight() {
    return this.active;
  }
}

/** Mutual exclusion for async critical sections inside one Durable Object. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// durable task scheduler on top of the single DO alarm

export interface Task {
  id: string;
  kind: string;
  due: number;
  payload?: unknown;
  /** version: changes whenever the task is (re-)added, so a run only completes the version it ran */
  v?: string;
  /** failed runs so far (at-least-once retries) */
  tries?: number;
  lastError?: string;
}

export interface TaskPolicy {
  /** runs per task before it is given up (default 6) */
  maxTries?: number;
  /** first retry delay; doubled per retry up to maxBackoffMs (defaults 250 / 8000) */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** a run failed and will be retried at `retryAt` */
  onRetry?: (t: Task, error: string, retryAt: number) => Promise<void> | void;
  /** a task failed maxTries times and was dropped: surface it (event, needs-replan, ...) */
  onGiveUp?: (t: Task, error: string) => Promise<void> | void;
}

/**
 * Durable Objects get one alarm each. Tasks multiplexes many timers onto it: tasks live in
 * storage, the alarm is armed for the earliest one, and alarm() hands due tasks to a handler.
 * A task id is unique: re-adding an id replaces it (used for debounced timers).
 *
 * Hardening (REVIEW #13): execution is at-least-once. A task stays in storage while it runs and
 * is removed only after its handler returned; a handler that throws is retried with exponential
 * backoff, and after `maxTries` failures it is dropped and reported through `onGiveUp`. A task
 * re-added (same id) while it runs gets a new version and is kept. Handlers must therefore be
 * idempotent: a crash between a handler's side effects and its completion re-runs it.
 */
export class Tasks {
  private tasks: Task[] | null = null;
  /** ids executing in this instance (an alarm that fires again meanwhile skips them) */
  private running = new Set<string>();
  constructor(private storage: DurableObjectStorage, private policy: TaskPolicy = {}) {}

  setPolicy(p: TaskPolicy): void {
    this.policy = { ...this.policy, ...p };
  }

  private async load(): Promise<Task[]> {
    if (this.tasks === null) this.tasks = ((await this.storage.get<Task[]>("__tasks")) ?? []).slice();
    return this.tasks;
  }

  async add(kind: string, payload: unknown, delayMs: number, id = `${kind}:${randomHex(4)}`): Promise<void> {
    const tasks = await this.load();
    const i = tasks.findIndex((t) => t.id === id);
    const task: Task = { id, kind, due: Date.now() + Math.max(0, delayMs), payload, v: randomHex(4), tries: 0 };
    if (i >= 0) tasks[i] = task;
    else tasks.push(task);
    await this.storage.put("__tasks", tasks);
    await this.arm();
  }

  async cancel(id: string): Promise<void> {
    const tasks = await this.load();
    const i = tasks.findIndex((t) => t.id === id);
    if (i < 0) return;
    tasks.splice(i, 1);
    await this.storage.put("__tasks", tasks);
    await this.arm();
  }

  async has(id: string): Promise<boolean> {
    return (await this.load()).some((t) => t.id === id);
  }

  private async arm(): Promise<void> {
    const tasks = await this.load();
    if (tasks.length === 0) return;
    const next = Math.min(...tasks.map((t) => t.due));
    const current = await this.storage.getAlarm();
    if (current === null || next < current || current < Date.now() - 1000) await this.storage.setAlarm(next);
  }

  /** Pending tasks (a copy), for inspection and tests. */
  async list(): Promise<Task[]> {
    return (await this.load()).map((t) => ({ ...t }));
  }

  private backoff(tries: number): number {
    const base = this.policy.baseBackoffMs ?? 250;
    return Math.min(this.policy.maxBackoffMs ?? 8_000, base * 2 ** Math.max(0, tries - 1));
  }

  /** The handler returned: drop the task, unless it was re-added (new version) while it ran. */
  private async complete(t: Task): Promise<void> {
    const tasks = await this.load();
    const i = tasks.findIndex((x) => x.id === t.id && x.v === t.v);
    if (i < 0) return;
    tasks.splice(i, 1);
    await this.storage.put("__tasks", tasks);
  }

  /** The handler threw: retry later with backoff, or give up after maxTries. */
  private async fail(t: Task, error: string): Promise<void> {
    const tasks = await this.load();
    const i = tasks.findIndex((x) => x.id === t.id && x.v === t.v);
    if (i < 0) return; // re-added meanwhile: the new version runs on its own schedule
    const cur = tasks[i];
    const tries = (cur.tries ?? 0) + 1;
    if (tries >= (this.policy.maxTries ?? 6)) {
      tasks.splice(i, 1);
      await this.storage.put("__tasks", tasks);
      log("tasks", `task ${t.kind} (${t.id}) gave up after ${tries} tries: ${error}`);
      try {
        await this.policy.onGiveUp?.({ ...cur, tries, lastError: error }, error);
      } catch (e) {
        log("tasks", `onGiveUp for ${t.id} failed: ${errMsg(e)}`);
      }
      return;
    }
    const retryAt = Date.now() + this.backoff(tries);
    tasks[i] = { ...cur, tries, due: retryAt, lastError: error.slice(0, 300) };
    await this.storage.put("__tasks", tasks);
    log("tasks", `task ${t.kind} (${t.id}) failed (try ${tries}), retrying in ${retryAt - Date.now()} ms: ${error}`);
    try {
      await this.policy.onRetry?.(tasks[i], error, retryAt);
    } catch (e) {
      log("tasks", `onRetry for ${t.id} failed: ${errMsg(e)}`);
    }
  }

  /**
   * Called from alarm(): runs due tasks (concurrently) and removes each one only after its handler
   * succeeded; failed ones are rescheduled with backoff. Re-arms the alarm for whatever is left.
   * The handler gets the stored task, including `tries` (0 on the first run).
   */
  async runDue(handler: (t: Task) => Promise<void>): Promise<void> {
    const tasks = await this.load();
    const now = Date.now();
    const due = tasks.filter((t) => t.due <= now + 5 && !this.running.has(t.id)).map((t) => ({ ...t }));
    await Promise.all(
      due.map(async (t) => {
        this.running.add(t.id);
        try {
          await handler(t);
          await this.complete(t);
        } catch (e) {
          await this.fail(t, errMsg(e));
        } finally {
          this.running.delete(t.id);
        }
      }),
    );
    const rest = (await this.load()).filter((t) => !this.running.has(t.id));
    if (rest.length) {
      const next = Math.min(...rest.map((t) => t.due));
      await this.storage.setAlarm(Math.max(next, Date.now() + 1));
    }
  }
}

/**
 * Test hooks (fault injection) are honoured only offline: when the real Artifacts binding is
 * absent (the emulator stands in). Production deployments ignore them.
 */
export function testHooksEnabled(env: { ARTIFACTS?: unknown }): boolean {
  return !env.ARTIFACTS;
}

/** Consume one injected fault named `point` from a counter map; returns true when it fires. */
export function takeFault(faults: Record<string, number> | null | undefined, point: string): boolean {
  if (!faults || !(faults[point] > 0)) return false;
  faults[point]--;
  return true;
}

export function parseTrailers(message: string): Record<string, string> {
  const out: Record<string, string> = {};
  const paras = message.trim().split(/\n\s*\n/);
  const last = paras[paras.length - 1] ?? "";
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function nowIso(): string {
  return new Date().toISOString();
}
