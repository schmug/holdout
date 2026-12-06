// Builds agent profiles (agents/agent.mjs) and the beat plan from the scenario package
// (../scenario: lib/load.mjs, agents.json, expected.json, intents/, recipes/).
//
// Choreography. agents.json orders each race with delayMs; on a loaded 2-core sandbox git clone
// times jitter by more than those deltas, so the outcomes that depend on landing order are made
// deterministic with explicit waits derived from expected.json:
//   - an intent that conflictsWith another claims at its delay (its fork keeps the old base) and
//     pushes only once the other intent is live (B2 coupons, B7 rates, LLM greeting);
//   - an intent expecting a re-derive (B3 receipt) or re-derived on revoke (B5 report-count)
//     pushes once the lower-order intents of its beat are live.
// The agent behaviour itself (variant, v2 fallback, delays, onlyAfterRevoke) is the roster's.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadScenario(scenarioDir) {
  const lib = await import(pathToFileURL(path.join(scenarioDir, 'lib', 'load.mjs')).href);
  return {
    dir: scenarioDir,
    lib,
    seed: lib.loadSeed(),
    intents: lib.loadIntents(),
    roster: lib.loadAgents(),
    expected: lib.loadExpected(),
  };
}

function waitsFor(sc, intentId, behavior) {
  const e = sc.expected.intents?.[intentId] ?? {};
  if (e.conflictsWith) return [e.conflictsWith];
  const it = sc.intents[intentId];
  if (behavior.expectRederive || e.rederivedOnRevoke) {
    const beat = it?.beats?.[0];
    return Object.values(sc.intents)
      .filter((o) => o.id !== intentId && o.beats?.[0] === beat && (o.order ?? 0) < (it?.order ?? 0))
      .map((o) => o.id);
  }
  return [];
}

export function profilesFrom(sc, { choreography = true } = {}) {
  return sc.roster.agents.map((a) => ({
    name: a.agentId.replace(/^agent:/, ''),
    agentId: a.agentId,
    model: a.model,
    keyId: a.keyId,
    startDelayMs: a.delayMs ?? 0,
    plan: Object.entries(a.behavior).map(([intentId, b]) => {
      const intent = sc.intents[intentId];
      const kind = b.recipeKind ?? intent?.recipeKind ?? 'codemod';
      const variant = (v) => {
        const r = sc.lib.loadRecipe(intentId, v);
        return { name: v, recipeSource: r.source, postSource: r.postSource, kind, summary: `${intent?.title ?? intentId}` };
      };
      return {
        intent: intentId,
        variants: [variant(b.variant), ...(b.v2 ? [variant(b.v2)] : [])],
        delayMs: b.delayMs ?? 0,
        onlyAfterRevoke: !!b.onlyAfterRevoke,
        minRound: b.minRound ?? 0,
        pushAfterLive: choreography ? waitsFor(sc, intentId, b) : [],
        expect: Object.fromEntries(Object.entries(b).filter(([k]) => k.startsWith('expect'))),
      };
    }),
  }));
}

export async function loadRoster(scenarioDir, opts) {
  return profilesFrom(await loadScenario(scenarioDir), opts);
}

/**
 * Beat groups in scenario order (by the lowest intent `order`). An intent that conflictsWith an
 * intent of another beat joins that beat (the LLM greeting must race alongside report-count).
 */
export function beatGroups(sc) {
  const intents = Object.values(sc.intents).sort((x, y) => (x.order ?? 0) - (y.order ?? 0));
  const beatOf = new Map(intents.map((i) => [i.id, i.beats?.[0] ?? 'misc']));
  for (const i of intents) {
    const other = sc.expected.intents?.[i.id]?.conflictsWith;
    if (other && beatOf.get(other) !== beatOf.get(i.id)) beatOf.set(i.id, beatOf.get(other));
  }
  const groups = [];
  for (const i of intents) {
    const beat = beatOf.get(i.id);
    let g = groups.find((x) => x.beat === beat);
    if (!g) groups.push((g = { beat, intents: [] }));
    g.intents.push(i);
  }
  return groups;
}
