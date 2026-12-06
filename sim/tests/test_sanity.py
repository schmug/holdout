"""Fast sanity checks (about 20 s): python3 tests/test_sanity.py

Each test pins a property the results depend on: determinism, Little's law, and the
first-order capacity bounds the simulator must respect.
"""
import math
import multiprocessing as mp
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from holdoutsim import preset, simulate  # noqa: E402
from holdoutsim.calibrate import bounds  # noqa: E402

H = dict(warmup=60.0, measure=240.0)


def _run(args):
    name, kw = args
    junk = [object() for _ in range(5000 * kw.pop("_junk", 1))]   # different heap per worker
    r = simulate(preset(name, **kw))
    return r["landings_per_h"], r["human_per_1k"]


def test_deterministic_across_processes():
    specs = [("holdout", dict(n_agents=500, seed=3, _junk=i + 1, **H)) for i in range(3)]
    with mp.Pool(2) as pool:
        out = pool.map(_run, specs)
    assert len(set(out)) == 1, out


def test_serial_respects_cap():
    p = preset("serial", n_agents=100, seed=1, **H)
    r = simulate(p)
    assert r["landings_per_h"] <= bounds(p)["serial_cap_per_h"] * 1.05, r["landings_per_h"]


def test_cas_noretest_respects_race_window_bound():
    p = preset("cas_noretest", n_agents=1000, seed=1, **H)
    r = simulate(p)
    assert r["landings_per_h"] <= bounds(p)["cas_noretest_cap_per_h"] * 1.05, r["landings_per_h"]


def test_littles_law_holds_when_stable():
    r = simulate(preset("holdout", n_agents=100, seed=2, warmup=120.0, measure=480.0))
    assert abs(r["little_R"] - r["lat_mean"]) / r["lat_mean"] < 0.15, (r["little_R"], r["lat_mean"])


def test_queues_keep_main_green_and_holdout_verified_green():
    for name in ("serial", "batched", "cas"):
        assert simulate(preset(name, n_agents=50, seed=1, **H))["green_main"] == 1.0
    assert simulate(preset("holdout", n_agents=50, seed=1, **H))["verified_green"] == 1.0


def test_holdout_beats_tuned_batched_queue():
    b = simulate(preset("batched", n_agents=300, batch_size=1, spec_depth=32, seed=4, **H))
    n = simulate(preset("holdout", n_agents=300, seed=4, **H))
    assert n["landings_per_h"] > 3 * b["landings_per_h"], (n["landings_per_h"], b["landings_per_h"])


if __name__ == "__main__":
    fails = 0
    for k, f in sorted(globals().items()):
        if k.startswith("test_") and callable(f):
            try:
                f()
                print("PASS", k)
            except AssertionError as e:
                fails += 1
                print("FAIL", k, e)
    sys.exit(1 if fails else 0)
