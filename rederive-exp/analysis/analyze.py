#!/usr/bin/env python3
"""Analyze the holdout re-derive experiment.

Reads <results>/integrations.csv, runs.json, meta.json (and validation.json if present) and
writes summary.json, cells.csv, tables.md and PNG charts into the same directory.

Confidence intervals: 95% percentile bootstrap, resampling whole runs (seeds) within each
(size, mix, K) cell, so the within-run dependence between changes is respected. Pooled
numbers are ratios of sums over all changes in the resampled runs.
"""
import json
import re
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

RES = Path(sys.argv[1] if len(sys.argv) > 1 else "results")
B = 2000
RNG = np.random.default_rng(20261003)

# ---- palette (dataviz reference instance, light mode) --------------------------------------
SURFACE = "#fcfcfb"
INK = "#0b0b0b"
INK2 = "#52514e"
MUTED = "#898781"
GRID = "#e1e0d9"
BASELINE = "#c3c2b7"
SLOTS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"]

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "font.size": 10,
    "axes.facecolor": SURFACE,
    "figure.facecolor": SURFACE,
    "savefig.facecolor": SURFACE,
    "axes.edgecolor": BASELINE,
    "axes.labelcolor": INK2,
    "axes.titlecolor": INK,
    "xtick.color": MUTED,
    "ytick.color": MUTED,
    "text.color": INK,
    "axes.grid": True,
    "grid.color": GRID,
    "grid.linewidth": 0.8,
    "grid.linestyle": "-",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "legend.frameon": False,
})

STRAT_LABEL = {
    "A": "A  textual 3-way merge",
    "B": "B  merge, re-derive on failure",
    "Bsym": "B+sym  ... with symbol tracking",
    "C": "C  always re-derive",
    "Csym": "C+sym  always re-derive, symbol tracking",
    "Bnoisy": "B-noisy  LLM-like replays (q=0.3)",
    "BnoisyPost": "B-noisy+post  ... gated by postconditions",
}

# ---- load ---------------------------------------------------------------------------------
df = pd.read_csv(RES / "integrations.csv", keep_default_na=False)
runs = json.loads((RES / "runs.json").read_text())
meta = json.loads((RES / "meta.json").read_text())
val_path = RES / "validation.json"
validation = json.loads(val_path.read_text()) if val_path.exists() else None

for c in ["mergeMs", "rederiveMs", "testMs", "postMs", "totalMs", "conflictFiles", "K", "seed", "pos"]:
    df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0)
df["landed"] = df.outcome.isin(["landed-merge", "landed-rederive"])
df["silent"] = df.landed & (df.oracle == "silent")
df["correct"] = df.landed & ~df.silent
STRATS = [s for s in ["A", "B", "Bsym", "C", "Csym", "Bnoisy", "BnoisyPost"] if s in set(df.strategy)]
SIZES = [s for s in ["small", "medium"] if s in set(df["size"])]
MIXES = [m for m in ["low", "hot"] if m in set(df["mix"])]
KS = sorted(df.K.unique().astype(int))
CELL = ["size", "mix", "K"]


def replan_category(reason: str) -> str:
    r = reason or ""
    if "renamed concurrently" in r:
        return "rename intent conflict"
    if "precondition" in r:
        return "value changed concurrently (CAS)"
    if re.search(r"not found|missing", r):
        return "target gone (renamed/removed)"
    if re.search(r"already (taken|has parameter)", r):
        return "name collision"
    if re.search(r"no extractable|no longer imports|is not (num|str)|no message template|no return|not a numeric", r):
        return "target changed shape"
    return "other"


df["replan_cat"] = np.where(df.outcome == "needs-replan", df.reason.map(replan_category), "")


# ---- bootstrap helpers --------------------------------------------------------------------
def runs_table(sub: pd.DataFrame, num_mask: pd.Series, den_mask: pd.Series | None = None) -> pd.DataFrame:
    """Per-run numerator/denominator counts for a subset (one strategy)."""
    t = sub.assign(_num=num_mask.loc[sub.index].astype(int), _den=(den_mask.loc[sub.index] if den_mask is not None else pd.Series(True, index=sub.index)).astype(int))
    return t.groupby(CELL + ["seed"], as_index=False)[["_num", "_den"]].sum()


def boot_ratio(rt: pd.DataFrame):
    """Ratio of sums with a stratified (by cell) cluster bootstrap over runs."""
    num_tot = rt._num.sum()
    den_tot = rt._den.sum()
    if den_tot == 0:
        return (float("nan"), float("nan"), float("nan"), int(num_tot), int(den_tot))
    nums = np.zeros(B)
    dens = np.zeros(B)
    for _, g in rt.groupby(CELL):
        n = g._num.to_numpy()
        d = g._den.to_numpy()
        idx = RNG.integers(0, len(g), size=(B, len(g)))
        nums += n[idx].sum(axis=1)
        dens += d[idx].sum(axis=1)
    with np.errstate(invalid="ignore", divide="ignore"):
        r = nums / dens
    r = r[np.isfinite(r)]
    return (num_tot / den_tot, float(np.percentile(r, 2.5)), float(np.percentile(r, 97.5)), int(num_tot), int(den_tot))


