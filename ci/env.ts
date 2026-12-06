import type { CiBindings } from '@cloudflare/ci/worker';

/** The gate's RPC surface (core/worker/src/gate-worker.ts GateEntrypoint), reached over a service binding. */
export interface GateService {
  report(r: { sha: string; check: string; status: 'success' | 'failure' | 'error' | 'pending'; runId: string; pipeline: string }): Promise<{ accepted: boolean; stale?: boolean; reason?: string }>;
}

export type Bindings = CiBindings & {
  GATE: GateService;
};

export type Env = {
  Bindings: Bindings;
  Variables: Record<string, never>;
};
