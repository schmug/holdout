"""Charts for results/ (matplotlib, static PNG). Palette: the dataviz skill's validated
reference palette (light mode); identity never relies on colour alone (markers + labels),
and every chart has a CSV twin in results/."""
from __future__ import annotations

import csv
import json
import math
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402

SURF, INK, INK2, MUTED, GRID, BASE = "#fcfcfb", "#0b0b0b", "#52514e", "#898781", "#e1e0d9", "#c3c2b7"
SLOT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"]

# colour follows the entity, never its rank
STRAT = {
    "holdout":         ("holdout (fork + integrator + two-speed)", SLOT[0], "o"),
    "batched":      ("Batched speculative MQ (tuned)", SLOT[1], "s"),
    "serial":       ("Serial merge queue", SLOT[2], "^"),
    "cas":          ("Direct push, CAS + retest", SLOT[3], "D"),
    "cas_noretest": ("Direct push, no retest (Cursor-style)", SLOT[4], "v"),
    "holdout_poly":    ("holdout, 16 repos", SLOT[5], "P"),
    "holdout_fed":     ("holdout, federated (1 trunk / 1k agents)", SLOT[6], "X"),
}

plt.rcParams.update({
    "figure.facecolor": SURF, "axes.facecolor": SURF, "savefig.facecolor": SURF,
    "axes.edgecolor": BASE, "axes.labelcolor": INK2, "axes.titlecolor": INK,
    "xtick.color": MUTED, "ytick.color": MUTED, "text.color": INK,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "grid.linestyle": "-",
    "axes.spines.top": False, "axes.spines.right": False,
    "font.family": "DejaVu Sans", "font.size": 9.5, "axes.titlesize": 11, "axes.titleweight": "bold",
    "legend.frameon": False, "legend.fontsize": 8.5, "lines.linewidth": 2.0,
    "lines.solid_capstyle": "round", "lines.solid_joinstyle": "round",
})


def _read(path):
    if not os.path.exists(path):
        return []
    with open(path) as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        for k, v in r.items():
            try:
                r[k] = float(v)
            except (TypeError, ValueError):
                pass
    return rows


def _fmt_k(x, _pos=None):
    if x >= 1000:
        return f"{x / 1000:g}k"
    return f"{x:g}"


def _plain_log(ax, axis="both"):
    f = FuncFormatter(_fmt_k)
    blank = FuncFormatter(lambda x, _p=None: "")
    if axis in ("both", "x"):
        ax.xaxis.set_major_formatter(f)
        ax.xaxis.set_minor_formatter(blank)
    if axis in ("both", "y"):
        ax.yaxis.set_major_formatter(f)
        ax.yaxis.set_minor_formatter(blank)


def _save(fig, path):
    fig.savefig(path, dpi=150, bbox_inches="tight")
    plt.close(fig)


def _line(ax, xs, ys, key, label_end=False, hollow=None):
    name, col, mk = STRAT[key]
    ax.plot(xs, ys, color=col, lw=2, label=name, zorder=3)
    for i, (x, y) in enumerate(zip(xs, ys)):
        face = SURF if (hollow and hollow[i]) else col
        ax.plot([x], [y], marker=mk, ms=7, mfc=face, mec=col, mew=1.6, zorder=4)
    if label_end and xs:
        ax.annotate(f"{ys[-1]:,.0f}/h", (xs[-1], ys[-1]), xytext=(6, 0), textcoords="offset points",
                    va="center", fontsize=8.5, color=INK2)