def boot_mean(values):
    v = np.asarray(values, float)
    if len(v) == 0:
        return (float("nan"),) * 3
    idx = RNG.integers(0, len(v), size=(B, len(v)))
    m = v[idx].mean(axis=1)
    return (float(v.mean()), float(np.percentile(m, 2.5)), float(np.percentile(m, 97.5)))


def rate(strategy, num, den=None, where=None):
    """Share of changes (within `den`, if given) satisfying `num`, for one strategy."""
    sub = df[(df.strategy == strategy) & (where if where is not None else True)]
    if den is not None:
        num = num & den
    return boot_ratio(runs_table(sub, num, den))


def pct(t, digits=1):
    p, lo, hi = t[0], t[1], t[2]
    if not np.isfinite(p):
        return "n/a"
    return f"{100 * p:.{digits}f}% [{100 * lo:.{digits}f}, {100 * hi:.{digits}f}]"


def pct0(x):
    return f"{100 * x:.1f}%" if np.isfinite(x) else "n/a"


# ---- per-run, per-cell summaries -----------------------------------------------------------
per_run = df.groupby(CELL + ["seed", "strategy"]).agg(
    n=("change", "size"), landed=("landed", "sum"), correct=("correct", "sum"), silent=("silent", "sum"),
).reset_index()
per_run["landed_share"] = per_run.landed / per_run.n
per_run["correct_share"] = per_run.correct / per_run.n

cells = []
for (size, mix, K), g in per_run.groupby(CELL):
    row = {"size": size, "mix": mix, "K": int(K), "seeds": int(g.seed.nunique())}
    for s in STRATS:
        gs = g[g.strategy == s].sort_values("seed")
        m, lo, hi = boot_mean(gs.correct_share)
        row[f"{s}_correct"], row[f"{s}_correct_lo"], row[f"{s}_correct_hi"] = m, lo, hi
        row[f"{s}_landed"] = float(gs.landed_share.mean())
        row[f"{s}_silent"] = int(gs.silent.sum())
    for s in ["B", "Bsym", "C", "Csym"]:
        if s in STRATS and "A" in STRATS:
            a = g[g.strategy == "A"].sort_values("seed").correct_share.to_numpy()
            b = g[g.strategy == s].sort_values("seed").correct_share.to_numpy()
            m, lo, hi = boot_mean(b - a)
            row[f"lift_{s}"], row[f"lift_{s}_lo"], row[f"lift_{s}_hi"] = m, lo, hi
    sub = df[(df["size"] == size) & (df["mix"] == mix) & (df.K == K) & (df.strategy == "A")]
    row["A_textual"] = float((sub.outcome == "textual-conflict").mean())
    row["A_semantic"] = float((sub.outcome == "semantic-conflict").mean())
    cells.append(row)
cells = pd.DataFrame(cells)
cells.to_csv(RES / "cells.csv", index=False, float_format="%.4f")

# ---- headline (pooled over every change in the sweep) --------------------------------------
summary = {"runs": len(runs), "changes_per_strategy": int((df.strategy == "A").sum()), "seeds_per_cell": int(cells.seeds.min())}
head = {}
for s in STRATS:
    head[s] = {
        "landed": rate(s, df.landed),
        "correct": rate(s, df.correct),
        "silent": rate(s, df.silent),
    }
    for o in ["landed-merge", "landed-rederive", "textual-conflict", "semantic-conflict", "needs-replan", "still-failing", "postcheck-rejected"]:
        head[s][o] = rate(s, df.outcome == o)
summary["headline"] = head

# rescue: within B / Bsym, of the changes whose merge attempt failed, how many re-derive landed
rescue = {}
for s in ["B", "Bsym", "Bnoisy", "BnoisyPost"]:
    if s not in STRATS:
        continue
    rescue[s] = {}
    for kind, mask in [("textual", df["merge"] == "conflict"), ("semantic", (df["merge"] == "clean") & (df.mergeTests == "fail")),
                       ("any", (df["merge"] == "conflict") | ((df["merge"] == "clean") & (df.mergeTests == "fail")))]:
        rescue[s][kind] = {
            "landed": rate(s, df.outcome == "landed-rederive", mask),
            "landed_correct": rate(s, (df.outcome == "landed-rederive") & ~df.silent, mask),
            "needs_replan": rate(s, df.outcome == "needs-replan", mask),
            "still_failing": rate(s, df.outcome == "still-failing", mask),
            "postcheck_rejected": rate(s, df.outcome == "postcheck-rejected", mask),
        }
summary["rescue"] = rescue

# semantic conflicts in A: caught by tests vs slipped through (oracle) and postcheck view
A = df[df.strategy == "A"]
merged_clean = A[A["merge"] == "clean"]
sem = {
    "changes": int(len(A)),
    "clean_merges": int(len(merged_clean)),
    "caught_by_tests": int((A.outcome == "semantic-conflict").sum()),
    "slipped_through_silent": int(A.silent.sum()),
    "landed_merge": int((A.outcome == "landed-merge").sum()),
    "oracle_unverifiable": int(((A.outcome == "landed-merge") & (A.oracle == "unverifiable")).sum()),
    "postcheck_fail_on_landed_merge": int(((A.outcome == "landed-merge") & (A.postcheck == "fail")).sum()),
    "postcheck_fail_and_silent": int(((A.outcome == "landed-merge") & (A.postcheck == "fail") & A.silent).sum()),
}
for s in ["B", "Bsym"]:
    if s in STRATS:
        sb = df[df.strategy == s]
        sem[f"{s}_silent_merges"] = int(sb.silent.sum())
        sem[f"{s}_postcheck_fail_on_landed_merge"] = int(((sb.outcome == "landed-merge") & (sb.postcheck == "fail")).sum())
