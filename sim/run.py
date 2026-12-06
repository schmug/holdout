#!/usr/bin/env python3
"""Regenerate every result in results/ (target: < 15 minutes on 2 cores).

Stages
  A1 calibration (Monte Carlo on the codebase model)                   -> calibration.json
     tuning: batched merge queue, batch x window grid (N=100, 1k)      -> tuning.csv
     holdout joint grid over controllable knobs (WIP, lanes, batch, window) -> holdout_grid.csv
     holdout on 16 repos: WIP-per-repo sweep                              -> poly_wip.csv
  A2 holdout sensitivity: one parameter at a time around the pick         -> sensitivity.csv
  B  scale sweep: 5 strategies x N in {10..100k} x {monorepo, 16 repos} -> scale.csv
     ablation: tuned batched queue -> full holdout, one feature at a time -> ablation.csv
     robustness: holdout vs tuned batched under alternative assumptions  -> robustness.csv
  C  federation (composition of simulated trunks), charts, summary.json

Picks use one objective: maximise verified landings/h subject to <=100 human replans per
1,000 landings and p95 submit->landed <= 60 min. Prediction quality e and re-derive success p
are properties of tooling, not knobs, so they are fixed at 0.5 for picking and only swept.

Usage: python3 run.py [--quick] [--jobs N]     (--quick writes to results_quick/)
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import multiprocessing as mp
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from holdoutsim import SOURCES, Params, preset, simulate  # noqa: E402
from holdoutsim import calibrate  # noqa: E402

RES = os.path.join(HERE, "results")

# objective used to pick "recommended" settings: maximise verified landings/h subject to
# humans escalated <= 100 per 1,000 landings and p95 integration latency <= 60 minutes
MAX_HUMAN_PER_1K = 100.0
MAX_P95_MIN = 60.0


def horizon(n, quick):
    if quick:
        return dict(warmup=60.0, measure=120.0)
    return dict(warmup=120.0, measure=360.0) if n <= 1000 else dict(warmup=90.0, measure=180.0)


def seeds_for(n, quick):
    if quick:
        return [1]
    return [1, 2, 3] if n <= 1000 else ([1, 2] if n <= 10000 else [1])


def _job(spec):
    exp, name, kw, keep_ts, tag = spec
    t0 = time.time()
    r = simulate(preset(name, **kw), keep_ts=keep_ts)
    r["exp"], r["preset"], r["tag"] = exp, name, tag
    r["wall_s"] = time.time() - t0
    return r


def run_pool(specs, jobs):
    specs = sorted(specs, key=lambda s: -_cost(s))
    out = []
    if jobs <= 1:
        for s in specs:
            out.append(_job(s))
        return out
    with mp.Pool(jobs) as pool:
        for r in pool.imap_unordered(_job, specs, chunksize=1):
            out.append(r)
    return out


def _cost(spec):
    _, name, kw, _, _ = spec
    n = kw.get("n_agents", 1000)
    w = {"cas_noretest": 3.0, "cas": 1.5}.get(name, 1.0)
    if kw.get("topology") == "poly":
        w *= 1.5
    return w * math.log10(n + 10) * kw.get("measure", 360)


def write_csv(path, rows):
    rows = [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows]
    keys = []
    for r in rows:
        for k in r:
            if k not in keys:
                keys.append(k)
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keys)
        w.writeheader()
        for r in rows:
            w.writerow(r)


def mean_by(rows, keys, metrics):
    """Average replicate seeds: group by `keys`, mean (and min/max) of `metrics`."""
    groups = {}
    for r in rows:
        groups.setdefault(tuple(r[k] for k in keys), []).append(r)
    out = []
    for gk, rs in groups.items():
        d = dict(zip(keys, gk))
        d["n_seeds"] = len(rs)
        for m in metrics:
            vals = [r[m] for r in rs if isinstance(r.get(m), (int, float)) and not math.isnan(r[m])
                    and not math.isinf(r[m])]
            d[m] = sum(vals) / len(vals) if vals else float("nan")
            if m in ("landings_per_h", "lat_p95"):
                d[m + "_min"] = min(vals) if vals else float("nan")
                d[m + "_max"] = max(vals) if vals else float("nan")
        out.append(d)
    return out


def feasible(r):
    return (r["human_per_1k"] <= MAX_HUMAN_PER_1K and r["lat_p95"] <= MAX_P95_MIN
            and not math.isnan(r["landings_per_h"]))


def pick(rows, key):
    """Best value of sweep parameter `key` under the objective (feasible first)."""
    ok = [r for r in rows if feasible(r)]
    pool = ok or rows
    best = max(pool, key=lambda r: r["landings_per_h"])
    return best[key], bool(ok)


METRICS = ["landings_per_h", "offered_per_h", "efficiency", "live_per_h", "lat_p50", "lat_p95",
           "lat_mean", "lead_p50", "lead_p95", "live_p50", "live_p95", "little_R",
           "unfinished_share", "in_system_mean", "waste_agent_h_per_landing", "waste_agent_h_per_h",
           "agent_util", "human_per_1k", "human_per_h", "green_main", "verified_green",
           "escapes_per_h", "stage1_util_max", "window_occ_max", "window_occ_mean",
           "sandbox_h_per_landing", "sandbox_util", "sandbox_wait_mean_min", "text_conflicts_per_h",
           "text_conflict_per_submit", "sem_conflicts_per_h", "culprits_per_h", "bisections_per_h",
           "rederive_attempts_per_h", "rederive_success_rate", "push_rejects_per_h", "reverts_per_h",
           "git_rps_max_repo", "git_rps_total", "git_peak_10s_max_repo",
           "git_throttle_wait_per_req_s", "cp_rps_max_ns", "cp_throttle_wait_per_req_s",
           "verified_lag_mean", "verified_lag_p95", "runtime_s"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true", help="1 seed, short horizons (smoke test)")
    ap.add_argument("--jobs", type=int, default=max(1, min(os.cpu_count() or 1, 4)))
    args = ap.parse_args()
    quick, jobs = args.quick, args.jobs
    global RES
    if quick:                               # never overwrite the full results with a smoke test
        RES = os.path.join(HERE, "results_quick")
    os.makedirs(RES, exist_ok=True)
    T0 = time.time()
    log = lambda *a: print(f"[{time.time() - T0:6.1f}s]", *a, flush=True)  # noqa: E731

    # ------------------------------------------------------------------ stage A
    log("calibration")
    cal = calibrate.run(Params())
    with open(os.path.join(RES, "calibration.json"), "w") as f:
        json.dump(cal, f, indent=1)

    specs = []
    tN = [100, 1000]
    for n in tN:
        for B in (1, 2, 4, 8, 16):
            for S in (4, 8, 16, 32):
                for sd in ([7] if quick else [7, 8]):
                    kw = dict(n_agents=n, batch_size=B, spec_depth=S, seed=sd, **horizon(n, quick))
                    if not quick:
                        kw.update(warmup=120.0, measure=240.0)
                    specs.append(("tuning", "batched", kw, False, f"B{B}_S{S}"))

    # holdout: joint grid over the *controllable* knobs (prediction quality e and re-derive success
    # p are properties of the tooling, so they stay at 0.5 here and are only swept below)
    sN = 10000
    base_ng = dict(n_agents=sN, **horizon(sN, quick))
    grid = []
    for wip in (300, 400, 500, 700):
        for lanes in (16, 32, 64):
            for (b0, b1) in ((1, 32), (8, 8)):
                for S in (8, 16):
                    grid.append(dict(wip_per_trunk=wip, lanes=lanes, batch_size=b0, batch_max=b1, spec_depth=S))
    for g in grid:
        for sd in ([1] if quick else [1, 2]):
            kw = dict(base_ng, seed=sd, **g)
            tag = f"wip{g['wip_per_trunk']}_L{g['lanes']}_B{g['batch_size']}-{g['batch_max']}_S{g['spec_depth']}"
            specs.append(("holdout_grid", "holdout", kw, False, tag))
    for v in (16, 31, 63, 125):
        for sd in ([1] if quick else [1, 2]):
            kw = dict(base_ng, seed=sd, topology="poly", lanes=1, wip_per_trunk=v)
            specs.append(("poly_wip", "holdout", kw, False, f"poly_wip={v}"))
    log(f"stage A1: {len(specs)} runs on {jobs} workers")
    resA = run_pool(specs, jobs)
    tuning = [r for r in resA if r["exp"] == "tuning"]
    write_csv(os.path.join(RES, "tuning.csv"), sorted(tuning, key=lambda r: (r["n_agents"], r["tag"])))
    by = {}
    for r in tuning:
        by.setdefault((r["tag"], r["n_agents"]), []).append(r["landings_per_h"])
    gm = {}
    for (tag, _n), v in by.items():
        gm.setdefault(tag, []).append(max(sum(v) / len(v), 1e-3))
    best_tag = max(gm, key=lambda t: sum(math.log(x) for x in gm[t]))
    bB, bS = int(best_tag.split("_")[0][1:]), int(best_tag.split("_")[1][1:])
    log(f"tuned batched queue: B={bB}, window={bS}")

    gridr = [r for r in resA if r["exp"] == "holdout_grid"]
    grid_mean = mean_by(gridr, ["tag", "wip_per_trunk", "lanes", "batch_size", "batch_max", "spec_depth"], METRICS)
    for r in grid_mean:
        r["feasible"] = feasible(r)
    grid_mean.sort(key=lambda r: -r["landings_per_h"])
    write_csv(os.path.join(RES, "holdout_grid.csv"), grid_mean)
    okg = [r for r in grid_mean if r["feasible"]] or grid_mean
    bestg = max(okg, key=lambda r: r["landings_per_h"])
    ng = {"wip_per_trunk": int(bestg["wip_per_trunk"]), "lanes": int(bestg["lanes"]),
          "spec_depth": int(bestg["spec_depth"]), "batch_size": int(bestg["batch_size"]),
          "batch_max": int(bestg["batch_max"]), "predict_e": 0.5, "p_rederive": 0.5}
    polyr = mean_by([r for r in resA if r["exp"] == "poly_wip"], ["wip_per_trunk"], METRICS)
    okp = [r for r in polyr if feasible(r)] or polyr
    poly_wip = int(max(okp, key=lambda r: r["landings_per_h"])["wip_per_trunk"])
    write_csv(os.path.join(RES, "poly_wip.csv"), sorted(polyr, key=lambda r: r["wip_per_trunk"]))
    log(f"recommended holdout: {ng}; 16-repo WIP per repo: {poly_wip}")

    # holdout sensitivity: one parameter at a time around the recommended configuration
    specs = []
    sweeps = {
        "p_rederive": [("rederive", False, 0.0)] + [("p_rederive", v, v) for v in (0.3, 0.5, 0.7, 0.9)],
        "batch": [("batch", (b, b), str(b)) for b in (1, 2, 4, 8, 16, 32)] +
                 [("batch", (1, m), f"1-{m}") for m in (8, 32, 64)],
        "lanes": [("lanes", v, v) for v in (1, 2, 4, 8, 16, 32, 64)],
        "spec_depth": [("spec_depth", v, v) for v in (1, 2, 4, 8, 16, 32)],
        "predict_e": [("predict_e", v, v) for v in (0.0, 0.5, 0.8, 0.95)],
        "wip_per_trunk": [("wip_per_trunk", v, v) for v in (100, 200, 300, 500, 700, 1000)],
        "t_test_median": [("t_test_median", v, v) for v in (5.0, 10.0, 30.0)],
        "base_on": [("base_on", v, v) for v in ("live", "verified")],
    }
    for sweep, items in sweeps.items():
        for (k, v, val) in items:
            for sd in ([1] if quick else [1, 2]):
                kw = dict(base_ng, seed=sd, **ng)
                if k == "batch":
                    kw.update(batch_size=v[0], batch_max=v[1])
                elif k == "rederive":
                    kw.update(rederive=False)
                else:
                    kw[k] = v
                specs.append(("sensitivity", "holdout", kw, False, f"{sweep}={val}"))
    log(f"stage A2: {len(specs)} runs on {jobs} workers")
    sens = run_pool(specs, jobs)
    for r in sens:
        r["sweep"], r["value"] = r["tag"].split("=")
    sens_mean = mean_by(sens, ["sweep", "value"], METRICS)
    write_csv(os.path.join(RES, "sensitivity.csv"), sens_mean)
    write_csv(os.path.join(RES, "sensitivity_runs.csv"), sens)
    resA = resA + sens
    rec = {"grid": (bestg["tag"], bool([r for r in grid_mean if r["feasible"]]))}

    # ------------------------------------------------------------------ stage B
    specs = []
    Ns = [10, 100, 300, 1000, 3000, 10000, 100000]
    for topo in ("mono", "poly"):
        for name in ("cas", "cas_noretest", "serial", "batched", "holdout"):
            for n in Ns:
                if topo == "poly" and n in (300, 3000):
                    continue        # knee resolution only needed for the single trunk
                if topo == "poly" and name in ("cas", "cas_noretest") and n >= 100000:
                    continue        # CAS saturates far below; per-repo behaviour = mono at 6k agents
                for sd in seeds_for(n, quick):
                    kw = dict(n_agents=n, topology=topo, seed=sd, **horizon(n, quick))
                    if name == "batched":
                        kw.update(batch_size=bB, spec_depth=bS)
                    if name == "holdout":
                        kw.update(ng)
                        if topo == "poly":
                            kw["lanes"] = 1
                            kw["wip_per_trunk"] = poly_wip
                    keep = (n == 1000 and sd == 1)
                    specs.append(("scale", name, kw, keep, f"{name}|{topo}|{n}"))
    # ablation: tuned batched queue -> holdout, adding one feature at a time
    steps = [
        ("1 batched MQ (tuned)", "batched", dict(batch_size=bB, spec_depth=bS)),
        ("2 + two-speed trunk (fast checks, live/verified)", "batched",
         dict(batch_size=bB, spec_depth=bS, two_speed=True, fast_filter=True, presubmit=False)),
        ("3 + fork CI per attempt (attribution)", "holdout",
         dict(batch_size=bB, batch_max=bB, spec_depth=bS, lanes=1, scoped=False, rederive=False,
              bisect="binary", eager_revert=False, predict_e=0.0, wip_per_trunk=0)),
        ("4 + scoped tests (target-aware invalidation)", "holdout",
         dict(batch_size=bB, batch_max=bB, spec_depth=bS, lanes=1, scoped=True, rederive=False,
              bisect="binary", eager_revert=False, predict_e=0.0, wip_per_trunk=0)),
        ("5 + lanes", "holdout",
         dict(batch_size=bB, batch_max=bB, spec_depth=ng["spec_depth"], lanes=ng["lanes"], scoped=True,
              rederive=False, bisect="binary", eager_revert=False, predict_e=0.0, wip_per_trunk=0)),
        ("6 + adaptive batches, parallel bisect, eager revert", "holdout",
         dict(batch_size=ng["batch_size"], batch_max=ng["batch_max"], spec_depth=ng["spec_depth"],
              lanes=ng["lanes"], rederive=False, predict_e=0.0, wip_per_trunk=0)),
        ("7 + re-derive on conflict (p=0.5)", "holdout",
         dict(batch_size=ng["batch_size"], batch_max=ng["batch_max"], spec_depth=ng["spec_depth"],
              lanes=ng["lanes"], predict_e=0.0, wip_per_trunk=0)),
        ("8 + claim-time conflict prediction", "holdout",
         dict(batch_size=ng["batch_size"], batch_max=ng["batch_max"], spec_depth=ng["spec_depth"],
              lanes=ng["lanes"], predict_e=ng["predict_e"], wip_per_trunk=0)),
        ("9 + WIP admission control (= recommended holdout)", "holdout", dict(ng)),
    ]
    for n in (1000, 10000):
        for label, name, extra in steps:
            for sd in ([1] if quick else [1, 2]):
                kw = dict(n_agents=n, seed=sd, **horizon(n, quick))
                kw.update(extra)
                specs.append(("ablation", name, kw, False, label))
    # robustness: does the ranking survive other assumptions?
    alts = [("base", {}), ("h_text=0.15", dict(h_text=0.15)), ("h_text=0.6", dict(h_text=0.6)),
            ("p_bad=0.05", dict(p_bad=0.05)), ("p_bad=0.2", dict(p_bad=0.2)),
            ("zipf_module=0.8", dict(zipf_module=0.8)), ("zipf_module=1.2", dict(zipf_module=1.2)),
            ("n_files=5000", dict(n_files=5000)), ("n_files=50000", dict(n_files=50000)),
            ("semantic x0.5", dict(q_file=0.02, q_mod=0.01, q_far=0.0001)),
            ("semantic x2", dict(q_file=0.08, q_mod=0.04, q_far=0.0004)),
            ("t_test=5", dict(t_test_median=5.0)), ("t_test=30", dict(t_test_median=30.0)),
            ("p_agent_fix=0.5", dict(p_agent_fix=0.5))]
    for label, extra in alts:
        for name in ("batched", "holdout"):
            kw = dict(n_agents=1000, seed=11, **horizon(1000, quick))
            kw.update(extra)
            if name == "batched":
                kw.update(batch_size=bB, spec_depth=bS)
            else:
                kw.update(ng)
            specs.append(("robustness", name, kw, False, label))
    log(f"stage B: {len(specs)} runs on {jobs} workers")
    resB = run_pool(specs, jobs)

    scale = [r for r in resB if r["exp"] == "scale"]
    abl = [r for r in resB if r["exp"] == "ablation"]
    rob = [r for r in resB if r["exp"] == "robustness"]
    write_csv(os.path.join(RES, "scale_runs.csv"), scale)
    scale_mean = mean_by(scale, ["preset", "topology", "n_agents"], METRICS)
    scale_mean.sort(key=lambda r: (r["topology"], r["preset"], r["n_agents"]))
    write_csv(os.path.join(RES, "scale.csv"), scale_mean)
    abl_mean = mean_by(abl, ["tag", "n_agents"], METRICS)
    abl_mean.sort(key=lambda r: (r["n_agents"], r["tag"]))
    write_csv(os.path.join(RES, "ablation.csv"), abl_mean)
    write_csv(os.path.join(RES, "robustness.csv"), sorted(rob, key=lambda r: (r["tag"], r["preset"])))
    ts = {f"{r['preset']}|{r['topology']}": r["_ts"] for r in scale if "_ts" in r}
    with open(os.path.join(RES, "timeseries_n1000.json"), "w") as f:
        json.dump({"columns": ["t_min", "ready_queue", "tasks_in_system", "unverified_on_live",
                               "red_trunks", "verified_lag_min"], "series": ts}, f)

    # ------------------------------------------------------------------ stage C: federation
    # 100k agents cannot share one 20k-file trunk; holdout's platform answer is many trunks
    # (independent repos, each with its own integrator Durable Object). Compose simulated
    # single-trunk results: pick agents/trunk by the same objective, then scale linearly.
    fed = []
    mono_ng = {int(r["n_agents"]): r for r in scale_mean if r["preset"] == "holdout" and r["topology"] == "mono"}
    cand = [n for n in (100, 300, 1000) if n in mono_ng]
    ok = [n for n in cand if feasible(mono_ng[n])]
    per = max(ok or cand, key=lambda n: mono_ng[n]["efficiency"]) if cand else None
    if per:
        ref = mono_ng[per]
        for n in Ns:
            if n <= per:
                m = mono_ng.get(n)
                if not m:
                    continue
                trunks, X = 1, m["landings_per_h"]
                src = m
            else:
                trunks = math.ceil(n / per)
                X = trunks * ref["landings_per_h"] * (n / (trunks * per))
                src = ref
            row = {"n_agents": n, "trunks": trunks, "agents_per_trunk": n / trunks,
                   "landings_per_h": X, "lat_p50": src["lat_p50"], "lat_p95": src["lat_p95"],
                   "human_per_1k": src["human_per_1k"], "verified_lag_mean": src["verified_lag_mean"],
                   "cp_rps_total": trunks * src["cp_rps_max_ns"] if n > per else src["cp_rps_max_ns"],
                   "git_rps_max_repo": src["git_rps_max_repo"],
                   "sandbox_concurrent": X * src["sandbox_h_per_landing"]}
            row["offered_per_h"] = n * 60.0 / Params().mean_t_work
            row["efficiency"] = row["landings_per_h"] / row["offered_per_h"]
            row["namespaces_needed_at_80pct"] = max(1, math.ceil(row["cp_rps_total"] / (0.8 * Params().cp_rate_per_s)))
            fed.append(row)
        write_csv(os.path.join(RES, "federation.csv"), fed)

    summary = {
        "generated_s": round(time.time() - T0, 1), "quick": quick, "jobs": jobs,
        "objective": {"max_human_per_1k": MAX_HUMAN_PER_1K, "max_p95_min": MAX_P95_MIN},
        "tuned_batched": {"batch_size": bB, "spec_depth": bS},
        "recommended_holdout": ng, "recommended_poly_wip_per_repo": poly_wip,
        "federation_agents_per_trunk": per,
        "recommended_feasible": {k: v[1] for k, v in rec.items()},
        "recommended_from_grid": bestg["tag"],
        "bounds": cal["bounds"], "n_runs": len(resA) + len(resB),
        "sources": SOURCES,
    }
    with open(os.path.join(RES, "summary.json"), "w") as f:
        json.dump(summary, f, indent=1, default=str)
    defaults = Params()
    write_csv(os.path.join(RES, "parameters.csv"),
              [{"parameter": k, "default": getattr(defaults, k), "status": st, "source": src}
               for k, (st, src) in SOURCES.items() if hasattr(defaults, k)])

    log("charts")
    from holdoutsim import plots
    plots.make_all(RES)
    log(f"done: {len(resA) + len(resB)} simulations")


if __name__ == "__main__":
    main()