def throughput(res):
    sc = _read(os.path.join(res, "scale.csv"))
    fed = _read(os.path.join(res, "federation.csv"))
    summ = json.load(open(os.path.join(res, "summary.json"))) if os.path.exists(os.path.join(res, "summary.json")) else {}
    per = summ.get("federation_agents_per_trunk")
    if not sc:
        return
    fig, axes = plt.subplots(1, 2, figsize=(13, 5.2), sharey=True)
    for ax, topo, title in ((axes[0], "mono", "One trunk: 20k-file monorepo"),
                            (axes[1], "poly", "Sharded: 16 repos, and a federation of trunks")):
        Ns = sorted({r["n_agents"] for r in sc})
        off = [n * 60 / 20.7 for n in Ns]
        ax.plot(Ns, off, color=MUTED, lw=1.2, zorder=2)
        ax.annotate("agents' raw output", (Ns[1], off[1]), xytext=(4, 10), textcoords="offset points",
                    fontsize=8, color=MUTED, rotation=24)
        for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
            rows = sorted([r for r in sc if r["preset"] == key and r["topology"] == topo],
                          key=lambda r: r["n_agents"])
            if not rows:
                continue
            xs = [r["n_agents"] for r in rows]
            ys = [max(r["landings_per_h"], 0.3) for r in rows]
            k = key if (topo == "mono" or key != "holdout") else "holdout_poly"
            _line(ax, xs, ys, k, label_end=(key == "holdout"), hollow=[key == "cas_noretest"] * len(xs))
            if key == "cas_noretest":
                i = max(range(len(ys)), key=lambda j: ys[j])
                ax.annotate("main red ~100%\nof the time", (xs[i], ys[i]), xytext=(8, 10),
                            textcoords="offset points", fontsize=7.6, color=INK2)
        if topo == "poly" and fed:
            xs = [r["n_agents"] for r in fed]
            ys = [r["landings_per_h"] for r in fed]
            name, col, mk = STRAT["holdout_fed"]
            ax.plot(xs, ys, color=col, lw=2, zorder=3,
                    label=f"holdout, federated ({int(per)} agents per trunk)" if per else name)
            for x, y in zip(xs, ys):
                ax.plot([x], [y], marker=mk, ms=7, color=col, zorder=4)
            ax.annotate(f"{ys[-1]:,.0f}/h", (xs[-1], ys[-1]), xytext=(6, -2), textcoords="offset points",
                        va="center", fontsize=8.5, color=INK2)
        ax.set_xscale("log")
        ax.set_yscale("log")
        ax.set_ylim(0.2, 6e5)
        ax.set_title(title, loc="left")
        ax.set_xlabel("concurrent agents")
        _plain_log(ax)
        ax.legend(loc="upper left", fontsize=7.9)
    axes[0].set_ylabel("changes landed per hour (log)")
    fig.text(0.01, -0.04, "All lines except Cursor-style (hollow) count changes that reached a green ref "
             "(main, or holdout's verified). Points on the floor: no landings in the window. "
             "Federation = independent 20k-file trunks composed from the single-trunk runs.",
             fontsize=7.8, color=INK2)
    fig.suptitle("Throughput vs agents: which integration strategy keeps up", x=0.01, ha="left",
                 fontsize=12.5, fontweight="bold")
    _save(fig, os.path.join(res, "throughput_vs_agents.png"))


def latency(res):
    sc = _read(os.path.join(res, "scale.csv"))
    if not sc:
        return
    fig, ax = plt.subplots(figsize=(7.6, 4.6))
    for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
        rows = sorted([r for r in sc if r["preset"] == key and r["topology"] == "mono"
                       and not math.isnan(r["lat_p95"])], key=lambda r: r["n_agents"])
        if not rows:
            continue
        xs = [r["n_agents"] for r in rows]
        ys = [r["lat_p95"] for r in rows]
        hollow = [r["unfinished_share"] > 0.25 for r in rows]
        _line(ax, xs, ys, key, hollow=hollow)
    ax.set_xscale("log")
    ax.set_yscale("log")
    _plain_log(ax)
    ax.set_yticks([15, 30, 60, 120, 240, 480])
    ax.set_xlabel("concurrent agents (one trunk)")
    ax.set_ylabel("p95 submit -> landed (minutes, log)")
    ax.set_title("p95 time-to-land", loc="left")
    ax.text(0.0, -0.22, "Hollow marker: >25% of changes submitted in the window had not landed by its end, "
            "so the p95 is a lower bound\n(the queue is growing; the window is 6 h up to 1k agents, 3 h above). "
            "Cursor-style lands on a red main.", transform=ax.transAxes, fontsize=7.6, color=INK2)
    ax.legend(loc="upper left", bbox_to_anchor=(1.01, 1.0), fontsize=7.8)
    _save(fig, os.path.join(res, "p95_time_to_land.png"))


