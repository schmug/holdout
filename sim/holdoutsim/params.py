"""Model parameters, strategy presets, and the provenance of every number.

Time unit everywhere: MINUTES. Rates in the Artifacts limits are converted from
requests/second.

Every field of `Params` has an entry in `SOURCES` saying where its default comes
from: CITED (taken from a source), DERIVED (computed from cited numbers),
CALIBRATED (fitted so the model reproduces a cited observation; see
calibrate.py), or ASSUMED (our judgement; listed in FINDINGS.md as something a
real measurement should replace).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, asdict, replace, fields


@dataclass
class Params:
    # ---------------------------------------------------------------- scale
    n_agents: int = 1000
    n_files: int = 20000
    module_size: int = 25            # files per module (directory / build package)
    zipf_module: float = 1.0         # module popularity exponent
    zipf_file: float = 1.0           # file popularity exponent within a module
    cross_module_p: float = 0.20     # P(each additional file comes from another module)
    k_median: float = 3.0            # files touched per change (median)
    k_sigma: float = 0.9             # lognormal sigma of files touched
    k_max: int = 60
    topology: str = "mono"           # "mono" (one repo/trunk) | "poly" (many repos)
    n_repos: int = 16                # poly only: repos the same codebase is sharded into

    # ---------------------------------------------------------------- agents
    t_work_median: float = 15.0      # minutes to produce a change
    t_work_sigma: float = 0.8
    t_resolve_median: float = 5.0    # agent time to resolve a textual conflict
    t_resolve_sigma: float = 0.7
    t_fix_median: float = 8.0        # agent time to fix a failing (semantic/intrinsic) change
    t_fix_sigma: float = 0.8
    p_agent_fix: float = 0.80        # P(agent resolves a textual conflict without a human)
    max_attempts: int = 5            # bounces before a human must replan the task
    start_stagger: float = 15.0      # agents start uniformly over [0, stagger]

    # ---------------------------------------------------------------- conflicts & quality
    h_text: float = 0.30             # P(textual conflict | two changes edit the same file)
    q_file: float = 0.040            # P(semantic conflict | pair shares a file, merges clean)
    q_mod: float = 0.020             # P(semantic conflict | pair shares a module, no file)
    q_far: float = 0.00020           # P(semantic conflict | unrelated pair)
    frag_share: float = 0.15         # share of "fragile" changes (depend on volatile internals)
    frag_mult: float = 6.5           # their semantic sensitivity vs the mean (others: (1-.15*6.5)/.85)
    p_bad: float = 0.10              # P(change fails full CI on a clean base after agent's own checks)
    p_bad_rework: float = 0.05       # same, after a rework/fix
    d_fast: float = 0.60             # P(fast checks catch an intrinsic breakage)
    d_fast_sem: float = 0.50         # P(fast checks catch a semantic conflict)
    p_flaky: float = 0.03            # P(a CI run fails spuriously)

    # ---------------------------------------------------------------- CI
    t_test_median: float = 10.0      # full suite, minutes
    t_test_sigma: float = 0.15       # run-to-run noise for one repo's suite
    t_fast_median: float = 2.0       # compile + lint + affected unit tests
    t_fast_sigma: float = 0.15
    test_capacity: int = 1000        # concurrent CI sandboxes shared by the integration system

    # ---------------------------------------------------------------- git / platform
    t_fetch: float = 2.0 / 60        # one fetch/clone over smart HTTP
    t_push: float = 1.0 / 60
    t_rebase: float = 1.0 / 60       # local rebase (no tests)
    t_merge_per_change: float = 0.5 / 60   # integrator 3-way merge per change (Durable Object)
    t_fork: float = 1.0 / 60         # control-plane fork call
    t_revert: float = 0.1            # integrator revert of a culprit from `live`
    t_revert_human: float = 1.0      # postsubmit sheriff revert on a shared main (1b)
    git_rate_per_s: float = 200.0    # Artifacts: 2,000 git requests / 10 s / repo
    git_burst: int = 2000
    cp_rate_per_s: float = 200.0     # Artifacts: 2,000 control-plane requests / 10 s / namespace
    cp_burst: int = 2000
    namespaces: int = 1              # holdout: trunk mirrored into this many namespaces
    req_fetch: int = 2               # git requests per fetch (info/refs + upload-pack)
    req_push: int = 2                # git requests per push (info/refs + receive-pack)
    req_fork_cp: int = 3             # control-plane requests per attempt (fork + token + delete)

    # ---------------------------------------------------------------- strategy
    strategy: str = "holdout"           # cas | cas_noretest | serial | batched | holdout
    batch_size: int = 8              # B: changes per full-test batch (minimum when adaptive)
    batch_max: int = 0               # two-speed: adaptive batching up to this size (0 = off)
    spec_depth: int = 4              # speculative batches in flight per lane (window)
    round_max: int = 64              # two-speed: max changes merged per integrator round
    unverified_cap: int = 0          # two-speed: max live-but-unverified changes per lane (0 = 4*B*S)
    presubmit: bool = False          # PR flows: change's own CI must pass before it may enqueue
    fork_ci: bool = False            # holdout: CI on each attempt's fork, in parallel; known culprits reverted
    two_speed: bool = False          # live (merge + fast checks) vs verified (full tests)
    fast_filter: bool = False        # run fast checks before full tests
    rederive: bool = False           # replay the change recipe on conflict
    p_rederive: float = 0.5
    t_rederive_median: float = 3.0
    t_rederive_sigma: float = 0.6
    scoped: bool = False             # scoped tests + target-aware invalidation/ordering
    lanes: int = 1                   # integration lanes (partition of modules) per trunk
    bisect: str = "binary"           # binary (sequential halving) | parallel (all prefixes at once)
    eager_revert: bool = False       # two-speed: a failing single-change batch is reverted at once
    base_on: str = "live"            # two-speed: agents start from "live" or the "verified" prefix
    wip_per_trunk: int = 0           # admission control: max claimed-not-done tasks per trunk (0 = off)
    predict_e: float = 0.0           # claim-time conflict prediction effectiveness (0 = off)
    predict_candidates: int = 4      # tasks considered per claim when predicting
    postsubmit_parallel: int = 4     # 1b: concurrent postsubmit runs on main
    push_backoff_cap_s: float = 30.0 # 1/1b: max backoff after a rejected (non-fast-forward) push

    # ---------------------------------------------------------------- run control
    seed: int = 1
    warmup: float = 90.0
    measure: float = 240.0
    sample_every: float = 5.0
    label: str = ""

    # convenience -------------------------------------------------------------
    def with_(self, **kw) -> "Params":
        return replace(self, **kw)

    @property
    def mean_t_work(self) -> float:
        return self.t_work_median * math.exp(self.t_work_sigma ** 2 / 2)

    def to_dict(self) -> dict:
        return asdict(self)


# ------------------------------------------------------------------ strategy presets
# The presets are *tuned* (results/tuning.csv): S3 and holdout use the best
# batch/window found by run.py's tuning sweep, so neither side is a strawman.

def preset(name: str, **kw) -> Params:
    base = Params(**{k: v for k, v in kw.items() if k in {f.name for f in fields(Params)}})
    if name == "cas":                 # 1: direct push to main, fetch+rebase+retest, CAS push
        p = base.with_(strategy="cas")
    elif name == "cas_noretest":      # 1b: direct push, no retest (Cursor-style "accept turbulence")
        p = base.with_(strategy="cas_noretest")
    elif name == "serial":            # 2: PR + serial merge queue
        p = base.with_(strategy="serial", batch_size=1, spec_depth=1, presubmit=True, eager_revert=True)
    elif name == "batched":           # 3: batched speculative merge queue (GitHub MQ / Zuul / bors)
        p = base.with_(strategy="batched", batch_size=kw.get("batch_size", 4),
                       spec_depth=kw.get("spec_depth", 8), bisect="binary", presubmit=True,
                       eager_revert=True)
    elif name == "holdout":              # 4: fork-per-attempt + integrator + two-speed + re-derive + lanes
        p = base.with_(strategy="holdout", two_speed=True, fast_filter=True,
                       fork_ci=kw.get("fork_ci", True),
                       rederive=kw.get("rederive", True),
                       p_rederive=kw.get("p_rederive", 0.5),
                       scoped=kw.get("scoped", True),
                       lanes=kw.get("lanes", 16 if base.topology == "mono" else 1),
                       batch_size=kw.get("batch_size", 1),
                       batch_max=kw.get("batch_max", 32),
                       spec_depth=kw.get("spec_depth", 16),
                       bisect=kw.get("bisect", "parallel"),
                       eager_revert=kw.get("eager_revert", True),
                       predict_e=kw.get("predict_e", 0.5),
                       wip_per_trunk=kw.get("wip_per_trunk", 500))
    else:
        raise ValueError(name)
    return p.with_(**{k: v for k, v in kw.items() if k in {f.name for f in fields(Params)}})


# ------------------------------------------------------------------ provenance
# status: CITED | DERIVED | CALIBRATED | ASSUMED
SOURCES = {
    "n_files": ("DERIVED", "Within the 5k-50k range requested; Artifacts caps a repo at 1 GB "
                "(developers.cloudflare.com/artifacts/platform/limits), so ~20k source files "
                "(~10 KB avg) is a large but storable monorepo. 5k/50k in results/robustness.csv."),
    "module_size": ("ASSUMED", "25 files per directory/build package."),
    "zipf_module": ("ASSUMED", "Zipf s=1 gives Pareto-like concentration (see calibration.json: "
                    "share of files receiving 80% of changes); 0.8/1.2 in results/robustness.csv."),
    "zipf_file": ("ASSUMED", "Zipf s=1 within a module."),
    "cross_module_p": ("CALIBRATED", "Agentic PRs touch a median of 1 directory and 3 files "
                       "(arXiv 2601.17627, Table 1); p=0.2 keeps the median at 1 directory."),
    "k_median": ("CITED", "Median 3 files changed per agentic PR (arXiv 2601.17627, Table 1)."),
    "k_sigma": ("ASSUMED", "Lognormal tail; ~9% of changes touch >=10 files."),
    "t_work_median": ("CITED", "OpenAI Codex: 'Most tasks take between 1 and 30 minutes' "
                      "(Introducing Codex, May 2025, via en.wikipedia.org/wiki/Codex_(AI_agent)); "
                      "median 15, sigma 0.8 puts p10~5 min, p90~42 min."),
    "t_work_sigma": ("ASSUMED", "See t_work_median."),
    "t_resolve_median": ("ASSUMED", "Agent rebases and resolves a textual conflict in ~5 min."),
    "t_fix_median": ("ASSUMED", "Agent fixes a failing change in ~8 min (about half a task)."),
    "p_agent_fix": ("ASSUMED", "Field data is far lower: humans authored 96.1% of conflict "
                    "resolutions in agent PRs, agents 3.1% (SBES 2026, 'How AI Coding Agents "
                    "Resolve Merge Conflicts'); that reflects workflows where humans merge. "
                    "0.8 assumes a fleet built to resolve its own conflicts."),
    "max_attempts": ("ASSUMED", "Five bounces then a human replans."),
    "h_text": ("CALIBRATED", "Fit so two concurrent agent changes in a ~1k-file repo conflict "
               "~19.8% of the time (intra-agent PR pairs, arXiv 2607.04697); "
               "cross-checked against AgenticFlict's 27.67% per-PR rate (arXiv 2604.03551)."),
    "q_file": ("CALIBRATED", "Semantic conflict model fit to Uber: changes 1-10 h stale have a "
               "10-20% chance of breaking main (Ananthanarayanan et al., EuroSys 2019); "
               "two potentially-conflicting changes ~5% (same paper)."),
    "q_mod": ("CALIBRATED", "See q_file."),
    "q_far": ("CALIBRATED", "See q_file."),
    "frag_share": ("CALIBRATED", "Uber's staleness curve is strongly concave (10% at 1 h, only 20% "
                   "at 10 h), which needs heterogeneous risk: a 15% fragile minority at 6.5x mean "
                   "sensitivity fits both points (calibration.json)."),
    "frag_mult": ("CALIBRATED", "See frag_share."),
    "p_bad": ("ASSUMED", "CircleCI 2025: main-branch workflow success 82.15% (so ~18% fail incl. "
              "flakes); agents self-test on their fork first, so 10% residual is assumed."),
    "p_bad_rework": ("ASSUMED", "Half of p_bad after a fix."),
    "d_fast": ("ASSUMED", "Compile/lint/affected-unit checks catch 60% of real breakages."),
    "d_fast_sem": ("ASSUMED", "Fast checks catch half of semantic conflicts (API drift => compile error)."),
    "p_flaky": ("DERIVED", "GitHub Actions: 3.2% of builds rerun and 67.7% of reruns are flaky "
                "=> >=2.2% of builds flaky (arXiv 2602.02307); Google: 1.5% of test executions "
                "flaky, 16% of tests flaky at some point (Micco, ICST 2017). 3% per CI run."),
    "t_test_median": ("CITED", "CircleCI 2025 benchmark 10 min (median workflow 2m43s, mean 11m); "
                      "Uber monorepo builds 20-40 min (EuroSys 2019). 5/30 in sensitivity + robustness."),
    "t_test_sigma": ("ASSUMED", "Run-to-run noise of one suite (cross-project spread is larger)."),
    "t_fast_median": ("ASSUMED", "~CircleCI median workflow (2m43s) for a fast lane."),
    "test_capacity": ("CITED", "Cloudflare Sandboxes GA (Apr 2026): >1,000 concurrent larger "
                      "instances, 6,000 basic, 15,000 lite on the standard plan (InfoQ, 2026-04); "
                      "Containers account default 1,500 vCPU (raisable)."),
    "t_fetch": ("ASSUMED", "Small incremental fetch ~2 s (ArtifactFS clones multi-GB repos in "
                "10-15 s: blog.cloudflare.com/artifacts-git-for-agents-beta)."),
    "t_push": ("ASSUMED", "~1 s."),
    "t_rebase": ("ASSUMED", "~1 s local rebase."),
    "t_merge_per_change": ("ASSUMED", "0.5 s per 3-way merge inside a Durable Object; a DO serves "
                           "~200-1,000 simple req/s (developers.cloudflare.com/durable-objects/"
                           "best-practices/rules-of-durable-objects)."),
    "t_fork": ("ASSUMED", "~1 s control-plane call."),
    "t_revert": ("ASSUMED", "Integrator reverts a culprit from live in ~6 s."),
    "t_revert_human": ("ASSUMED", "A sheriff/agent notices and reverts in ~1 min after detection."),
    "git_rate_per_s": ("CITED", "2,000 git requests per 10 s per artifact "
                       "(developers.cloudflare.com/artifacts/platform/limits)."),
    "cp_rate_per_s": ("CITED", "2,000 control-plane requests per 10 s per namespace (same page); "
                      "namespaces unlimited; fork() takes no namespace argument "
                      "(developers.cloudflare.com/artifacts/api/workers-binding), so fan-out "
                      "beyond one namespace needs trunk mirrors."),
    "req_fetch": ("DERIVED", "git smart-HTTP: GET info/refs + POST git-upload-pack."),
    "req_push": ("DERIVED", "git smart-HTTP: GET info/refs + POST git-receive-pack."),
    "req_fork_cp": ("ASSUMED", "fork + createToken + delete per attempt."),
    "batch_size": ("DERIVED", "Default only; presets override with tuned values (results/tuning.csv, "
                   "holdout_grid.csv). GitHub MQ allows 1-100 per group "
                   "(docs.github.com merge-queue); Shopify ran batches of 8 with 3 in flight "
                   "(shopify.engineering/successfully-merging-work-1000-developers)."),
    "spec_depth": ("DERIVED", "Default only; presets override with tuned values. GitHub MQ build "
                   "concurrency 1-100; Zuul window default 20, "
                   "floor 3, +1 on success, /2 on failure (zuul-ci.org pipeline docs); GitLab "
                   "merge trains max 20 parallel pipelines (docs.gitlab.com)."),
    "presubmit": ("CITED", "GitHub merge queue requires a PR's required checks to pass before it "
                  "can be added (docs.github.com, managing a merge queue); modeled for strategies 2-3."),
    "fork_ci": ("DERIVED", "holdout design: each attempt's fork runs its own CI in parallel with "
                "integration, so an intrinsically broken change is known without bisection."),
    "p_rederive": ("ASSUMED", "Swept 0.3/0.5/0.7/0.9; to be replaced by holdout-spike/rederive-exp."),
    "t_rederive_median": ("ASSUMED", "Replaying a recipe on a new base ~3 min."),
    "wip_per_trunk": ("DERIVED", "Picked by the joint grid (results/ngit_grid.csv). holdout grants claims, so it can "
                      "apply a Little's-law WIP limit: surplus agents wait instead of flooding a trunk."),
    "predict_e": ("CITED", "Cassandra (Kasi & Sarma, ICSE 2013) avoided most conflicts in "
                  "retrospect (e.g. 81/83, 16/17) and ~40% (91-96/235) in high-conflict "
                  "scenarios; base 0.5, swept."),
    "lanes": ("DERIVED", "Picked by the joint grid; affected-targets disjoint queues are prior art "
              "(docs.aviator.co/mergequeue/concepts/affected-targets), and Uber's conflict "
              "analyzer lets independent changes commit in parallel (EuroSys 2019)."),
    "base_on": ("ASSUMED", "Agents start from live by default (relies on failure attribution "
                "while live is red); 'verified' is the conservative variant, swept."),
    "eager_revert": ("CITED", "GitHub merge queue removes a failing PR and rebuilds the groups behind "
                     "it (docs.github.com); Zuul dequeues a failing change and re-tests the items "
                     "behind it without it. Used for strategies 2-3 (single-change groups) and holdout "
                     "(a flake then costs one re-derive)."),
    "push_backoff_cap_s": ("ASSUMED", "Agents retry rejected pushes with capped exponential backoff "
                           "(full jitter, <=30 s), as well-behaved clients do."),
    "bisect": ("DERIVED", "binary = bors-style halving; parallel = probe every prefix at once, "
               "affordable when sandboxes are elastic."),
}
