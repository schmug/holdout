// Required checks of Holdout's merge gate (core/worker/docs/merge-gate.md).
//
// Invariants (guardrail code; changes need Schmug's approval, and take effect only when the owner deploys):
//   - Runs only for refs/heads/land/* pushes to the intake repo; the checkout is the event's exact SHA, detached.
//   - The verdict of each check is the runner's outcome as seen by this orchestrator (exit status),
//     never anything the candidate prints. Reports go to the gate from a Workflow step here, over the
//     GATE service binding; the Sandbox gets no binding, no secret, and no write token.
//   - No `cache` on check runners: a cache hit skips the command (it would report a pass without running).
//   - CHECKS names and PIPELINE must match the gate's GATE_REQUIRED_CHECKS and GATE_PIPELINE.
import { CIWorkflow, isCiRunnerFailure } from '@cloudflare/ci';
import type { CiContext, CiParams, CloudflareArtifacts, CiRunnerResult } from '@cloudflare/ci';
import { cloudflareArtifacts } from '@cloudflare/ci/worker/source-control';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Bindings } from './env';

export const PIPELINE = 'holdout-ci@1';
export const INTAKE = { owner: 'default', repo: 'holdout-work' };
const INSTALL = 'for p in core/git core/recipes core/scenario core/worker; do (cd "$p" && npm ci --no-audit --no-fund) || exit 1; done';
export const CHECKS = [
  { name: 'worker-unit', command: 'cd core/worker && npm test' },
  { name: 'worker-typecheck', command: 'cd core/worker && npm run typecheck' },
  { name: 'git', command: 'cd core/git && npm test' },
  { name: 'recipes', command: 'cd core/recipes && npm test' },
  { name: 'emulator', command: 'cd emulator && npm test' },
] as const;

type Status = 'success' | 'failure' | 'error';
const verdict = (e: unknown): Status => (isCiRunnerFailure(e) ? 'failure' : 'error');

export class CI extends CIWorkflow<CloudflareArtifacts, Bindings> {
  // Application-level filter in addition to the trigger filter in wrangler.jsonc.
  static override getProvider() {
    return cloudflareArtifacts(INTAKE);
  }

  protected async pipeline(event: WorkflowEvent<CiParams<CloudflareArtifacts>>, step: WorkflowStep, ci: CiContext): Promise<void> {
    const { sha, ref } = event.payload;
    if (!ref.startsWith('refs/heads/land/') || !/^[0-9a-f]{40}$/.test(sha)) return;
    const report = (check: string, status: Status) =>
      step.do(`report ${check}`, async () => {
        const r = await this.env.GATE.report({ sha, check, status, runId: `${event.instanceId}:${check}`, pipeline: PIPELINE });
        return { accepted: r.accepted, stale: !!r.stale, reason: r.reason ?? null };
      });

    let deps: CiRunnerResult;
    try {
      deps = await ci.runner({ name: 'install', command: INSTALL });
    } catch (e) {
      for (const c of CHECKS) await report(c.name, verdict(e));
      return;
    }
    await Promise.all(
      CHECKS.map(async (c) => {
        let status: Status = 'success';
        try {
          await deps.runner({ name: c.name, command: c.command });
        } catch (e) {
          status = verdict(e);
        }
        await report(c.name, status);
      }),
    );
  }
}
