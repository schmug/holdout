// CI Worker for Holdout's merge gate. Pipelines start from the `cf.artifacts.repo.pushed` trigger on the
// intake repo (wrangler.jsonc); this Worker only exports the durable bindings and a health check.
import { CiSandbox } from '@cloudflare/ci/worker';
import type { Bindings } from '../env';

export { CiSandbox };
export { CI } from '../cloudflare.ci';

export default {
  fetch: (request: Request) =>
    new URL(request.url).pathname === '/health' ? Response.json({ ok: true, service: 'holdout-gate-ci' }) : new Response('not found', { status: 404 }),
} satisfies ExportedHandler<Bindings>;