summary["semantic"] = sem

# where textual conflicts happen (src only / test only / both) and what re-derive does with them
where = {}
if "conflictWhere" in df.columns:
    for s in ["A", "Bsym"]:
        g = df[(df.strategy == s) & (df["merge"] == "conflict")]
        where[s] = {}
        for w, gw in g.groupby("conflictWhere"):
            where[s][w] = {"n": int(len(gw)), "landed_rederive": float((gw.outcome == "landed-rederive").mean()) if s != "A" else None}
summary["conflict_location"] = where

# needs-replan reasons
replan = {}
for s in ["B", "Bsym", "C", "Csym"]:
    if s in STRATS:
        sub = df[(df.strategy == s) & (df.outcome == "needs-replan")]
        replan[s] = {k: int(v) for k, v in sub.replan_cat.value_counts().items()}
summary["needs_replan_reasons"] = replan

# per recipe type
types = []
for t, g in df.groupby("type"):
    row = {"type": t, "n": int((g.strategy == "A").sum())}
    a = g[g.strategy == "A"]
    row["A_textual"] = float((a.outcome == "textual-conflict").mean())
    row["A_semantic"] = float((a.outcome == "semantic-conflict").mean())
    row["A_landed"] = float(a.landed.mean())
    for s in ["B", "Bsym", "C", "Csym"]:
        if s not in STRATS:
            continue
        gs = g[g.strategy == s]
        failed = gs[(gs["merge"] == "conflict") | ((gs["merge"] == "clean") & (gs.mergeTests == "fail"))] if s.startswith("B") else gs
        row[f"{s}_landed"] = float(gs.landed.mean())
        if s.startswith("B"):
            row[f"{s}_rescue"] = float((failed.outcome == "landed-rederive").mean()) if len(failed) else float("nan")
            row[f"{s}_failed_merges"] = int(len(failed))
        row[f"{s}_replan"] = float((gs.outcome == "needs-replan").mean())
    types.append(row)
types = pd.DataFrame(types).sort_values("A_textual", ascending=False)
summary["per_type"] = types.to_dict(orient="records")

# cost (attributed: every strategy is charged the measured cost of each step it needs)
cost = {}
for s in STRATS:
    g = df[df.strategy == s]
    cost[s] = {
        "mean_ms": float(g.totalMs.mean()), "median_ms": float(g.totalMs.median()), "p90_ms": float(g.totalMs.quantile(0.9)),
        "merge_ms": float(g.mergeMs.mean()), "rederive_ms": float(g.rederiveMs.mean()), "test_ms": float(g.testMs.mean()), "post_ms": float(g.postMs.mean()),
        "rederive_calls": int((g["rederive"] != "na").sum()), "merge_calls": int((g["merge"] != "na").sum()),
    }
    cost[s]["per_size"] = {sz: float(g[g["size"] == sz].totalMs.mean()) for sz in SIZES}
NODE_MS = (validation or {}).get("nodeTestMsPerTree") or 1000.0
df["testRuns"] = (df.mergeTests != "na").astype(int) + (df.rederiveTests != "na").astype(int)
for s in STRATS:
    g = df[df.strategy == s]
    cost[s]["test_runs"] = float(g.testRuns.mean())
    cost[s]["replays"] = float((g["rederive"] != "na").mean())
    cost[s]["projected_real_ms"] = float(cost[s]["merge_ms"] + cost[s]["rederive_ms"] + cost[s]["post_ms"] + g.testRuns.mean() * NODE_MS)
    cost[s]["projected_real_ms_per_landed"] = float(cost[s]["projected_real_ms"] / max(1e-9, g.landed.mean()))
mrg = df[(df.strategy == "A")].mergeMs
rd = df[(df.strategy == "C")].rederiveMs if "C" in STRATS else pd.Series(dtype=float)
summary["cost"] = cost
summary["step_cost"] = {
    "merge_median_ms": float(mrg.median()), "merge_p90_ms": float(mrg.quantile(0.9)),
    "rederive_median_ms": float(rd.median()) if len(rd) else None, "rederive_p90_ms": float(rd.quantile(0.9)) if len(rd) else None,
    "test_vm_median_ms": float(df[df.testMs > 0].testMs.median()),
}

