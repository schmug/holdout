#!/usr/bin/env node
// Runs a roster of scripted agents concurrently against an holdout Worker.
//
//   node agents/swarm.mjs --api http://127.0.0.1:8788 --project demo [--scenario ../scenario]
//                         [--feedback results/agent-feedback.jsonl] [--only alice,bob]
//
// Each agent is an async loop (agents/agent.mjs) in this process; their git work runs in child
// git processes. Log lines are JSON, one per event, prefixed with the agent name on stdout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runAgent, IntentWatcher } from './agent.mjs';
import { performLocal } from './perform-local.mjs';
import { loadRoster } from './roster.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function defaultPerform({ claim, variant, agent, workdir, gitEnv }) {
  if (typeof variant.apply === 'function') return performLocal({ claim, agent, recipeName: variant.name ?? 'recipe', recipe: variant, post: variant.postSource ?? null });
  const { performAttempt } = await import(pathToFileURL(path.join(HERE, '..', '..', 'recipes', 'src', 'perform-attempt.mjs')).href);
  return performAttempt({
    remote: claim.remote,
    token: claim.token,
    base: claim.base,
    intent: claim.intent,
    recipeSource: variant.recipeSource,
    recipePath: variant.recipePath,
    postSource: variant.postSource,
    postPath: variant.postPath,
    agent,
    attemptId: claim.attemptId,
    recipeKind: variant.kind ?? 'codemod',
    summary: variant.summary,
    workdir,
    gitEnv,
  });
}

export async function runSwarm({ api, project, profiles, perform = defaultPerform, signal, feedbackFile, write = (s) => process.stdout.write(s), pollMs = 100, receipts = true }) {
  const t0 = Date.now();
  const fb = feedbackFile ? fs.openSync(feedbackFile, 'a') : null;
  const line = (name, obj) => write(`${String(((Date.now() - t0) / 1000).toFixed(1)).padStart(6)}s ${name.padEnd(11)} ${JSON.stringify(obj)}\n`);
  const watcher = new IntentWatcher(api, project, { pollMs }).start();
  const results = await Promise.all(
    profiles.map((p) =>
      runAgent({
        api,
        project,
        profile: p,
        perform,
        watcher,
        signal,
        receipts,
        log: (o) => line(p.name, o),
        onFeedback: (o) => fb && fs.writeSync(fb, JSON.stringify({ t: Date.now(), ...o }) + '\n'),
      }).catch((e) => {
        line(p.name, { event: 'crashed', error: String(e?.stack || e).slice(0, 500) });
        return { crashed: true };
      }),
    ),
  );
  await watcher.stop();
  if (fb) fs.closeSync(fb);
  return Object.fromEntries(profiles.map((p, i) => [p.name, results[i]]));
}

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = arg('api', 'http://127.0.0.1:8788');
  const project = arg('project');
  if (!project) {
    console.error('--project is required');
    process.exit(2);
  }
  const scenarioDir = path.resolve(arg('scenario', path.join(HERE, '..', '..', 'scenario')));
  const only = arg('only') ? new Set(arg('only').split(',')) : null;
  let profiles = await loadRoster(scenarioDir);
  if (only) profiles = profiles.filter((p) => only.has(p.name));
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => ac.abort());
  const res = await runSwarm({ api, project, profiles, signal: ac.signal, feedbackFile: arg('feedback') });
  console.log(JSON.stringify({ swarm: 'done', results: res }));
}
