"""Calibration checks: does the codebase/conflict model reproduce the cited observations?

Everything here is Monte Carlo on the codebase model only (no event simulation), so it
runs in seconds and documents *why* the conflict parameters have the values they have.
"""
from __future__ import annotations

import math
import random

from .codebase import Codebase
from .params import Params

# cited targets
UBER_STALENESS = [(1.0, 0.10), (10.0, 0.20)]      # hours stale -> P(breaks main), EuroSys'19
UBER_LANDINGS_PER_H = 100                          # ASSUMED: "hundreds of changes per hour"
AGENTICFLICT_RATE = 0.2767                         # 29,609 / 107,026 agent PRs conflicted
INTRA_AGENT_PAIR_RATE = 0.198                      # concurrent intra-agent PR pairs (arXiv 2607.04697)


def _marginals(cb: Codebase, n: int):
    pi = [0.0] * cb.n_files
    rho = [0.0] * cb.n_modules
    for _ in range(n):
        fs, _h = cb.sample_task()
        for f in fs:
            pi[f] += 1
        for m in {cb.module_of[f] for f in fs}:
            rho[m] += 1
    return [x / n for x in pi], [x / n for x in rho]


def concentration(p: Params, n: int = 60000, seed: int = 11) -> dict:
    cb = Codebase(p, random.Random(seed))
    touches = [0] * cb.n_files
    ks, nmods = [], []
    for _ in range(n):
        fs, _h = cb.sample_task()
        ks.append(len(fs))
        nmods.append(len({cb.module_of[f] for f in fs}))
        for f in fs:
            touches[f] += 1
    tot = sum(touches)
    srt = sorted(touches, reverse=True)
    acc, n80 = 0, 0
    for x in srt:
        acc += x
        n80 += 1
        if acc >= 0.8 * tot:
            break
    ks.sort()
    nmods.sort()
    _, loads16 = cb.partition(16)
    return {
        "files": p.n_files, "modules": cb.n_modules,
        "share_of_files_with_80pct_of_touches": n80 / p.n_files,
        "hottest_file_touched_by_share_of_changes": srt[0] / n,
        "median_files_per_change": ks[len(ks) // 2],
        "mean_files_per_change": sum(ks) / n,
        "median_modules_per_change": nmods[len(nmods) // 2],
        "share_single_module": sum(1 for x in nmods if x == 1) / n,
        "hottest_module_share": max(cb.mod_w),
        "max_lane_share_16_lanes": max(loads16),
        "lane_speedup_cap_16": 1.0 / max(loads16),
    }


def textual(p: Params, seed: int = 3, n_pairs: int = 30000) -> dict:
    """Pairwise and per-PR textual conflict rates implied by h_text."""
    out = {"h_text": p.h_text}
    for F in (1000, p.n_files):
        q = p.with_(n_files=F)
        cb = Codebase(q, random.Random(seed))
        sh = []
        for _ in range(n_pairs):
            a = set(cb.sample_task()[0])
            b = set(cb.sample_task()[0])
            sh.append(len(a & b))
        out[f"pair_share_file_F{F}"] = sum(1 for s in sh if s) / n_pairs
        out[f"pair_conflict_F{F}"] = sum(1 - (1 - p.h_text) ** s for s in sh) / n_pairs
    # per-PR conflict vs number of merges that land while it is open (1k-file repo)
    q = p.with_(n_files=1000)
    cb = Codebase(q, random.Random(seed + 1))
    pi, _ = _marginals(cb, 60000)
    probe = [cb.sample_task()[0] for _ in range(4000)]
    curve = []
    for nm in (1, 2, 5, 10, 20, 50):
        tot = 0.0
        for fs in probe:
            # expected (1-h)^(#landings touching each of my files), landings independent
            surv = 1.0
            for f in fs:
                surv *= (1 - pi[f] * p.h_text) ** nm
            tot += 1 - surv
        curve.append((nm, tot / len(probe)))
    out["per_pr_conflict_vs_merges_F1000"] = curve
    # merges needed to reach AgenticFlict's 27.67%
    lo, hi = 0.5, 200.0
    for _ in range(40):
        mid = (lo + hi) / 2
        tot = 0.0
        for fs in probe:
            surv = 1.0
            for f in fs:
                surv *= (1 - pi[f] * p.h_text) ** mid
            tot += 1 - surv
        if tot / len(probe) < AGENTICFLICT_RATE:
            lo = mid
        else:
            hi = mid
    out["merges_open_to_match_agenticflict_F1000"] = (lo + hi) / 2
    out["note"] = ("The 19.8% intra-agent pair rate cannot be reached by *random* task pairs "
                   "(even h=1 gives the share-a-file rate); it implies correlated tasks. "
                   "h_text is therefore anchored on AgenticFlict's per-PR rate.")
    return out


def semantic(p: Params, seed: int = 5) -> dict:
    """Staleness -> P(semantic break) implied by q_file/q_mod/q_far and the fragility mix."""
    cb = Codebase(p, random.Random(seed))
    pi, rho = _marginals(cb, 120000)
    exp = []
    for _ in range(5000):
        fs, _h = cb.sample_task()
        ms = {cb.module_of[f] for f in fs}
        pf = 1 - math.prod(1 - pi[f] for f in fs)
        pm = max(0.0, 1 - math.prod(1 - rho[m] for m in ms) - pf)
        exp.append((pf, pm))
    a, fhi = p.frag_share, p.frag_mult
    flo = (1 - a * fhi) / (1 - a)

    def curve(qf, qm, qr, mix=True, ns=(10, 30, 100, 300, 1000, 3000)):
        res = []
        for n in ns:
            tot = 0.0
            for pf, pm in exp:
                r = pf * qf + pm * qm + (1 - pf - pm) * qr
                if mix:
                    tot += a * (1 - (1 - min(1.0, r * fhi)) ** n) + (1 - a) * (1 - (1 - r * flo) ** n)
                else:
                    tot += 1 - (1 - r) ** n
            res.append((n, tot / len(exp)))
        return res

    model = curve(p.q_file, p.q_mod, p.q_far, True)
    homog = curve(p.q_file, p.q_mod, p.q_far, False)
    targets = [(h * UBER_LANDINGS_PER_H, v) for h, v in UBER_STALENESS]
    at = dict(curve(p.q_file, p.q_mod, p.q_far, True, ns=[int(n) for n, _ in targets]))
    return {
        "q_file": p.q_file, "q_mod": p.q_mod, "q_far": p.q_far,
        "frag_share": a, "frag_mult": fhi, "frag_low_mult": flo,
        "assumed_uber_landings_per_hour": UBER_LANDINGS_PER_H,
        "targets_landings_to_pbreak": targets,
        "model_at_targets": sorted(at.items()),
        "model_curve": model, "homogeneous_curve_same_q": homog,
    }


def bounds(p: Params) -> dict:
    """First-order capacity bounds (landings/hour) for one trunk."""
    T = p.t_test_median
    w_cas = (p.t_fetch + p.t_rebase + p.t_push) * 60.0          # seconds
    return {
        "serial_cap_per_h": 60.0 / T,
        "uber_serial_example_hours": 1000 * 30 / 60.0,           # 1000 changes x 30 min
        "batched_cap_per_h_no_failures": p.batch_size * p.spec_depth * 60.0 / T,
        "cas_retest_cap_per_h": 60.0 / (T * 0.7 + p.t_fetch + p.t_push),
        "cas_noretest_race_window_s": w_cas,
        "cas_noretest_cap_per_h": 3600.0 / w_cas,
        "artifacts_git_rps_per_repo": p.git_rate_per_s,
        "artifacts_cp_rps_per_namespace": p.cp_rate_per_s,
        "forks_per_s_per_namespace": p.cp_rate_per_s / p.req_fork_cp,
        "offered_per_agent_per_h": 60.0 / p.mean_t_work,
    }


def run(p: Params | None = None) -> dict:
    p = p or Params()
    return {"concentration": concentration(p), "textual": textual(p),
            "semantic": semantic(p), "bounds": bounds(p)}
