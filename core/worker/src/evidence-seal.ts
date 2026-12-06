// Evidence notes are public: forks copy refs/notes/evidence, and real Artifacts serves any stored
// object by id to any token of the fork (measured 2026-10-03, conformance step fork.strip). So a
// note keeps only what an agent may see. Everything derived from hidden tests (counts, the
// Goodhart gap, the holdout phase and facts, flags, the review gate's scores, state and reasons)
// is "sealed": kept in the TrunkDO under `sealed:<commit>`, bound to the note by an HMAC-SHA256
// with a per-project key that never leaves the Durable Object (a plain hash of small counts could
// be brute-forced).

/** Attempt-evidence fields that come from hidden tests. */
const SEALED_ATTEMPT = ["hidden", "goodhartGap", "phase", "holdout", "flags"] as const;

export interface SealedEvidence {
  attempt: Record<string, unknown>;
  checks: { hidden?: unknown };
  gate: Record<string, unknown> | null;
}

/** Splits a landing's evidence into the public part (goes into the note) and the sealed part. */
export function splitEvidence<T extends { attempt?: unknown; landing?: Record<string, unknown> }>(evidence: T): { pub: T; sealed: SealedEvidence } {
  const pub = structuredClone(evidence) as T & { attempt?: Record<string, unknown> | null; landing?: Record<string, unknown> };
  const sealed: SealedEvidence = { attempt: {}, checks: {}, gate: null };
  if (pub.attempt && typeof pub.attempt === "object") {
    for (const k of SEALED_ATTEMPT) {
      if (k in pub.attempt) {
        sealed.attempt[k] = pub.attempt[k];
        delete pub.attempt[k];
      }
    }
  }
  const landing = pub.landing;
  const checks = landing?.checks as Record<string, unknown> | undefined;
  if (checks && "hidden" in checks) {
    sealed.checks.hidden = checks.hidden;
    delete checks.hidden;
  }
  const gate = landing?.gate as Record<string, unknown> | undefined;
  if (landing && gate) {
    sealed.gate = gate;
    const judges = Array.isArray(gate.judges) ? (gate.judges as { kind?: string; model?: string; version?: string }[]) : [];
    landing.gate = {
      decision: gate.decision,
      threshold: gate.threshold ?? null,
      questions: gate.questions ?? null,
      judgedBy: judges.map((j) => `${j.kind}/${j.model}/${j.version}`),
      reviewer: (gate.review as { reviewer?: string } | undefined)?.reviewer ?? null,
      at: gate.at ?? null,
    };
  }
  return { pub, sealed };
}

export function newSealKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function hmacHex(keyHex: string, text: string): Promise<string> {
  const raw = new Uint8Array(keyHex.match(/../g)!.map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...sig].map((x) => x.toString(16).padStart(2, "0")).join("");
}