# noise arm: fate of perturbed replays
noise = {}
for s in ["Bnoisy", "BnoisyPost"]:
    if s not in STRATS:
        continue
    g = df[(df.strategy == s) & (df.noisy.str.startswith("drift") | df.noisy.str.contains("partial:"))].copy()
    g["mode"] = np.where(g.noisy.str.startswith("drift"), "drift", "partial")
    g["benign"] = g.noisy.str.contains("benign")

    def fate(r):
        if r.outcome == "landed-rederive":
            return "landed, wrong (silent)" if r.oracle == "silent" else "landed, behaviour-equivalent"
        if r.outcome == "postcheck-rejected":
            return "rejected by postcondition"
        if r.outcome == "still-failing":
            return "rejected by tests"
        if r.outcome == "needs-replan":
            return "needs re-plan"
        return r.outcome

    g["fate"] = g.apply(fate, axis=1) if len(g) else []
    noise[s] = {"perturbed_replays": int(len(g))}
    for mode, gm in g.groupby("mode"):
        noise[s][mode] = {k: int(v) for k, v in gm.fate.value_counts().items()}
        noise[s][mode]["total"] = int(len(gm))
    if s == "BnoisyPost" and len(g):
        rej = g[g.outcome == "postcheck-rejected"]
        noise[s]["postcheck_rejected_true_catch"] = int((rej.oracle == "silent").sum())
        noise[s]["postcheck_rejected_false_reject"] = int((rej.oracle == "ok").sum())
    noise[s]["landed_correct_share_all_changes"] = rate(s, df.correct)
    noise[s]["silent_share_all_changes"] = rate(s, df.silent)
    noise[s]["perturbed_landed_silent"] = int(((g.outcome == "landed-rederive") & (g.oracle == "silent")).sum()) if len(g) else 0
summary["noise"] = noise

# integrity checks
integrity = {
    "authoring_red_changes": int(sum(r["authoring"]["red"] for r in runs)),
    "final_trunks_green": all(all(v["finalGreen"] for v in r["perStrategy"].values()) for r in runs),
    "oracle_unverifiable_rows": int((df.oracle == "unverifiable").sum()),
    "derive_errors": int((df.rederive == "error").sum()),
}
summary["integrity"] = integrity
summary["validation"] = None if not validation else {k: validation[k] for k in ["trees", "agree", "redTrees", "nodeTestMsPerTree", "vmMsPerTree"]}
summary["meta"] = {k: meta[k] for k in ["wallSec", "node", "git", "workers", "cpus", "seeds"]}


def jsonable(o):
    if isinstance(o, dict):
        return {str(k): jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [jsonable(v) for v in o]
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating, float)):
        return None if not np.isfinite(o) else round(float(o), 6)
    return o


(RES / "summary.json").write_text(json.dumps(jsonable(summary), indent=1))

# ---- tables.md ----------------------------------------------------------------------------
L = []
L.append(f"# Results tables ({summary['runs']} runs, {summary['seeds_per_cell']} seeds per cell, {summary['changes_per_strategy']} changes per strategy)\n")
L.append("95% CIs: percentile bootstrap over runs (seeds), stratified by cell. 'correct' = landed and the oracle did not flag a silent semantic deviation.\n")
L.append("## Headline (pooled over all cells)\n")
L.append("| Strategy | Landed | Landed & correct | Silent semantic deviation | Textual conflict | Semantic conflict (red tests) | Needs re-plan | Still failing |")
L.append("|---|---|---|---|---|---|---|---|")
for s in STRATS:
    h = head[s]
    L.append(f"| {STRAT_LABEL[s]} | {pct(h['landed'])} | {pct(h['correct'])} | {pct(h['silent'], 2)} | {pct0(h['textual-conflict'][0])} | {pct0(h['semantic-conflict'][0])} | {pct0(h['needs-replan'][0])} | {pct0(h['still-failing'][0])} |")
L.append("")
L.append("## Rescue rate: of changes whose merge attempt failed, share that re-derive landed\n")
L.append("| Strategy | Failure kind | Failed merges | Landed by re-derive | ...and correct (oracle) | Needs re-plan | Still failing | Rejected by postcondition |")
L.append("|---|---|---|---|---|---|---|---|")
for s, d in rescue.items():
    for kind in ["textual", "semantic", "any"]:
        x = d[kind]
        L.append(f"| {s} | {kind} | {x['landed'][4]} | {pct(x['landed'])} | {pct(x['landed_correct'])} | {pct0(x['needs_replan'][0])} | {pct0(x['still_failing'][0])} | {pct0(x['postcheck_rejected'][0])} |")
L.append("")
L.append("## Correct-landed share per cell (mean over seeds [95% CI]) and paired lift vs A\n")
L.append("| Size | Mix | K | A | B | B+sym | C | C+sym | Lift B-A (pp) | Lift B+sym-A (pp) | A textual | A semantic |")
L.append("|---|---|---|---|---|---|---|---|---|---|---|---|")
for _, r in cells.sort_values(["size", "mix", "K"], key=lambda c: c.map({"small": 0, "medium": 1, "low": 0, "hot": 1}) if c.name in ("size", "mix") else c).iterrows():
    def c3(s):
        return f"{100 * r[f'{s}_correct']:.1f} [{100 * r[f'{s}_correct_lo']:.1f}, {100 * r[f'{s}_correct_hi']:.1f}]" if f"{s}_correct" in r else "n/a"

    def lift(s):
        return f"{100 * r[f'lift_{s}']:+.1f} [{100 * r[f'lift_{s}_lo']:+.1f}, {100 * r[f'lift_{s}_hi']:+.1f}]" if f"lift_{s}" in r else "n/a"
    L.append(f"| {r['size']} | {r['mix']} | {int(r.K)} | {c3('A')} | {c3('B')} | {c3('Bsym')} | {c3('C')} | {c3('Csym')} | {lift('B')} | {lift('Bsym')} | {100 * r.A_textual:.1f}% | {100 * r.A_semantic:.1f}% |")
