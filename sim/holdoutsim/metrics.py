"""Run one simulation and reduce it to a flat metrics dict (one CSV row)."""
from __future__ import annotations

import math
import time

from .world import World


def _pct(a, q):
    if not a:
        return float("nan")
    i = min(len(a) - 1, max(0, int(math.ceil(q * len(a))) - 1))
    return a[i]


def simulate(p, keep_ts: bool = False) -> dict:
    t0 = time.time()
    w = World(p).run()
    end = w.win.t1
    M = p.measure
    hours = M / 60.0
    st = w.st
    g = st.get
    land = g("landings", 0.0)
    lat = sorted(w.lat)
    lead = sorted(w.lead)
    live = sorted(w.lat_live)
    thr_min = land / M
    in_sys_mean = w.in_sys_int.close(end) / M
    useful = g("useful_agent_min", 0.0)
    waste = g("waste_rework_min", 0.0) + g("waste_rederive_min", 0.0) + g("waste_abandoned_min", 0.0)
    compute = sum(w.pool.compute.values())
    green = [1.0 - T.red.close(end) / M for T in w.trunks]
    s1 = [L.s1_util.close(end) / M for L in w.lanes]
    occ = [L.test_util.close(end) / (M * max(1, p.spec_depth)) for L in w.lanes]
    git_rps = [T.bucket.reqs / (M * 60.0) for T in w.trunks]
    git_wait = sum(T.bucket.wait for T in w.trunks)
    git_reqs = sum(T.bucket.reqs for T in w.trunks)
    cp_rps = [b.reqs / (M * 60.0) for b in w.cp_buckets]
    cp_wait = sum(b.wait for b in w.cp_buckets)
    cp_reqs = sum(b.reqs for b in w.cp_buckets)
    offered = p.n_agents * 60.0 / p.mean_t_work
    landings_net = land - g("net_reverts", 0.0)
    sub = g("submits", 0.0)
    r = {
        "label": p.label, "strategy": p.strategy, "topology": p.topology, "n_agents": p.n_agents,
        "n_files": p.n_files, "seed": p.seed, "batch_size": p.batch_size, "spec_depth": p.spec_depth,
        "lanes": p.lanes, "n_repos": p.n_repos if p.topology == "poly" else 1,
        "two_speed": p.two_speed, "fast_filter": p.fast_filter, "rederive": p.rederive,
        "p_rederive": p.p_rederive, "scoped": p.scoped, "bisect": p.bisect, "predict_e": p.predict_e,
        "t_test_median": p.t_test_median, "zipf_module": p.zipf_module, "namespaces": p.namespaces,
        "batch_max": p.batch_max, "wip_per_trunk": p.wip_per_trunk, "eager_revert": p.eager_revert,
        "presubmit": p.presubmit, "fork_ci": p.fork_ci, "base_on": p.base_on, "h_text": p.h_text,
        "p_bad": p.p_bad,
        # throughput
        "offered_per_h": offered,
        "landings_per_h": landings_net / hours,
        "efficiency": (landings_net / hours) / offered if offered else float("nan"),
        "live_per_h": (len(w.lat_live) / hours) if p.two_speed else float("nan"),
        # latency (submit -> on main / verified), minutes
        "lat_p50": _pct(lat, 0.50), "lat_p95": _pct(lat, 0.95), "lat_mean": (sum(lat) / len(lat)) if lat else float("nan"),
        "lead_p50": _pct(lead, 0.50), "lead_p95": _pct(lead, 0.95),
        "live_p50": _pct(live, 0.50), "live_p95": _pct(live, 0.95),
        "little_R": (in_sys_mean / thr_min) if thr_min > 0 else float("inf"),
        "unfinished_share": min(1.0, max(0.0, 1.0 - g("done_of_window_submits", 0.0) / sub)) if sub else float("nan"),
        "in_system_mean": in_sys_mean,
        # waste & humans
        "waste_agent_h_per_landing": (waste / 60.0) / land if land else float("nan"),
        "waste_agent_h_per_h": waste / 60.0 / hours,
        "agent_util": useful / (p.n_agents * M),
        "human_per_1k": 1000.0 * g("human", 0.0) / land if land else float("nan"),
        "human_per_h": g("human", 0.0) / hours,
        # health
        "green_main": sum(green) / len(green),
        "verified_green": 1.0 if p.strategy != "cas_noretest" else sum(green) / len(green),
        "escapes_per_h": g("escapes", 0.0) / hours,
        # integrator & CI
        "stage1_util_max": max(s1) if s1 else float("nan"),
        "stage1_util_mean": (sum(s1) / len(s1)) if s1 else float("nan"),
        "window_occ_max": max(occ) if occ else float("nan"),
        "window_occ_mean": (sum(occ) / len(occ)) if occ else float("nan"),
        "sandbox_h_per_landing": (compute / 60.0) / land if land else float("nan"),
        "sandbox_util": w.pool.util.close(end) / (M * p.test_capacity),
        "sandbox_wait_mean_min": w.pool.wait / w.pool.jobs if w.pool.jobs else 0.0,
        "cancelled_sandbox_h": w.pool.cancelled / 60.0,
        # conflicts
        "text_conflicts_per_h": g("text_conflicts", 0.0) / hours,
        "text_conflict_per_submit": g("text_conflicts", 0.0) / sub if sub else float("nan"),
        "sem_conflicts_per_h": g("sem_conflicts", 0.0) / hours,
        "culprits_per_h": g("culprits", 0.0) / hours,
        "bisections_per_h": g("bisections", 0.0) / hours,
        "rederive_attempts_per_h": g("rederive_attempts", 0.0) / hours,
        "rederive_success_rate": g("rederive_success", 0.0) / g("rederive_attempts", 1.0) if g("rederive_attempts") else float("nan"),
        "push_rejects_per_h": g("push_rejects", 0.0) / hours,
        "reverts_per_h": g("reverts", 0.0) / hours,
        "predict_avoided_per_h": g("predict_avoided", 0.0) / hours,
        # platform (Cloudflare Artifacts budgets)
        "git_rps_max_repo": max(git_rps) if git_rps else 0.0,
        "git_rps_total": sum(git_rps),
        "git_peak_10s_max_repo": max(T.bucket.peak_win for T in w.trunks),
        "git_throttle_wait_per_req_s": 60.0 * git_wait / git_reqs if git_reqs else 0.0,
        "cp_rps_max_ns": max(cp_rps) if cp_rps else 0.0,
        "cp_throttle_wait_per_req_s": 60.0 * cp_wait / cp_reqs if cp_reqs else 0.0,
        # bookkeeping
        "events": w.loop.events, "runtime_s": time.time() - t0,
    }
    for k, v in sorted(w.pool.compute.items()):
        r["sandbox_h_" + k] = v / 60.0
    vst = sorted(x[5] for x in w.ts if x[0] >= p.warmup) if p.two_speed and w.ts else []
    r["verified_lag_mean"] = (sum(vst) / len(vst)) if vst else float("nan")
    r["verified_lag_p95"] = _pct(vst, 0.95) if vst else float("nan")
    if keep_ts:
        r["_ts"] = w.ts
    return r