def green(res):
    sc = _read(os.path.join(res, "scale.csv"))
    if not sc:
        return
    fig, axes = plt.subplots(1, 2, figsize=(12, 4.2))
    ax = axes[0]
    bars = []
    for key in ("cas", "cas_noretest", "serial", "batched"):
        r = [x for x in sc if x["preset"] == key and x["topology"] == "mono" and x["n_agents"] == 1000]
        if r:
            bars.append((STRAT[key][0] + ": main", r[0]["green_main"], STRAT[key][1]))
    r = [x for x in sc if x["preset"] == "holdout" and x["topology"] == "mono" and x["n_agents"] == 1000]
    if r:
        bars.append(("holdout: verified ref", r[0]["verified_green"], STRAT["holdout"][1]))
        bars.append(("holdout: live ref", r[0]["green_main"], STRAT["holdout"][1]))
    ys = list(range(len(bars)))[::-1]
    for y, (lab, v, col) in zip(ys, bars):
        ax.barh(y, v * 100, height=0.55, color=col, zorder=3)
        ax.text(v * 100 + 1.5, y, f"{v * 100:.0f}%", va="center", fontsize=8.5, color=INK2)
    ax.set_yticks(ys)
    ax.set_yticklabels([b[0] for b in bars], fontsize=8.3)
    ax.set_xlim(0, 112)
    ax.set_xlabel("share of time the ref passes the full suite (%)")
    ax.set_title("Is main green? (1,000 agents, one trunk)", loc="left")
    ax.grid(axis="y", visible=False)
    ax = axes[1]
    for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
        rows = sorted([r for r in sc if r["preset"] == key and r["topology"] == "mono"
                       and not math.isnan(r["human_per_1k"])], key=lambda r: r["n_agents"])
        if rows:
            _line(ax, [r["n_agents"] for r in rows], [max(r["human_per_1k"], 0.5) for r in rows], key)
    ax.set_xscale("log")
    ax.set_yscale("log")
    _plain_log(ax)
    ax.set_xlabel("concurrent agents (one trunk)")
    ax.set_ylabel("human replans per 1,000 landings (log)")
    ax.set_title("Human interventions", loc="left")
    ax.legend(loc="upper left", fontsize=7.4)
    _save(fig, os.path.join(res, "green_and_humans.png"))


def waste(res):
    sc = _read(os.path.join(res, "scale.csv"))
    if not sc:
        return
    fig, axes = plt.subplots(1, 2, figsize=(12, 4.2))
    for ax, metric, lab in ((axes[0], "waste_agent_h_per_landing", "wasted agent-hours per landing"),
                            (axes[1], "sandbox_h_per_landing", "CI sandbox-hours per landing")):
        for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
            rows = sorted([r for r in sc if r["preset"] == key and r["topology"] == "mono"
                           and not math.isnan(r[metric])], key=lambda r: r["n_agents"])
            if rows:
                _line(ax, [r["n_agents"] for r in rows], [max(r[metric], 1e-3) for r in rows], key)
        ax.set_xscale("log")
        ax.set_yscale("log")
        _plain_log(ax)
        ax.set_xlabel("concurrent agents (one trunk)")
        ax.set_ylabel(lab + " (log)")
        ax.set_title(lab[0].upper() + lab[1:], loc="left")
    axes[0].legend(loc="upper left", fontsize=7.6)
    _save(fig, os.path.join(res, "waste_and_compute.png"))


def sensitivity(res):
    se = _read(os.path.join(res, "sensitivity.csv"))
    if not se:
        return
    order = [("p_rederive", "re-derive success p (0 = off)"), ("batch", "batch size (fixed; min-max adaptive)"),
             ("lanes", "lanes"), ("spec_depth", "speculation depth per lane"),
             ("predict_e", "claim-time prediction e"), ("wip_per_trunk", "WIP limit per trunk"),
             ("t_test_median", "full CI minutes"), ("base_on", "agents start from")]
    fig, axes = plt.subplots(2, 4, figsize=(14, 6.6))
    axes = axes.ravel()
    for ax, (sw, title) in zip(axes, order):
        rows = [r for r in se if r["sweep"] == sw]
        if not rows:
            ax.set_visible(False)
            continue

        def kx(r):
            v = str(r["value"])
            if sw == "base_on":
                return 0 if v == "live" else 1
            if "-" in v:                       # adaptive batches after the fixed sizes
                a, b = v.split("-")
                return 1000 + float(b)
            return float(v)

        rows.sort(key=kx)
        xs = list(range(len(rows)))
        ys = [r["landings_per_h"] for r in rows]
        lo = [r.get("landings_per_h_min", y) for r, y in zip(rows, ys)]
        hi = [r.get("landings_per_h_max", y) for r, y in zip(rows, ys)]
        ok = [(r["human_per_1k"] <= 100 and r["lat_p95"] <= 60) for r in rows]
        ax.vlines(xs, lo, hi, color=SLOT[0], lw=1.2, alpha=0.6, zorder=2)
        ax.plot(xs, ys, color=SLOT[0], lw=2, zorder=3)
        for x, y, good in zip(xs, ys, ok):
            ax.plot([x], [y], "o", ms=7, mfc=SLOT[0] if good else SURF, mec=SLOT[0], mew=1.6, zorder=4)
        labels = []
        for r in rows:
            v = r["value"]
            labels.append(str(int(v)) if isinstance(v, float) and v == int(v) and sw not in ("p_rederive", "predict_e")
                          else str(v))
        ax.set_xticks(xs)
        ax.set_xticklabels(labels, fontsize=8)
        ax.set_title(title, loc="left", fontsize=10)
        ax.set_ylim(bottom=0)
        ax.yaxis.set_major_formatter(FuncFormatter(_fmt_k))
    axes[0].set_ylabel("verified landings / h")
    axes[4].set_ylabel("verified landings / h")
    fig.text(0.01, -0.03, "holdout, 10,000 agents, one 20k-file trunk. Filled marker: meets the objective (<=100 human "
             "replans per 1k landings and p95 time-to-land <= 60 min); hollow: violates it. Whiskers: min-max over seeds.",
             fontsize=8.2, color=INK2)
    fig.suptitle("holdout sensitivity: one parameter at a time around the recommended configuration", x=0.01, ha="left",
                 fontsize=12.5, fontweight="bold")
    fig.tight_layout()
    _save(fig, os.path.join(res, "holdout_sensitivity.png"))