L.append("")
L.append("## Semantic conflicts under textual merge (strategy A)\n")
L.append(f"- Changes integrated: {sem['changes']}; clean textual merges: {sem['clean_merges']}")
L.append(f"- Clean merge but tests red (caught by tests): **{sem['caught_by_tests']}** ({pct0(sem['caught_by_tests'] / max(1, sem['clean_merges']))} of clean merges)")
L.append(f"- Clean merge, tests green, behaviour differs from the recipe's intent (slipped through, oracle): **{sem['slipped_through_silent']}** ({pct0(sem['slipped_through_silent'] / max(1, sem['landed_merge']))} of merge landings)")
L.append(f"- Merge landings whose recipe postcondition fails: {sem['postcheck_fail_on_landed_merge']} (of which behaviourally silent: {sem['postcheck_fail_and_silent']})")
for s in ["B", "Bsym"]:
    if f"{s}_silent_merges" in sem:
        L.append(f"- {s}: silent merge landings {sem[f'{s}_silent_merges']}, postcondition failures on merge landings {sem[f'{s}_postcheck_fail_on_landed_merge']}")
L.append("")
if where.get("A"):
    tot = sum(v["n"] for v in where["A"].values())
    L.append("## Where textual conflicts happen\n")
    L.append("| Conflicted files | A: share of textual conflicts | B+sym: conflicts | B+sym: landed by re-derive |")
    L.append("|---|---|---|---|")
    for w in ["test", "src", "src+test", "other"]:
        if w in where["A"] or w in where.get("Bsym", {}):
            a = where["A"].get(w, {"n": 0})
            bs = where.get("Bsym", {}).get(w, {"n": 0, "landed_rederive": float("nan")})
            L.append(f"| {w} only |" .replace("src+test only", "src and test") + f" {pct0(a['n'] / max(1, tot))} ({a['n']}) | {bs['n']} | {pct0(bs['landed_rederive']) if bs['n'] else 'n/a'} |")
    L.append("")
L.append("## Why re-derive could not land a change (needs re-plan), by strategy\n")
cats = sorted({k for v in replan.values() for k in v})
L.append("| Reason | " + " | ".join(replan.keys()) + " |")
L.append("|---|" + "---|" * len(replan))
for c in cats:
    L.append(f"| {c} | " + " | ".join(str(replan[s].get(c, 0)) for s in replan) + " |")
L.append("")
L.append("## Per recipe type (pooled)\n")
L.append("| Recipe | n | A textual | A semantic | A landed | B rescue | B+sym rescue | B+sym landed | C+sym re-plan |")
L.append("|---|---|---|---|---|---|---|---|---|")
for _, r in types.iterrows():
    L.append(f"| {r['type']} | {int(r.n)} | {pct0(r.A_textual)} | {pct0(r.A_semantic)} | {pct0(r.A_landed)} | {pct0(r.get('B_rescue', float('nan')))} | {pct0(r.get('Bsym_rescue', float('nan')))} | {pct0(r.get('Bsym_landed', float('nan')))} | {pct0(r.get('Csym_replan', float('nan')))} |")
L.append("")
L.append("## Cost per integration (ms, attributed; in-process test backend)\n")
L.append("| Strategy | Mean | Median | p90 | merge | re-derive | tests | postcheck | " + " | ".join(f"mean ({z})" for z in SIZES) + " | test runs / integration | replays / integration | projected with real node --test | ...per landed change |")
L.append("|---|---|---|---|---|---|---|---|" + "---|" * len(SIZES) + "---|---|---|---|")
for s in STRATS:
    c = cost[s]
    L.append(f"| {s} | {c['mean_ms']:.1f} | {c['median_ms']:.1f} | {c['p90_ms']:.1f} | {c['merge_ms']:.1f} | {c['rederive_ms']:.1f} | {c['test_ms']:.1f} | {c['post_ms']:.1f} | " + " | ".join(f"{c['per_size'][z]:.1f}" for z in SIZES) + f" | {c['test_runs']:.2f} | {c['replays']:.2f} | {c['projected_real_ms'] / 1000:.2f} s | {c['projected_real_ms_per_landed'] / 1000:.2f} s |")
sc = summary["step_cost"]
L.append(f"\nSingle steps: git merge-tree + read result median {sc['merge_median_ms']:.1f} ms (p90 {sc['merge_p90_ms']:.1f}); recipe replay median {sc['rederive_median_ms']:.1f} ms (p90 {sc['rederive_p90_ms']:.1f}); in-process test run median {sc['test_vm_median_ms']:.1f} ms.")
if summary["validation"]:
    v = summary["validation"]
    L.append(f"Real `node --test` on the same trees: {v['nodeTestMsPerTree']:.0f} ms per tree vs {v['vmMsPerTree']:.1f} ms in-process ({v['agree']}/{v['trees']} verdicts identical, {v['redTrees']} red trees in the sample).")
