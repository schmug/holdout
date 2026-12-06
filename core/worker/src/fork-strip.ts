// Forks copy every ref of the trunk, `defaultBranchOnly` notwithstanding (real Artifacts,
// 2026-10-03): `verified`, `refs/notes/evidence`, tags. Before an agent gets a token, the Worker
// deletes every ref but `live` with the fork's initial token and checks the result; any failure
// fails the claim. This hides refs, not objects: real Artifacts serves any stored object by id, so
// nothing secret may be in git at all (hidden results are sealed: src/evidence-seal.ts).
import { ZERO_OID } from "../../git/src/index.ts";
import { discover, receivePack, type TransportOptions } from "../../git/src/transport.ts";
import { assertGitOrigin } from "./artifacts";
import type { Env } from "./env";
import { meteredGitFetch } from "./git-engine";

const KEEP = "refs/heads/live";

/** Strips `remote` to refs/heads/live; returns the refs it deleted. Throws unless only live is left. */
export async function stripFork(env: Env, remote: string, token: string): Promise<string[]> {
  assertGitOrigin(env, remote);
  const t: TransportOptions = { fetch: meteredGitFetch(env), userAgent: "holdout-worker/1", timeoutMs: 30_000 };
  const r = { url: remote, token };
  const adv = await discover(r, "git-receive-pack", t);
  const dels = [...adv.refs.entries()].filter(([ref]) => ref.startsWith("refs/") && ref !== KEEP).map(([ref, old]) => ({ ref, old, new: ZERO_OID }));
  if (dels.length) {
    const res = await receivePack(r, adv, dels, null, { atomic: false }, t);
    const bad = dels.filter((d) => !res.refs.get(d.ref)?.ok);
    if (!res.unpackOk || bad.length) throw new Error(`fork strip rejected: ${bad.map((d) => `${d.ref} ${res.refs.get(d.ref)?.reason ?? "no status"}`).join(", ") || res.unpackStatus}`);
  }
  const left = [...(await discover(r, "git-upload-pack", t)).refs.keys()].filter((ref) => ref.startsWith("refs/"));
  if (left.length !== 1 || left[0] !== KEEP) throw new Error(`fork strip left ${left.join(" ") || "no refs"}`);
  return dels.map((d) => d.ref);
}