def ablation(res):
    ab = _read(os.path.join(res, "ablation.csv"))
    if not ab:
        return
    Ns = sorted({r["n_agents"] for r in ab})
    fig, axes = plt.subplots(1, len(Ns), figsize=(6.4 * len(Ns), 4.8), sharey=True)
    if len(Ns) == 1:
        axes = [axes]
    for ax, n in zip(axes, Ns):
        rows = sorted([r for r in ab if r["n_agents"] == n], key=lambda r: r["tag"])
        ys = list(range(len(rows)))[::-1]
        vmax = max(r["landings_per_h"] for r in rows)
        for y, r in zip(ys, rows):
            col = SLOT[1] if r["tag"].startswith("1 ") else SLOT[0]
            ax.barh(y, r["landings_per_h"], height=0.55, color=col, zorder=3)
            p95 = r["lat_p95"]
            ax.text(r["landings_per_h"] + vmax * 0.015, y,
                    f"{r['landings_per_h']:,.0f}/h  p95 {p95:,.0f} min  humans {r['human_per_1k']:,.0f}/1k",
                    va="center", fontsize=7.6, color=INK2)
        ax.set_yticks(ys)
        ax.set_yticklabels([r["tag"] for r in rows], fontsize=8.2)
        ax.set_xlim(0, vmax * 1.9)
        ax.set_xlabel("verified landings per hour")
        ax.set_title(f"{int(n):,} agents, one trunk", loc="left")
        ax.grid(axis="y", visible=False)
        ax.xaxis.set_major_formatter(FuncFormatter(_fmt_k))
    fig.suptitle("Ablation: from a tuned batched merge queue to holdout, one feature at a time", x=0.01, ha="left",
                 fontsize=12.5, fontweight="bold")
    fig.tight_layout()
    _save(fig, os.path.join(res, "ablation.png"))


def queue_ts(res):
    path = os.path.join(res, "timeseries_n1000.json")
    if not os.path.exists(path):
        return
    d = json.load(open(path))
    fig, ax = plt.subplots(figsize=(8, 4.4))
    for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
        s = d["series"].get(f"{key}|mono")
        if not s:
            continue
        xs = [p[0] / 60 for p in s]
        ys = [p[2] for p in s]
        name, col, _mk = STRAT[key]
        ax.plot(xs, ys, color=col, lw=2, label=name)
    ax.axvspan(0, 2, color=GRID, alpha=0.35, lw=0)
    ax.text(0.05, 1040, "warm-up", fontsize=8, color=MUTED)
    ax.set_ylim(0, 1100)
    ax.set_xlabel("simulated hours")
    ax.set_ylabel("tasks submitted, not yet landed")
    ax.set_title("Integration backlog over time (1,000 agents, one trunk)", loc="left")
    ax.text(0.0, -0.2, "Closed loop: each agent has at most one change in flight, so a backlog of ~1,000 means every "
            "agent is waiting on integration.\nholdout's backlog is bounded by its WIP limit; agents beyond it wait to "
            "claim work instead of queueing stale changes.", transform=ax.transAxes, fontsize=7.6, color=INK2)
    ax.legend(loc="lower right", fontsize=7.8)
    _save(fig, os.path.join(res, "queue_length.png"))