L.append("")
if noise:
    L.append("## Noisy (LLM-like) replays: fate of perturbed re-derivations\n")
    fates = ["landed, wrong (silent)", "landed, behaviour-equivalent", "rejected by tests", "rejected by postcondition", "needs re-plan"]
    L.append("| Strategy | Mode | Perturbed replays | " + " | ".join(fates) + " |")
    L.append("|---|---|---|" + "---|" * len(fates))
    for s, d in noise.items():
        for mode in ["drift", "partial"]:
            if mode in d:
                L.append(f"| {s} | {mode} | {d[mode]['total']} | " + " | ".join(str(d[mode].get(f, 0)) for f in fates) + " |")
    if "BnoisyPost" in noise:
        n = noise["BnoisyPost"]
        L.append(f"\nPostcondition rejections: {n.get('postcheck_rejected_true_catch', 0)} were behaviourally wrong (true catches), {n.get('postcheck_rejected_false_reject', 0)} were behaviour-equivalent (false rejects, e.g. benign naming/order drift).")
    for s, d in noise.items():
        L.append(f"- {s}: landed & correct {pct(d['landed_correct_share_all_changes'])} of all changes; silently wrong {pct(d['silent_share_all_changes'], 2)}")
    L.append("")
cov_dir = RES / "coverage"
if (cov_dir / "integrations.csv").exists():
    cv = pd.read_csv(cov_dir / "integrations.csv", keep_default_na=False)
    cv["landed"] = cv.outcome.isin(["landed-merge", "landed-rederive"])
    cv["silent"] = cv.landed & (cv.oracle == "silent")
    seeds_cv = sorted(cv.seed.unique())
    base = df[df.K.isin(cv.K.unique()) & df.seed.isin(seeds_cv) & df.strategy.isin(cv.strategy.unique())].copy()
    cov_rows = []
    for label, d in [("70% (main sweep, same cells & seeds)", base), ("30% (coverage sweep)", cv)]:
        a = d[d.strategy == "A"]
        r = {"coverage": label, "changes": int(len(a)),
             "A_landed": float(a.landed.mean()), "A_semantic_caught": int((a.outcome == "semantic-conflict").sum()),
             "A_silent": int(a.silent.sum()),
             "B_landed": float(d[d.strategy == "B"].landed.mean()), "Bsym_landed": float(d[d.strategy == "Bsym"].landed.mean()),
             "B_silent": int(d[d.strategy == "B"].silent.sum()), "Bsym_silent": int(d[d.strategy == "Bsym"].silent.sum()),
             "Bsym_postcheck_fail_merges": int(((d.strategy == "Bsym") & (d.outcome == "landed-merge") & (d.postcheck == "fail")).sum())}
        cov_rows.append(r)
    summary["coverage_sensitivity"] = cov_rows
    (RES / "summary.json").write_text(json.dumps(jsonable(summary), indent=1))
    L.append("## Sensitivity: base test coverage 30% vs 70% (K = 20, 40; seeds " + ", ".join(map(str, seeds_cv)) + ")\n")
    L.append("Same base code, workloads and integration orders; only the generated test suite differs.\n")
    L.append("| Base coverage | Changes | A landed | A semantic conflicts caught by tests | A silent (oracle) | B landed | B+sym landed | B silent | B+sym silent |")
    L.append("|---|---|---|---|---|---|---|---|---|")
    for r in cov_rows:
        L.append(f"| {r['coverage']} | {r['changes']} | {pct0(r['A_landed'])} | {r['A_semantic_caught']} | {r['A_silent']} | {pct0(r['B_landed'])} | {pct0(r['Bsym_landed'])} | {r['B_silent']} | {r['Bsym_silent']} |")
    L.append("")
L.append("## Integrity checks\n")
L.append(f"- Authored changes red on their own base (recipe bugs): {integrity['authoring_red_changes']}")
L.append(f"- Every strategy's final trunk green in every run: {integrity['final_trunks_green']}")
L.append(f"- Oracle unverifiable rows: {integrity['oracle_unverifiable_rows']}; recipe derive errors: {integrity['derive_errors']}")
if summary["validation"]:
    v = summary["validation"]
    L.append(f"- vm test backend vs real `node --test`: {v['agree']}/{v['trees']} identical verdicts (tests/pass/fail counts)")
L.append(f"- Sweep wall time: {meta['wallSec']:.0f} s on {meta['workers']} workers ({meta['node']}, {meta['git']})")
(RES / "tables.md").write_text("\n".join(L) + "\n")

# ---- charts -------------------------------------------------------------------------------


def style_axes(ax):
    ax.tick_params(length=0)
    for side in ("left", "bottom"):
        ax.spines[side].set_color(BASELINE)
        ax.spines[side].set_linewidth(0.8)
    ax.set_axisbelow(True)


# 1) correct-landed share vs K, small multiples (size x mix), 3 series (all-pairs-safe slots 1-3)
series = [s for s in ["A", "B", "Bsym"] if s in STRATS]
fig, axes = plt.subplots(len(SIZES), len(MIXES), figsize=(10.5, 3.4 * len(SIZES) + 0.9), sharex=True, sharey=True, squeeze=False)
for i, size in enumerate(SIZES):
    for j, mix in enumerate(MIXES):
        ax = axes[i][j]
        style_axes(ax)
        sub = cells[(cells["size"] == size) & (cells["mix"] == mix)].sort_values("K")
        for k, s in enumerate(series):
            x = sub.K.to_numpy()
            y = 100 * sub[f"{s}_correct"].to_numpy()
            lo = 100 * sub[f"{s}_correct_lo"].to_numpy()
            hi = 100 * sub[f"{s}_correct_hi"].to_numpy()
            ax.fill_between(x, lo, hi, color=SLOTS[k], alpha=0.10, linewidth=0)
            ax.plot(x, y, color=SLOTS[k], linewidth=2, solid_capstyle="round", solid_joinstyle="round", label=STRAT_LABEL[s])
            ax.plot(x, y, "o", color=SLOTS[k], markersize=7, markeredgecolor=SURFACE, markeredgewidth=2)
        ax.set_xscale("log", base=2)
        ax.set_xticks(KS)
        ax.set_xticklabels([str(k) for k in KS])
        ax.set_ylim(0, 102)
        ax.set_yticks([0, 25, 50, 75, 100])
        ax.set_yticklabels(["0%", "25%", "50%", "75%", "100%"])
        mix_name = "low overlap" if mix == "low" else "hot spot"
        ax.set_title(f"{size} codebase, {mix_name}", loc="left", fontsize=10.5, color=INK)
        if i == len(SIZES) - 1:
            ax.set_xlabel("K concurrent changes from one base commit")
        if j == 0:
            ax.set_ylabel("landed and correct")
handles, labels = axes[0][0].get_legend_handles_labels()
fig.legend(handles, labels, loc="upper left", ncol=len(series), bbox_to_anchor=(0.06, 0.995), fontsize=9.5, handlelength=1.8, labelcolor=INK2)
fig.suptitle("Share of K parallel changes that land correctly, by integration strategy", x=0.06, y=1.045, ha="left", fontsize=12.5, color=INK)
fig.text(0.06, -0.02, "Mean over seeds; bands are 95% bootstrap CIs. 'Correct' = landed and the full-coverage oracle saw no silent semantic deviation.", fontsize=8.5, color=MUTED)
fig.tight_layout(rect=(0, 0, 1, 0.97))
fig.savefig(RES / "landed_share.png", dpi=160, bbox_inches="tight")
plt.close(fig)

# 2) outcome composition for A vs B+sym (stacked horizontal bars, slots 1-5 in fixed order)
cat_order = [
    ("landed via merge", lambda g: g.outcome == "landed-merge"),
    ("textual conflict", lambda g: g.outcome == "textual-conflict"),
    ("landed via re-derive", lambda g: g.outcome == "landed-rederive"),
    ("semantic conflict (tests red)", lambda g: g.outcome == "semantic-conflict"),
    ("re-derive could not land", lambda g: g.outcome.isin(["needs-replan", "still-failing", "postcheck-rejected"])),
]
comp_strats = [s for s in ["A", "Bsym"] if s in STRATS]
fig, axes = plt.subplots(len(SIZES), len(MIXES), figsize=(11, 3.3 * len(SIZES) + 0.9), sharex=True, squeeze=False)
for i, size in enumerate(SIZES):
    for j, mix in enumerate(MIXES):
        ax = axes[i][j]
        style_axes(ax)
        ax.grid(axis="y", visible=False)
        ylabels = []
        ypos = []
        y = 0
        for K in KS:
            for s in comp_strats:
                g = df[(df["size"] == size) & (df["mix"] == mix) & (df.K == K) & (df.strategy == s)]
                left = 0.0
                for ci, (name, fn) in enumerate(cat_order):
                    w = 100 * fn(g).mean() if len(g) else 0
                    if w > 0:
                        ax.barh(y, w, left=left, height=0.72, color=SLOTS[ci], edgecolor=SURFACE, linewidth=1.5, label=name if (i == 0 and j == 0 and y < len(comp_strats)) else None)
                    left += w
                ylabels.append(f"K={K}  {'A' if s == 'A' else 'B+sym'}")
                ypos.append(y)
                y += 1
            y += 0.45
        ax.set_yticks(ypos)
        ax.set_yticklabels(ylabels, fontsize=8.5, color=INK2)
        ax.invert_yaxis()
        ax.set_xlim(0, 100)
        ax.set_xticks([0, 25, 50, 75, 100])
        ax.set_xticklabels(["0%", "25%", "50%", "75%", "100%"])
        mix_name = "low overlap" if mix == "low" else "hot spot"
        ax.set_title(f"{size} codebase, {mix_name}", loc="left", fontsize=10.5)
handles = [plt.Rectangle((0, 0), 1, 1, color=SLOTS[i]) for i in range(len(cat_order))]
fig.legend(handles, [c[0] for c in cat_order], loc="upper left", ncol=5, bbox_to_anchor=(0.06, 0.995), fontsize=9, labelcolor=INK2, handlelength=1.2)
fig.suptitle("What happens to each change: textual merge (A) vs merge + symbol-tracked re-derive (B+sym)", x=0.06, y=1.045, ha="left", fontsize=12.5)
fig.tight_layout(rect=(0, 0, 1, 0.97))
fig.savefig(RES / "outcomes.png", dpi=160, bbox_inches="tight")
plt.close(fig)