def platform(res):
    sc = _read(os.path.join(res, "scale.csv"))
    fed = _read(os.path.join(res, "federation.csv"))
    if not sc:
        return
    fig, ax = plt.subplots(figsize=(8, 4.6))
    for key in ("cas", "cas_noretest", "serial", "batched", "holdout"):
        rows = sorted([r for r in sc if r["preset"] == key and r["topology"] == "mono"], key=lambda r: r["n_agents"])
        if rows:
            _line(ax, [r["n_agents"] for r in rows], [max(r["git_rps_max_repo"], 0.01) for r in rows], key)
    if fed:
        xs = [r["n_agents"] for r in fed]
        ys = [max(r["cp_rps_total"], 0.01) for r in fed]
        name, col, mk = STRAT["holdout_fed"]
        ax.plot(xs, ys, color=col, lw=2, label="holdout federated: control-plane req/s (fork+token+delete)")
        for x, y in zip(xs, ys):
            ax.plot([x], [y], marker=mk, ms=7, color=col)
    ax.axhline(200, color=INK2, lw=1)
    ax.text(12, 230, "Artifacts limit: 2,000 req / 10 s (per repo for git, per namespace for control plane)",
            fontsize=7.8, color=INK2)
    ax.set_xscale("log")
    ax.set_yscale("log")
    _plain_log(ax)
    ax.set_xlabel("concurrent agents")
    ax.set_ylabel("requests / second (log)")
    ax.set_title("Platform budget: git requests on the busiest repo", loc="left")
    ax.legend(loc="lower right", fontsize=7.4)
    _save(fig, os.path.join(res, "platform_limits.png"))


def calibration(res):
    path = os.path.join(res, "calibration.json")
    if not os.path.exists(path):
        return
    c = json.load(open(path))
    fig, axes = plt.subplots(1, 2, figsize=(12, 4.3))
    ax = axes[0]
    s = c["semantic"]
    xs = [p[0] for p in s["model_curve"]]
    ax.plot(xs, [p[1] * 100 for p in s["model_curve"]], color=SLOT[0], lw=2, label="model (15% fragile changes)")
    ax.plot(xs, [p[1] * 100 for p in s["homogeneous_curve_same_q"]], color=MUTED, lw=1.4,
            label="same q, no fragility mix")
    for (n, v) in s["targets_landings_to_pbreak"]:
        ax.plot([n], [v * 100], "o", ms=9, mfc=SURF, mec=INK, mew=1.8, zorder=5)
    ax.annotate("Uber: 1 h / 10 h stale\n-> 10% / 20% break main", (s["targets_landings_to_pbreak"][1][0], 20),
                xytext=(-150, 25), textcoords="offset points", fontsize=8, color=INK2,
                arrowprops=dict(arrowstyle="-", color=MUTED, lw=0.8))
    ax.set_xscale("log")
    _plain_log(ax, "x")
    ax.set_xlabel("changes landed since the change was tested (staleness)")
    ax.set_ylabel("P(semantic break) %")
    ax.set_title("Semantic-conflict calibration", loc="left")
    ax.legend(loc="upper left", fontsize=8)
    ax = axes[1]
    t = c["textual"]
    cur = t["per_pr_conflict_vs_merges_F1000"]
    ax.plot([p[0] for p in cur], [p[1] * 100 for p in cur], color=SLOT[0], lw=2, label="model, 1k-file repo")
    for p in cur:
        ax.plot([p[0]], [p[1] * 100], "o", ms=6, color=SLOT[0])
    ax.axhline(27.67, color=INK2, lw=1)
    ax.text(1.05, 29.5, "AgenticFlict: 27.67% of 107k agent PRs conflicted", fontsize=8, color=INK2)
    ax.set_xscale("log")
    _plain_log(ax, "x")
    ax.set_xlabel("merges that land while the PR is open")
    ax.set_ylabel("P(textual conflict) %")
    ax.set_title(f"Textual-conflict calibration (h = {t['h_text']})", loc="left")
    ax.legend(loc="lower right", fontsize=8)
    _save(fig, os.path.join(res, "calibration.png"))


def make_all(res):
    for f in (throughput, latency, green, waste, sensitivity, ablation, queue_ts, platform, calibration):
        try:
            f(res)
        except Exception as e:   # one broken chart must not lose the others
            print(f"chart {f.__name__} failed: {e!r}")