# 3) cost per integration by strategy: measured in-process (left), projected with real node --test (right)
fig, (ax, ax2) = plt.subplots(1, 2, figsize=(12, 0.48 * len(STRATS) + 2.0), sharey=True, gridspec_kw={"width_ratios": [1.25, 1]})
for a_ in (ax, ax2):
    style_axes(a_)
    a_.grid(axis="y", visible=False)
parts = [("git merge", "merge_ms"), ("recipe replay", "rederive_ms"), ("tests", "test_ms"), ("postconditions", "post_ms")]
for yi, s in enumerate(STRATS):
    left = 0.0
    for ci, (name, key) in enumerate(parts):
        w = cost[s][key]
        if w > 0:
            ax.barh(yi, w, left=left, height=0.6, color=SLOTS[ci], edgecolor=SURFACE, linewidth=1.5)
        left += w
    ax.text(left + 0.4, yi, f"{cost[s]['mean_ms']:.1f} ms", va="center", fontsize=9, color=INK2)
    left2 = 0.0
    for ci, (name, key) in enumerate(parts):
        w = (cost[s]["test_runs"] * NODE_MS if key == "test_ms" else cost[s][key]) / 1000
        if w > 0:
            ax2.barh(yi, w, left=left2, height=0.6, color=SLOTS[ci], edgecolor=SURFACE, linewidth=1.5)
        left2 += w
    ax2.text(left2 + 0.02, yi, f"{left2:.2f} s  ({cost[s]['test_runs']:.2f} test runs)", va="center", fontsize=8.8, color=INK2)
ax.set_yticks(range(len(STRATS)))
ax.set_yticklabels([STRAT_LABEL[s] for s in STRATS], fontsize=9, color=INK2)
ax.invert_yaxis()
ax.set_xlabel("measured: mean ms per integration (in-process tests)")
ax.set_xlim(0, max(cost[s]["mean_ms"] for s in STRATS) * 1.28)
ax2.set_xlabel(f"projected: s per integration with real node --test ({NODE_MS / 1000:.2f} s per run)")
ax2.set_xlim(0, max(cost[s]["projected_real_ms"] for s in STRATS) / 1000 * 1.75)
h = [plt.Rectangle((0, 0), 1, 1, color=SLOTS[i]) for i in range(len(parts))]
ax.legend(h, [p[0] for p in parts], loc="lower left", ncol=4, bbox_to_anchor=(0.0, 1.0), fontsize=9, labelcolor=INK2, handlelength=1.2, borderaxespad=0.5)
ax.set_title("Cost per integration attempt", loc="left", fontsize=12.5, pad=34)
fig.tight_layout()
fig.savefig(RES / "cost.png", dpi=160, bbox_inches="tight")
plt.close(fig)

# 4) noisy replays: fate by mode, without vs with postconditions (slots 1-5)
if noise:
    fates = ["landed, behaviour-equivalent", "landed, wrong (silent)", "rejected by tests", "rejected by postcondition", "needs re-plan"]
    rows_ = []
    for s in ["Bnoisy", "BnoisyPost"]:
        for mode in ["drift", "partial"]:
            if s in noise and mode in noise[s]:
                rows_.append((s, mode, noise[s][mode]))
    fig, ax = plt.subplots(figsize=(9.5, 0.55 * len(rows_) + 1.3))
    style_axes(ax)
    ax.grid(axis="y", visible=False)
    for yi, (s, mode, d) in enumerate(rows_):
        tot = max(1, d["total"])
        left = 0.0
        for ci, f in enumerate(fates):
            w = 100 * d.get(f, 0) / tot
            if w > 0:
                ax.barh(yi, w, left=left, height=0.62, color=SLOTS[ci], edgecolor=SURFACE, linewidth=1.5)
            left += w
        ax.text(101, yi, f"n={d['total']}", va="center", fontsize=8.5, color=MUTED)
    ax.set_yticks(range(len(rows_)))
    ax.set_yticklabels([f"{'tests only' if s == 'Bnoisy' else 'tests + postconditions'}: {mode}" for s, mode, _ in rows_], fontsize=9, color=INK2)
    ax.invert_yaxis()
    ax.set_xlim(0, 108)
    ax.set_xticks([0, 25, 50, 75, 100])
    ax.set_xticklabels(["0%", "25%", "50%", "75%", "100%"])
    h = [plt.Rectangle((0, 0), 1, 1, color=SLOTS[i]) for i in range(len(fates))]
    ax.legend(h, fates, loc="lower left", ncol=3, bbox_to_anchor=(0.0, 1.0), fontsize=8.8, labelcolor=INK2, handlelength=1.2, borderaxespad=0.6)
    ax.set_title("Fate of perturbed (LLM-like) replays", loc="left", fontsize=12, pad=46)
    fig.tight_layout()
    fig.savefig(RES / "noise.png", dpi=160, bbox_inches="tight")
    plt.close(fig)

print(f"wrote {RES}/summary.json, cells.csv, tables.md, landed_share.png, outcomes.png, cost.png" + (", noise.png" if noise else ""))
