"""Simulation world: agents, trunks, conflict model, and integration strategies.

Strategies
----------
cas           1. direct push to one shared main: fetch, rebase, retest, CAS push; retry on
                 non-fast-forward.
cas_noretest  1b. same but push right after rebase, no retest (Cursor-style "accept some
                 turbulence"); a postsubmit loop on main detects and reverts culprits.
serial        2. branch + PR + serial merge queue (= batched with B=1, window=1).
batched       3. batched speculative merge queue (GitHub MQ / Zuul / bors): batches of B,
                 up to S batches tested speculatively on top of each other; a failure
                 cancels everything behind it and the failed batch is bisected.
holdout          4. fork per attempt + one integrator per lane: merge round onto `live` after
                 fast checks (two-speed trunk), full tests on batches of `live` advance
                 `verified`; culprits are reverted from `live`; textual/semantic conflicts
                 are re-derived (replay the recipe); optional lanes, scoped tests with
                 target-aware invalidation, claim-time conflict prediction.

Conflict model (see README for the derivation)
----------------------------------------------
* Textual: for every (file, earlier change that touched it after my base) pair, conflict
  with probability h_text. Draws are deterministic per (my revision, their revision, file)
  so a rebuilt speculative chain re-asks the same question and gets the same answer.
* Semantic (merges clean, tests fail): against every change I have not yet been validated
  with: q_file if we share a file, q_mod if we share only a module, q_far otherwise. A hit
  records a specific *partner*; I fail any test whose state contains that partner, until I
  am reworked/re-derived or the partner is reverted.
* Intrinsic: a change is broken on its own with p_bad (fast checks catch d_fast of those).
* Flaky: any CI run fails spuriously with p_flaky.
"""
from __future__ import annotations

import heapq
import math
import random
from bisect import bisect_right
from collections import deque

from .codebase import Codebase
from .core import Bucket, EventLoop, GroupJob, Integrator, Pool, Window, u01

REV = 1024

# change states
WORK, READY, STAGE1, CHAIN, LIVE, DONE, REWORK, REDERIVE, CYCLE, ABANDONED, SUBMIT = range(11)
# batch states
B_QUEUED, B_TESTING, B_PASSED, B_BLOCKED, B_FAILDEF, B_BISECT, B_DONE = range(7)


class Task:
    __slots__ = ("agent", "created", "first_submit", "parts", "left_done", "left_live",
                 "abandoned", "live_t", "useful")


class Change:
    __slots__ = ("id", "task", "files", "fset", "mods", "lane", "trunk", "rev", "base",
                 "val_seq", "partner", "sem_fast", "bad", "bad_fast", "state", "released",
                 "attempts", "rd", "live_seq", "batch", "was_live", "frag", "known_bad")


class Agent:
    __slots__ = ("id", "busy", "outstanding", "rework_q", "ns")


class Trunk:
    __slots__ = ("id", "seq", "land_cids", "bucket", "culprits", "red", "lanes",
                 "inflight", "pending_revert", "failed", "unres")


class Lane:
    __slots__ = ("id", "trunk", "ready", "s1_busy", "s1_util", "testing", "test_util",
                 "fullq", "chain", "bisecting", "unverified")


class Batch:
    __slots__ = ("id", "lane", "members", "key", "scope", "state", "token", "job")


class World:
    def __init__(self, p):
        self.p = p
        self.rng = random.Random(p.seed)
        self.hseed = random.Random(p.seed * 7919 + 13).getrandbits(63)
        self.loop = EventLoop()
        self.win = Window(p.warmup, p.warmup + p.measure)
        self.cb = Codebase(p, self.rng)
        self.pool = Pool(self.loop, p.test_capacity, self.win)
        F, M = self.cb.n_files, self.cb.n_modules
        self.fl_seq = [[] for _ in range(F)]
        self.fl_key = [[] for _ in range(F)]
        self.ml_seq = [[] for _ in range(M)]
        self.ml_cid = [[] for _ in range(M)]
        self.present = bytearray(1 << 16)
        self.inchain = bytearray(1 << 16)
        self.changes = {}
        self.next_id = 1
        self.inflight_cnt = [0] * F
        self.st = {}
        self.lat, self.lead, self.lat_live = [], [], []
        self.in_sys = 0
        self.in_sys_int = Integrator(self.win)
        self.wip = 0                       # tasks claimed and not yet done/abandoned
        self.wip_cap = p.wip_per_trunk * (p.n_repos if p.topology == "poly" else 1) if p.wip_per_trunk else 0
        self.wait_q = deque()              # agents waiting for admission
        self.ts = []
        self._mu = {k: math.log(getattr(p, k + "_median")) for k in
                    ("t_work", "t_resolve", "t_fix", "t_test", "t_fast", "t_rederive")}
        self.frag_hi = p.frag_mult
        self.frag_lo = (1.0 - p.frag_share * p.frag_mult) / (1.0 - p.frag_share)
        self._build_topology()
        self.agents = []
        for i in range(p.n_agents):
            a = Agent()
            a.id, a.busy, a.outstanding, a.rework_q = i, False, 0, deque()
            a.ns = i % max(1, p.namespaces)
            self.agents.append(a)
        self.cp_buckets = [Bucket(p.cp_rate_per_s, p.cp_burst, self.win) for _ in range(max(1, p.namespaces))]
        if p.strategy in ("cas", "cas_noretest"):
            self.strategy = DirectPush(self, retest=(p.strategy == "cas"))
        else:
            self.strategy = Pipeline(self)

    # ------------------------------------------------------------------ topology
    def _build_topology(self):
        p, cb = self.p, self.cb
        pipeline = p.strategy not in ("cas", "cas_noretest")
        if p.topology == "poly":
            self.trunk_of_mod, loads = cb.partition(p.n_repos)
            n_tr = p.n_repos
            lanes_per = 1
        else:
            self.trunk_of_mod = [0] * cb.n_modules
            n_tr = 1
            lanes_per = p.lanes if pipeline else 1
        self.trunks = []
        self.lane_of_mod = [None] * cb.n_modules
        lane_part, _ = cb.partition(lanes_per) if lanes_per > 1 else ([0] * cb.n_modules, [1.0])
        lid = 0
        for i in range(n_tr):
            T = Trunk()
            T.id, T.seq, T.land_cids = i, 0, []
            T.bucket = Bucket(p.git_rate_per_s, p.git_burst, self.win)
            T.culprits = {}
            T.red = Integrator(self.win)
            T.unres = []          # heap of (live_seq, live_time, change) not yet verified
            T.inflight = {}       # batch id -> batch (insertion-ordered: reproducible)
            T.pending_revert = set()
            T.failed = set()
            T.lanes = []
            for j in range(lanes_per):
                L = Lane()
                L.id, L.trunk = lid, T
                lid += 1
                L.ready, L.fullq, L.chain = deque(), deque(), deque()
                L.s1_busy, L.bisecting = False, False
                L.testing, L.unverified = 0, 0
                L.s1_util, L.test_util = Integrator(self.win), Integrator(self.win)
                T.lanes.append(L)
            self.trunks.append(T)
        for m in range(cb.n_modules):
            T = self.trunks[self.trunk_of_mod[m]]
            self.lane_of_mod[m] = T.lanes[lane_part[m] if lanes_per > 1 else 0]
        self.lanes = [L for T in self.trunks for L in T.lanes]

    # ------------------------------------------------------------------ helpers
    def cnt(self, k, v=1.0):
        if self.win.t0 <= self.loop.now <= self.win.t1:
            self.st[k] = self.st.get(k, 0.0) + v

    def ln(self, key):
        return self.rng.lognormvariate(self._mu[key], getattr(self.p, key + "_sigma"))

    def t_test(self):
        return self.ln("t_test")

    def t_fast(self):
        return self.ln("t_fast")

    def git(self, T, n):
        return T.bucket.delay(self.loop.now, n)

    def cp(self, a, n):
        ns = a.ns if a.ns >= 0 else -1 - a.ns
        return self.cp_buckets[ns].delay(self.loop.now, n)

    def new_id(self):
        i = self.next_id
        self.next_id += 1
        if i >= len(self.present):
            ext = bytes(len(self.present))
            self.present.extend(ext)
            self.inchain.extend(ext)
        return i

    def inchain_on(self, c):
        self.inchain[c.id] = 1

    def inchain_off(self, c):
        self.inchain[c.id] = 0

    def partner_present(self, pid):
        return self.present[pid] or self.inchain[pid]

    def is_culprit(self, c):
        if c.bad:
            return True
        pid = c.partner
        return pid is not None and (self.present[pid] or self.inchain[pid])

    def failscope(self, c):
        pc = self.changes.get(c.partner) if c.partner is not None else None
        return c.mods | pc.mods if pc is not None else c.mods

    def set_red(self, T):
        T.red.set(self.loop.now, 1.0 if T.culprits else 0.0)

    # ------------------------------------------------------------------ conflict model
    def textual_conflict(self, c, s, extra):
        """True if c (based at c.base) textually conflicts with landings in (c.base, s]
        on its trunk, or with any change in `extra` (pending ahead / earlier batchmates)."""
        h, hs = self.p.h_text, self.hseed
        ckey = c.id * REV + c.rev
        base = c.base
        if s > base:
            fl_seq, fl_key = self.fl_seq, self.fl_key
            for f in c.files:
                seqs = fl_seq[f]
                if seqs and seqs[-1] > base:
                    keys = fl_key[f]
                    for j in range(bisect_right(seqs, base), len(seqs)):
                        if u01(ckey, keys[j], f, hs) < h:
                            return True
        if extra:
            fs = c.fset
            for d in extra:
                if d is c or fs.isdisjoint(d.fset):
                    continue
                dkey = d.id * REV + d.rev
                for f in fs & d.fset:
                    if u01(ckey, dkey, f, hs) < h:
                        return True
        return False

    def sample_semantic(self, c, s, extra):
        """Find a semantic-conflict partner for c among changes it has not been validated
        with: landings in (c.val_seq, s] and the changes in `extra`."""
        if c.partner is not None and self.partner_present(c.partner):
            if s > c.val_seq:
                c.val_seq = s
            return
        p, rng = self.p, self.rng
        hs = self.hseed
        ckey = c.id * REV + c.rev
        found = None
        vs = c.val_seq
        fr = c.frag
        if s > vs:
            q_file, q_mod, q_far = p.q_file * fr, p.q_mod * fr, p.q_far * fr
            fl_seq, fl_key = self.fl_seq, self.fl_key
            mod_of = self.cb.module_of
            nfile_mod = {}
            for f in c.files:
                seqs = fl_seq[f]
                if not seqs or seqs[-1] <= vs:
                    continue
                i = bisect_right(seqs, vs)
                keys = fl_key[f]
                for j in range(i, len(seqs)):
                    k = keys[j]
                    if u01(ckey, k, f + 7777777, hs) < q_file and k // REV != c.id:
                        found = k // REV
                        break
                if found is not None:
                    break
                m = mod_of[f]
                nfile_mod[m] = nfile_mod.get(m, 0) + len(seqs) - i
            if found is None:
                n_mod_tot = 0
                for m in c.mods:
                    seqs = self.ml_seq[m]
                    if not seqs or seqs[-1] <= vs:
                        continue
                    i = bisect_right(seqs, vs)
                    n = len(seqs) - i
                    n_mod_tot += n
                    n_eff = n - nfile_mod.get(m, 0)
                    if n_eff > 0 and rng.random() < 1.0 - (1.0 - q_mod) ** n_eff:
                        pid = self.ml_cid[m][rng.randrange(i, len(seqs))]
                        if pid != c.id:
                            found = pid
                            break
                if found is None:
                    n_far = (s - vs) - n_mod_tot
                    if n_far > 0 and rng.random() < 1.0 - (1.0 - q_far) ** n_far:
                        pid = c.trunk.land_cids[rng.randrange(vs, s)]
                        if pid != c.id:
                            found = pid
            c.val_seq = s
        if found is None and extra:
            fs, ms = c.fset, c.mods
            q_file, q_mod, q_far = min(1.0, p.q_file * fr), p.q_mod * fr, p.q_far * fr
            for d in extra:
                if d is c:
                    continue
                if not fs.isdisjoint(d.fset):
                    q = 1.0 - (1.0 - q_file) ** len(fs & d.fset)
                elif not ms.isdisjoint(d.mods):
                    q = q_mod
                else:
                    q = q_far
                if u01(ckey, d.id * REV + d.rev, 99991, hs) < q:
                    found = d.id
                    break
        if found is not None:
            c.partner = found
            c.sem_fast = rng.random() < p.d_fast_sem
            self.cnt("sem_conflicts")

    # ------------------------------------------------------------------ trunk ops
    def land(self, c):
        T = c.trunk
        T.seq += 1
        s = T.seq
        T.land_cids.append(c.id)
        key = c.id * REV + c.rev
        fl_seq, fl_key = self.fl_seq, self.fl_key
        for f in c.files:
            fl_seq[f].append(s)
            fl_key[f].append(key)
        for m in c.mods:
            self.ml_seq[m].append(s)
            self.ml_cid[m].append(c.id)
        self.present[c.id] = 1
        self.inchain[c.id] = 0
        c.live_seq = s
        self.cnt("landings_raw")

    def revert(self, c):
        """Revert c from its trunk: a new landing touching c's files (others may conflict
        with it); c and anything that only failed because of c stop being culprits."""
        T = c.trunk
        self.present[c.id] = 0
        rid = self.new_id()
        T.seq += 1
        s = T.seq
        T.land_cids.append(rid)
        key = rid * REV
        for f in c.files:
            self.fl_seq[f].append(s)
            self.fl_key[f].append(key)
        for m in c.mods:
            self.ml_seq[m].append(s)
            self.ml_cid[m].append(rid)
        self.present[rid] = 1
        cleared = []
        if T.culprits.pop(c.id, None) is not None:
            cleared.append(c)
        for cid in [k for k, x in T.culprits.items() if x.partner == c.id and not x.bad]:
            cleared.append(T.culprits.pop(cid))
        self.set_red(T)
        self.cnt("reverts")
        return cleared

    # ------------------------------------------------------------------ agents
    def start(self):
        rng = self.rng
        for a in self.agents:
            self.loop.at(rng.random() * self.p.start_stagger, self.agent_loop, a)
        self.loop.at(0.0, self.sample_tick)

    def verified_staleness(self, T, now):
        """Age of the oldest live change not yet verified: how far the `verified` ref (a
        prefix of live where everything passed full tests or was reverted) lags `live`."""
        h = T.unres
        while h:
            seq, t, c = h[0]
            if c.state == LIVE and c.live_seq == seq and self.present[c.id]:
                return now - t
            heapq.heappop(h)
        return 0.0

    def sample_tick(self):
        now = self.loop.now
        if True:                       # record from t=0 (warm-up shown in charts; metrics use the window)
            ready = sum(len(L.ready) for L in self.lanes)
            unver = sum(L.unverified for L in self.lanes)
            red = sum(1 for T in self.trunks if T.culprits)
            vst = max(self.verified_staleness(T, now) for T in self.trunks) if self.p.two_speed else 0.0
            self.ts.append((round(now, 2), ready, self.in_sys, unver, red, round(vst, 2)))
        self.loop.at(now + self.p.sample_every, self.sample_tick)

    def agent_loop(self, a):
        if a.busy:
            return
        if a.rework_q:
            c, kind = a.rework_q.popleft()
            self.start_rework(a, c, kind)
            return
        if a.outstanding == 0:
            if self.wip_cap and self.wip >= self.wip_cap:
                if not a.ns < 0:
                    a.ns = -1 - a.ns            # mark as waiting (keeps namespace recoverable)
                    self.wait_q.append(a)
                return
            self.claim(a)

    def _admit(self):
        while self.wait_q and self.wip < self.wip_cap:
            a = self.wait_q.popleft()
            a.ns = -1 - a.ns
            self.agent_loop(a)

    def sample_task_for_claim(self):
        p, cb = self.p, self.cb
        e = p.predict_e
        if e <= 0.0:
            return cb.sample_task()
        rng, cnt = self.rng, self.inflight_cnt
        best, best_score = None, None
        for _ in range(p.predict_candidates):
            files, home = cb.sample_task()
            score = sum(cnt[f] for f in files) if rng.random() < e else 0
            if score == 0:
                if best is not None:
                    self.cnt("predict_avoided")
                return files, home
            if best_score is None or score < best_score:
                best, best_score = (files, home), score
        self.cnt("predict_forced")
        return best

    def make_changes(self, t, files, home):
        cb = self.cb
        mod_of = cb.module_of
        if self.p.topology == "poly":
            groups = {}
            for f in files:
                groups.setdefault(self.trunk_of_mod[mod_of[f]], []).append(f)
        else:
            groups = {0: list(files)}
        parts = []
        home_tr = self.trunk_of_mod[home]
        for tr, fl in groups.items():
            c = Change()
            c.id = self.new_id()
            c.task = t
            c.files = tuple(fl)
            c.fset = frozenset(fl)
            c.mods = frozenset(mod_of[f] for f in fl)
            hm = home if tr == home_tr else mod_of[fl[0]]
            c.lane = self.lane_of_mod[hm]
            c.trunk = self.trunks[tr]
            c.rev, c.base, c.val_seq = 0, 0, 0
            c.partner, c.sem_fast = None, False
            c.bad = self.rng.random() < self.p.p_bad
            c.bad_fast = self.rng.random() < self.p.d_fast
            c.state, c.released, c.attempts, c.rd = WORK, False, 0, 0
            c.live_seq, c.batch, c.was_live, c.known_bad = 0, None, False, False
            c.frag = self.frag_hi if self.rng.random() < self.p.frag_share else self.frag_lo
            self.changes[c.id] = c
            parts.append(c)
        return parts

    def claim(self, a):
        now = self.loop.now
        self.wip += 1
        files, home = self.sample_task_for_claim()
        t = Task()
        t.agent, t.created, t.first_submit = a, now, None
        t.abandoned, t.live_t = False, None
        t.parts = self.make_changes(t, files, home)
        t.left_done = t.left_live = len(t.parts)
        cnt = self.inflight_cnt
        for f in files:
            cnt[f] += 1
        a.busy = True
        a.outstanding += len(t.parts)
        d = self.strategy.claim_delay(a, t.parts)
        tw = self.ln("t_work")
        t.useful = tw
        self.cnt("claims")
        self.loop.at(now + d, self._fetched, a, t, tw)

    def base_seq(self, T):
        """Commit an agent starts from: live head, or (base_on=verified) the verified prefix."""
        if self.p.two_speed and self.p.base_on == "verified":
            h = T.unres
            while h:
                seq, _t, c = h[0]
                if c.state == LIVE and c.live_seq == seq and self.present[c.id]:
                    return seq - 1
                heapq.heappop(h)
        return T.seq

    def _fetched(self, a, t, tw):
        for c in t.parts:
            c.base = c.val_seq = self.base_seq(c.trunk)
        self.loop.at(self.loop.now + tw, self._work_done, a, t)

    def _work_done(self, a, t):
        a.busy = False
        t.first_submit = self.loop.now
        self.in_sys += 1
        self.in_sys_int.set(self.loop.now, self.in_sys)
        self.cnt("submits")
        for c in t.parts:
            self.strategy.submit(c)
        self.agent_loop(a)

    def release(self, c):
        """The agent may move on (change landed on main, or on `live` for two-speed)."""
        if c.released:
            return
        c.released = True
        a = c.task.agent
        a.outstanding -= 1
        cnt = self.inflight_cnt
        for f in c.files:
            cnt[f] -= 1
        if not a.busy:
            self.agent_loop(a)

    def unrelease(self, c):
        if not c.released:
            return
        c.released = False
        c.task.agent.outstanding += 1
        cnt = self.inflight_cnt
        for f in c.files:
            cnt[f] += 1

    def on_live(self, c):
        """Two-speed: first time all parts of the task are on live."""
        t = c.task
        c.state = LIVE
        if not c.was_live:
            c.was_live = True
            t.left_live -= 1
            if t.left_live == 0 and not t.abandoned:
                t.live_t = self.loop.now
                if self.win.inside(self.loop.now):
                    self.lat_live.append(self.loop.now - t.first_submit)
        self.release(c)

    def change_done(self, c):
        """c is on main (or verified). Records the task when all its parts are done."""
        c.state = DONE
        self.release(c)
        t = c.task
        t.left_done -= 1
        if t.left_done == 0 and not t.abandoned:
            now = self.loop.now
            self.wip -= 1
            self.in_sys -= 1
            self.in_sys_int.set(now, self.in_sys)
            if self.wait_q:
                self._admit()
            if self.win.inside(now):
                if t.first_submit >= self.win.t0:
                    self.st["done_of_window_submits"] = self.st.get("done_of_window_submits", 0.0) + 1
                self.st["landings"] = self.st.get("landings", 0.0) + 1
                self.st["useful_agent_min"] = self.st.get("useful_agent_min", 0.0) + t.useful
                self.lat.append(now - t.first_submit)
                self.lead.append(now - t.created)

    def abandon(self, c):
        """Human intervention: the task must be replanned; its agent work is wasted."""
        c.state = ABANDONED
        self.inchain[c.id] = 0
        self.cnt("human")
        t = c.task
        if not t.abandoned:
            t.abandoned = True
            self.cnt("waste_abandoned_min", t.useful)
            if t.left_done > 0:
                self.wip -= 1
                self.in_sys -= 1
                self.in_sys_int.set(self.loop.now, self.in_sys)
        self.release(c)
        if self.wait_q:
            self._admit()

    def bounce(self, c, kind):
        """Return c to its agent: kind 'text' (resolve conflict) or 'fix' (failing change)."""
        c.state = REWORK
        self.inchain[c.id] = 0
        self.unrelease(c)
        a = c.task.agent
        a.rework_q.append((c, kind))
        self.cnt("bounce_" + kind)
        if not a.busy:
            self.agent_loop(a)

    def start_rework(self, a, c, kind):
        a.busy = True
        d = self.ln("t_resolve" if kind == "text" else "t_fix")
        self.loop.at(self.loop.now + d, self._rework_done, a, c, kind, d)

    def _rework_done(self, a, c, kind, d):
        a.busy = False
        self.cnt("waste_rework_min", d)
        c.attempts += 1
        if c.attempts > self.p.max_attempts or (kind == "text" and self.rng.random() >= self.p.p_agent_fix):
            self.abandon(c)
            self.agent_loop(a)
            return
        self.renew(c, self.p.p_bad_rework)
        dd = self.strategy.resubmit_delay(c)
        self.loop.at(self.loop.now + dd, self.strategy.submit, c)
        self.agent_loop(a)

    def renew(self, c, pbad):
        """New revision of c rebased on the current trunk: old conflicts resolved."""
        c.rev += 1
        c.base = c.val_seq = self.base_seq(c.trunk)
        c.partner = None
        c.known_bad = False
        c.bad = self.rng.random() < pbad
        c.bad_fast = self.rng.random() < self.p.d_fast

    # ------------------------------------------------------------------ re-derive (holdout)
    def on_text_conflict(self, c):
        self.cnt("text_conflicts")
        if self.p.rederive and c.rd < self.p.max_attempts:
            self.rederive(c, "text")
        else:
            self.bounce(c, "text")

    def on_sem_failure(self, c):
        if self.p.rederive and c.rd < self.p.max_attempts:
            self.rederive(c, "sem")
        else:
            self.bounce(c, "fix")

    def on_culprit(self, c):
        self.cnt("culprits")
        if c.bad:
            self.cnt("culprits_bad")
            self.bounce(c, "fix")
        else:
            self.cnt("culprits_sem")
            self.on_sem_failure(c)

    def rederive(self, c, kind):
        c.state = REDERIVE
        self.inchain[c.id] = 0
        c.rd += 1
        d = self.rng.lognormvariate(self._mu["t_rederive"], self.p.t_rederive_sigma)
        self.cnt("rederive_attempts")
        self.cnt("waste_rederive_min", d)
        d += self.strategy.attempt_overhead(c)
        self.loop.at(self.loop.now + d, self._rederive_done, c, kind)

    def _rederive_done(self, c, kind):
        if self.rng.random() < self.p.p_rederive:
            self.cnt("rederive_success")
            self.renew(c, self.p.p_bad_rework)
            self.strategy.submit(c, priority=True)
        else:
            self.bounce(c, "text" if kind == "text" else "fix")

    # ------------------------------------------------------------------ run
    def run(self):
        self.start()
        self.loop.run(self.win.t1)
        return self


# ====================================================================== strategy 1 / 1b
class DirectPush:
    """Agents push straight to main with compare-and-swap (non-fast-forward => retry)."""

    def __init__(self, w: World, retest: bool):
        self.w, self.retest = w, retest
        if not retest:
            p = w.p
            for T in w.trunks:
                for i in range(p.postsubmit_parallel):
                    w.loop.at(i * p.t_test_median / p.postsubmit_parallel, self.post_start, T)

    def claim_delay(self, a, parts):
        w, p = self.w, self.w.p
        return max(w.git(c.trunk, p.req_fetch) for c in parts) + p.t_fetch

    def resubmit_delay(self, c):
        return 0.0

    def attempt_overhead(self, c):
        return 0.0

    def submit(self, c, priority=False):
        c.state = CYCLE
        self.cycle(c)

    def cycle(self, c):
        w, p = self.w, self.w.p
        d = w.git(c.trunk, p.req_fetch)           # wait for request budget
        w.loop.at(w.loop.now + d, self._snap, c)

    def _snap(self, c):
        """The fetch's ref advertisement: the commit we will rebase onto and CAS against."""
        w = self.w
        w.loop.at(w.loop.now + w.p.t_fetch, self._fetched, c, c.trunk.seq)

    def _fetched(self, c, s):
        w, p = self.w, self.w.p
        T = c.trunk
        if s > c.base and w.textual_conflict(c, s, ()):
            w.cnt("text_conflicts")
            w.bounce(c, "text")
            return
        c.base = s
        w.cnt("attempts")
        if self.retest:
            w.pool.submit(w.t_test(), self._tested, (c, s, 0), "cas_retest")
        else:
            d = p.t_rebase + p.t_push + w.git(T, p.req_push)
            w.loop.at(w.loop.now + d, self._push, c, s)

    def _tested(self, c, s, retry):
        w, p = self.w, self.w.p
        w.sample_semantic(c, s, ())
        fail = w.is_culprit(c)
        if not fail and w.rng.random() < p.p_flaky:
            if retry == 0:
                w.cnt("flaky_retries")
                w.pool.submit(w.t_test(), self._tested, (c, s, 1), "cas_retest")
                return
            fail = True
        if fail:
            w.cnt("test_failures")
            w.bounce(c, "fix")
            return
        d = p.t_push + w.git(c.trunk, p.req_push)
        w.loop.at(w.loop.now + d, self._push, c, s)

    def _push(self, c, s):
        w = self.w
        T = c.trunk
        if T.seq != s:
            # non-fast-forward: back off (capped exponential, full jitter), then refetch
            w.cnt("push_rejects")
            c.rd += 1
            cap = min(w.p.push_backoff_cap_s, 2.0 ** min(c.rd, 10)) / 60.0
            w.loop.at(w.loop.now + w.rng.random() * cap, self.cycle, c)
            return
        c.rd = 0
        culprit = False
        if not self.retest:
            w.sample_semantic(c, s, ())
            culprit = w.is_culprit(c)
        w.land(c)
        if culprit:
            T.culprits[c.id] = c
            w.set_red(T)
            w.cnt("escapes")
        w.change_done(c)

    # postsubmit loop (1b only): continuously test main's head; revert culprits found
    def post_start(self, T):
        w = self.w
        snap = list(T.culprits.keys())
        w.pool.submit(w.t_test(), self._post_done, (T, snap), "postsubmit")

    def _post_done(self, T, snap):
        w, p = self.w, self.w.p
        for cid in snap:
            if cid in T.culprits and cid not in T.pending_revert:
                T.pending_revert.add(cid)
                w.loop.at(w.loop.now + p.t_revert_human, self._do_revert, T, cid)
        self.post_start(T)

    def _do_revert(self, T, cid):
        w = self.w
        T.pending_revert.discard(cid)
        c = w.changes.get(cid)
        if c is None or cid not in T.culprits:
            return
        w.revert(c)
        w.cnt("net_reverts")
        c.task.left_done += 1       # it has to land again
        if c.task.left_done == 1 and not c.task.abandoned:
            w.wip += 1
            w.in_sys += 1
            w.in_sys_int.set(w.loop.now, w.in_sys)
        c.state = REWORK
        w.bounce(c, "fix")


# ====================================================================== strategies 2 / 3 / 4
class Pipeline:
    """Integrator pipeline. serial = B1/S1; batched = GitHub/Zuul/bors; holdout = all features.

    Non-two-speed (serial, batched): changes land on main only after their batch passes;
    batches form a speculative chain (each tested on top of the ones ahead); the head's
    failure cancels everything behind it and is bisected.

    Two-speed (holdout): a merge round lands on `live` after fast checks; full tests run on
    batches of live. A batch that passes (its test state contains every earlier live change)
    is verified. A batch whose failure is explained by an earlier, still-present culprit in
    an overlapping scope is BLOCKED and re-tested once that culprit is reverted; otherwise
    it is bisected (or, for a single change with eager_revert, reverted at once).
    """

    def __init__(self, w: World):
        p = w.p
        self.w = w
        self.two = p.two_speed
        self.fast = p.fast_filter or p.two_speed
        self.B, self.S = p.batch_size, p.spec_depth
        self.rmax = p.round_max if p.two_speed else p.batch_size
        self.scoped = p.scoped
        self.parallel = p.bisect == "parallel"
        self.forks = p.strategy == "holdout"
        self.eager = p.eager_revert
        self.bmax = max(p.batch_max, p.batch_size) if p.two_speed else p.batch_size
        self.ucap = p.unverified_cap or 4 * self.bmax * self.S
        self.bid = 0

    # --------------------------------------------------------------- platform costs
    def claim_delay(self, a, parts):
        w, p = self.w, self.w.p
        if self.forks:   # fork trunk (control plane), clone the fork (its own git budget)
            return w.cp(a, p.req_fork_cp * len(parts)) + p.t_fork + p.t_fetch
        return max(w.git(c.trunk, p.req_fetch) for c in parts) + p.t_fetch

    def resubmit_delay(self, c):
        w, p = self.w, self.w.p
        if self.forks:
            return w.cp(c.task.agent, p.req_fork_cp) + p.t_fork + p.t_fetch + p.t_push
        return w.git(c.trunk, p.req_fetch + p.req_push) + p.t_fetch + p.t_push

    def attempt_overhead(self, c):
        w, p = self.w, self.w.p
        if self.forks:
            return w.cp(c.task.agent, p.req_fork_cp) + p.t_fork
        return 0.0

    # --------------------------------------------------------------- submission
    def submit(self, c, priority=False):
        w, p = self.w, self.w.p
        now = w.loop.now
        c.state = SUBMIT
        if self.forks:
            d = p.t_push                          # push to the agent's own fork
            w.loop.at(now + d, self._enqueue, c, priority)
            if p.fork_ci:                         # the attempt's own CI, in parallel
                self._fork_ci_start(c, c.rev, 0)
        else:
            d = p.t_push + w.git(c.trunk, p.req_push)   # push a branch into the shared repo
            if p.presubmit:
                w.loop.at(now + d, self._presubmit, c, priority, 0)
            else:
                w.loop.at(now + d, self._enqueue, c, priority)

    def _presubmit(self, c, priority, retry):
        """PR CI, as GitHub runs it: on the PR merged into the *current* base branch, so it
        also catches semantic conflicts with everything that landed before the run."""
        w = self.w
        if c.state != SUBMIT:
            return
        s = c.trunk.seq
        if s > c.base and w.textual_conflict(c, s, None):
            w.on_text_conflict(c)                 # "This branch has conflicts"
            return
        c.base = s
        w.sample_semantic(c, s, None)
        w.pool.submit(w.t_test(), self._presubmit_done, (c, priority, retry), "presubmit")

    def _presubmit_done(self, c, priority, retry):
        w = self.w
        if c.state != SUBMIT:
            return
        real = w.is_culprit(c)
        flaky = (not real) and w.rng.random() < w.p.p_flaky
        if flaky and retry == 0:
            w.cnt("flaky_retries")
            self._presubmit(c, priority, 1)
            return
        if real or flaky:
            w.cnt("presubmit_caught")
            w.bounce(c, "fix")
            return
        self._enqueue(c, priority)

    def _fork_ci_start(self, c, rev, retry):
        """holdout: the attempt's fork is rebased onto the latest live and runs full CI while the
        integrator merges it; a failure names the culprit directly (no bisection)."""
        w = self.w
        s = w.base_seq(c.trunk)
        if not (s > c.base and w.textual_conflict(c, s, None)):
            w.sample_semantic(c, s, None)
        w.pool.submit(w.t_test(), self._fork_ci_done, (c, rev, retry), "fork_ci")

    def _fork_ci_done(self, c, rev, retry):
        w = self.w
        if c.rev != rev or c.state in (DONE, ABANDONED, REWORK, REDERIVE, CYCLE):
            return
        real = w.is_culprit(c)
        flaky = (not real) and w.rng.random() < w.p.p_flaky
        if not real and not flaky:
            return
        if flaky and retry == 0:
            w.cnt("flaky_retries")
            w.pool.submit(w.t_test(), self._fork_ci_done, (c, rev, 1), "fork_ci")
            return
        w.cnt("forkci_caught")
        if c.state in (SUBMIT, STAGE1):
            c.known_bad = True
        elif c.state == READY:
            try:
                c.lane.ready.remove(c)
            except ValueError:
                pass
            w.inchain[c.id] = 0
            w.on_culprit(c)
        elif c.state == LIVE:
            self.kill_on_live(c)

    def _enqueue(self, c, priority):
        if c.state != SUBMIT:
            return
        c.state = READY
        L = c.lane
        if priority:
            L.ready.appendleft(c)
        else:
            L.ready.append(c)
        self.try_stage1(L)

    def new_batch(self, L, members, key):
        b = Batch()
        self.bid += 1
        b.id, b.lane, b.members, b.key = self.bid, L, members, key
        b.scope = self._scope(members) if self.scoped else None
        b.state, b.token, b.job = B_QUEUED, 0, None
        for c in members:
            c.batch = b
        return b

    @staticmethod
    def _scope(members):
        s = set()
        for c in members:
            s |= c.mods
        return frozenset(s)

    # --------------------------------------------------------------- stage 1: merge (+fast)
    def try_stage1(self, L):
        if L.s1_busy or not L.ready:
            return
        w, p = self.w, self.w.p
        if self.two:
            if L.unverified >= self.ucap:
                return
        elif L.bisecting or len(L.chain) >= self.S:
            return
        n = min(self.rmax, len(L.ready))
        rnd = [L.ready.popleft() for _ in range(n)]
        for c in rnd:
            c.state = STAGE1
        L.s1_busy = True
        now = w.loop.now
        L.s1_util.set(now, 1.0)
        d = n * p.t_merge_per_change
        if not self.forks:     # integrator fetches each PR branch from the shared repo
            d += w.git(L.trunk, n * p.req_fetch) + p.t_fetch
        w.loop.at(now + d, self._s1_merged, L, rnd)

    def _s1_merged(self, L, rnd):
        w = self.w
        T = L.trunk
        s = T.seq
        ahead = [] if self.two else [c for bb in L.chain for c in bb.members]
        acc = []
        for c in rnd:
            if c.state != STAGE1:
                continue
            if c.known_bad:
                w.on_culprit(c)
                continue
            if w.textual_conflict(c, s, ahead + acc if (ahead or acc) else None):
                w.on_text_conflict(c)
                continue
            c.base = s
            w.inchain[c.id] = 1
            acc.append(c)
        if acc and self.fast:
            for i, c in enumerate(acc):
                w.sample_semantic(c, s, ahead + acc[:i])
            GroupJob(w.pool, [w.t_fast() for _ in acc], self._s1_fast_done, (L, acc), "fast")
        else:
            self._s1_finish(L, acc)

    def _s1_fast_done(self, L, acc):
        w = self.w
        surv = []
        for c in acc:
            if c.state != STAGE1:
                continue
            if c.known_bad:
                w.inchain[c.id] = 0
                w.on_culprit(c)
                continue
            if c.bad and c.bad_fast:
                w.cnt("fast_caught_bad")
                w.inchain[c.id] = 0
                w.bounce(c, "fix")
                continue
            if c.partner is not None and c.sem_fast and w.partner_present(c.partner):
                w.cnt("fast_caught_sem")
                w.inchain[c.id] = 0
                w.on_sem_failure(c)
                continue
            surv.append(c)
        self._s1_finish(L, surv)

    def _s1_finish(self, L, surv):
        w, p = self.w, self.w.p
        T = L.trunk
        L.s1_busy = False
        now = w.loop.now
        L.s1_util.set(now, 0.0)
        if self.two:
            s2 = T.seq
            landed = []
            for c in surv:
                if c.known_bad:
                    w.inchain[c.id] = 0
                    w.on_culprit(c)
                    continue
                if s2 > c.base:   # other lanes/reverts moved live during fast checks: re-merge
                    if w.textual_conflict(c, s2, None):
                        w.inchain[c.id] = 0
                        w.on_text_conflict(c)
                        continue
                    w.sample_semantic(c, s2, None)
                    c.base = s2
                w.land(c)
                if w.is_culprit(c):
                    T.culprits[c.id] = c
                heapq.heappush(T.unres, (c.live_seq, now, c))
                landed.append(c)
            if landed:
                w.set_red(T)
                w.git(T, p.req_push)          # integrator pushes the live ref
                for c in landed:
                    w.on_live(c)
                B = self.B
                for i in range(0, len(landed), B):
                    mem = landed[i:i + B]
                    b = self.new_batch(L, mem, mem[0].live_seq)
                    T.inflight[b.id] = b
                    L.fullq.append(b)
                    L.unverified += len(mem)
                self.try_full(L)
        elif surv:
            b = self.new_batch(L, surv, 0)
            L.chain.append(b)
            for c in surv:
                c.state = CHAIN
            self.start_test(b)
        self.try_stage1(L)

    # --------------------------------------------------------------- stage 2: full tests
    def try_full(self, L):
        if not L.fullq or L.testing >= self.S:
            return
        if self.two and self.bmax > self.B:
            self._try_full_adaptive(L)
            return
        failed = L.trunk.failed if self.two else None
        held = None
        while L.fullq and L.testing < self.S:
            b = L.fullq.popleft()
            if b.state != B_QUEUED:
                continue
            if failed and self._held(failed, b):
                if held is None:
                    held = deque()
                held.append(b)
                continue
            self.start_test(b)
        if held:
            L.fullq.extendleft(reversed(held))

    def _try_full_adaptive(self, L):
        """Coalesce queued batches so the free window slots cover the backlog: batch size
        = ceil(queued changes / free slots), between B and batch_max (adaptive batching)."""
        free = self.S - L.testing
        failed = L.trunk.failed
        ready, keep = [], deque()
        for b in L.fullq:
            if b.state != B_QUEUED:
                continue
            if failed and self._held(failed, b):
                keep.append(b)
            else:
                ready.append(b)
        if not ready:
            L.fullq = keep
            return
        ready.sort(key=lambda b: b.key)
        total = sum(len(b.members) for b in ready)
        target = min(self.bmax, max(self.B, -(-total // free)))
        groups, cur, size = [], [], 0
        for b in ready:
            if cur and size + len(b.members) > target:
                groups.append(cur)
                cur, size = [], 0
            cur.append(b)
            size += len(b.members)
        if cur:
            groups.append(cur)
        T = L.trunk
        for g in groups[:free]:
            head = g[0]
            if len(g) > 1:
                for x in g[1:]:
                    for c in x.members:
                        c.batch = head
                    head.members.extend(x.members)
                    x.state = B_DONE
                    T.inflight.pop(x.id, None)
                if self.scoped:
                    head.scope = self._scope(head.members)
                self.w.cnt("coalesced", len(g) - 1)
            self.start_test(head)
        for g in groups[free:]:
            keep.extend(g)
        L.fullq = keep

    def _held(self, failed, b):
        """Don't spend a test on a batch whose result would be confounded by an earlier,
        still-unresolved failure in an overlapping scope."""
        for f in failed:
            if f.key < b.key and (not self.scoped or not f.scope.isdisjoint(b.scope)):
                return True
        return False

    def start_test(self, b):
        w = self.w
        L = b.lane
        b.token += 1
        b.state = B_TESTING
        L.testing += 1
        L.test_util.set(w.loop.now, L.testing)
        if not self.two:
            ahead = []
            for bb in L.chain:
                if bb is b:
                    break
                ahead.extend(bb.members)
            s = L.trunk.seq
            for i, c in enumerate(b.members):
                w.sample_semantic(c, s, ahead + b.members[:i])
        b.job = w.pool.submit(w.t_test(), self._test_done, (b, b.token), "full")

    def _test_done(self, b, tok):
        if tok != b.token:
            return
        w = self.w
        L = b.lane
        L.testing -= 1
        L.test_util.set(w.loop.now, L.testing)
        b.job = None
        own = False
        for c in b.members:
            if w.is_culprit(c):
                own = True
                break
        flaky = (not own) and w.rng.random() < w.p.p_flaky
        if not self.two:
            b.state = B_FAILDEF if (own or flaky) else B_PASSED
            self.process_head(L)
            return
        T = L.trunk
        if self.external_culprit(T, b):
            b.state = B_BLOCKED
            w.cnt("blocked_tests")
        elif own or flaky:
            if flaky:
                w.cnt("flaky_batches")
            T.failed.add(b)
            if self.eager and len(b.members) == 1:
                w.cnt("eager_reverts")
                self._found(b, 0, slot=False)
            else:
                self.bisect(b)
        else:
            self._verify(b)
        self.try_full(L)

    def external_culprit(self, T, b):
        """Failure attribution (TAP/SubmitQueue style): is an earlier culprit still on live
        whose failing scope overlaps this batch's scope?"""
        if not T.culprits:
            return False
        mine = b.members
        key = b.key
        for x in T.culprits.values():
            if x.live_seq < key and x not in mine:
                if not self.scoped or not self.w.failscope(x).isdisjoint(b.scope):
                    return True
        return False

    def _verify(self, b):
        w = self.w
        L, T = b.lane, b.lane.trunk
        for c in b.members:
            c.batch = None
            w.change_done(c)
        L.unverified -= len(b.members)
        b.state = B_DONE
        T.inflight.pop(b.id, None)
        T.failed.discard(b)
        self.try_stage1(L)

    # --------------------------------------------------------------- non-two-speed head logic
    def process_head(self, L):
        w, p = self.w, self.w.p
        ch = L.chain
        landed_any = False
        while ch and not L.bisecting:
            b = ch[0]
            if b.state == B_PASSED:
                ch.popleft()
                for c in b.members:
                    w.land(c)
                    w.change_done(c)
                landed_any = True
                continue
            if b.state != B_FAILDEF:
                break
            # head failed: everything behind it is invalid
            L.bisecting = True
            later = list(ch)[1:]
            ch.clear()
            ch.append(b)
            back = []
            for x in later:
                if x.state == B_TESTING:
                    w.pool.cancel(x.job)
                    L.testing -= 1
                x.token += 1
                x.state = B_DONE
                back.extend(x.members)
            L.test_util.set(w.loop.now, L.testing)
            for c in reversed(back):
                w.inchain[c.id] = 0
                c.state = READY
                L.ready.appendleft(c)
            if later:
                w.cnt("cancelled_batches", len(later))
            if self.eager and len(b.members) == 1:
                w.cnt("eager_reverts")            # GitHub MQ / Zuul: eject the failing change, no re-run
                self._found(b, 0, slot=False)
            else:
                self.bisect(b)
            break
        if landed_any:
            w.git(L.trunk, p.req_push)
        self.try_stage1(L)

    # --------------------------------------------------------------- bisection
    def bisect(self, b):
        """Find the first culprit of a failed batch. The full batch is known to fail."""
        w = self.w
        b.state = B_BISECT
        w.cnt("bisections")
        if self.two:
            b.lane.testing += 1
            b.lane.test_util.set(w.loop.now, b.lane.testing)
        first = None
        for i, c in enumerate(b.members):
            if w.is_culprit(c):
                first = i
                break
        b.token += 1
        n = len(b.members)
        if self.parallel:
            if n == 1:
                self._confirm(b, b.token, first, [1], 0)
            else:   # probe every proper prefix at once
                b.job = GroupJob(w.pool, [w.t_test() for _ in range(n - 1)], self._par_done,
                                 (b, b.token, first), "probe")
        else:
            self._bin_step(b, b.token, first, 0, n)

    def _probe_fail(self, k, first):
        return (first is not None and k > first) or self.w.rng.random() < self.w.p.p_flaky

    def _par_done(self, b, tok, first):
        if tok != b.token:
            return
        n = len(b.members)
        fails = [k for k in range(1, n) if self._probe_fail(k, first)]
        if fails and fails == list(range(fails[0], n)):
            self._found(b, fails[0] - 1)          # monotone: prefixes pass, then all fail
            return
        self._confirm(b, tok, first, fails + [n], 0)

    def _confirm(self, b, tok, first, cands, i):
        w = self.w
        if i >= len(cands):
            self._bis_clean(b, passed=True)
            return
        b.job = w.pool.submit(w.t_test(), self._confirmed, (b, tok, first, cands, i), "probe")

    def _confirmed(self, b, tok, first, cands, i):
        if tok != b.token:
            return
        k = cands[i]
        if self._probe_fail(k, first):
            self._found(b, k - 1)
        elif k == len(b.members):
            self._bis_clean(b, passed=True)       # the whole batch passes on retry: it was a flake
        else:
            self._confirm(b, tok, first, cands, i + 1)

    def _bin_step(self, b, tok, first, lo, hi):
        w = self.w
        if hi - lo <= 1:
            b.job = w.pool.submit(w.t_test(), self._bin_confirm, (b, tok, first, lo, hi), "probe")
            return
        mid = (lo + hi) // 2
        b.job = w.pool.submit(w.t_test(), self._bin_probed, (b, tok, first, lo, hi, mid), "probe")

    def _bin_probed(self, b, tok, first, lo, hi, mid):
        if tok != b.token:
            return
        if self._probe_fail(mid, first):
            self._bin_step(b, tok, first, lo, mid)
        else:
            self._bin_step(b, tok, first, mid, hi)

    def _bin_confirm(self, b, tok, first, lo, hi):
        if tok != b.token:
            return
        if self._probe_fail(hi, first):
            self._found(b, hi - 1)
        else:
            self._bis_clean(b, passed=(hi == len(b.members)))

    def _bis_clean(self, b, passed):
        """No culprit found: the original failure was flaky (or a flaky probe misled us)."""
        w = self.w
        L = b.lane
        b.job = None
        if self.two:
            L.testing -= 1
            L.test_util.set(w.loop.now, L.testing)
            L.trunk.failed.discard(b)
            if passed:
                self._verify(b)
            else:
                self._restart(b)
            for LL in L.trunk.lanes:
                self.try_full(LL)
        else:
            L.bisecting = False
            if passed:
                b.state = B_PASSED
                self.process_head(L)
            else:
                b.state = B_DONE
                L.chain.clear()
                for c in reversed(b.members):
                    w.inchain[c.id] = 0
                    c.state = READY
                    L.ready.appendleft(c)
                self.try_stage1(L)

    def _cleared(self, T, c):
        """(key, failscope) of every culprit that stops being one when c is reverted."""
        out = [(c.live_seq, self.w.failscope(c))]
        for x in T.culprits.values():
            if x is not c and x.partner == c.id and not x.bad:
                out.append((x.live_seq, self.w.failscope(x)))
        return out

    def _found(self, b, idx, slot=True):
        w = self.w
        L = b.lane
        T = L.trunk
        b.job = None
        M = b.members
        culprit, good, rest = M[idx], M[:idx], M[idx + 1:]
        if self.two:
            if slot:
                L.testing -= 1
                L.test_util.set(w.loop.now, L.testing)
            for c in good:
                c.batch = None
                w.change_done(c)
            L.unverified -= len(good) + 1
            cleared = self._cleared(T, culprit)
            w.revert(culprit)
            culprit.batch = None
            T.failed.discard(b)
            w.on_culprit(culprit)
            if rest:
                b.members = rest
                if self.scoped:
                    b.scope = self._scope(rest)
                b.key = rest[0].live_seq
                b.token += 1
                b.state = B_QUEUED
                L.fullq.appendleft(b)
            else:
                T.inflight.pop(b.id, None)
                b.state = B_DONE
            for k, fs in cleared:
                self.invalidate_after(T, k, fs)
            for LL in T.lanes:
                self.try_full(LL)
                self.try_stage1(LL)
        else:
            for c in good:
                w.land(c)
                w.change_done(c)
            if good:
                w.git(T, w.p.req_push)
            w.inchain[culprit.id] = 0
            w.on_culprit(culprit)
            for c in reversed(rest):
                w.inchain[c.id] = 0
                c.state = READY
                L.ready.appendleft(c)
            b.state = B_DONE
            L.chain.clear()
            L.bisecting = False
            self.try_stage1(L)

    def _restart(self, x):
        w = self.w
        if x.state == B_TESTING:
            w.pool.cancel(x.job)
            x.lane.testing -= 1
            x.lane.test_util.set(w.loop.now, x.lane.testing)
        x.job = None
        x.token += 1
        x.state = B_QUEUED
        x.lane.trunk.failed.discard(x)
        x.lane.fullq.appendleft(x)
        w.cnt("restarted_batches")

    def invalidate_after(self, T, key, fs):
        """A culprit at `key` left live: later batches whose test saw it restart."""
        for x in list(T.inflight.values()):
            if x.key > key and x.state in (B_BLOCKED, B_TESTING):
                if not self.scoped or not fs.isdisjoint(x.scope):
                    self._restart(x)

    def kill_on_live(self, c):
        """Fork CI proved c broken while it sits unverified on live: revert it now (no
        bisection), retest its batch without it, restart later batches that saw it."""
        w = self.w
        b = c.batch
        if b is None or b.state in (B_BISECT, B_DONE):
            return False
        L, T = b.lane, b.lane.trunk
        cleared = self._cleared(T, c)
        w.revert(c)
        w.cnt("forkci_reverts")
        L.unverified -= 1
        b.members.remove(c)
        c.batch = None
        if not b.members:
            if b.state == B_TESTING:
                w.pool.cancel(b.job)
                L.testing -= 1
                L.test_util.set(w.loop.now, L.testing)
            T.inflight.pop(b.id, None)
            T.failed.discard(b)
            b.state = B_DONE
            b.job = None
        else:
            if self.scoped:
                b.scope = self._scope(b.members)
            b.key = b.members[0].live_seq
            if b.state == B_TESTING:
                self._restart(b)
        for k, fs in cleared:
            self.invalidate_after(T, k, fs)
        w.on_culprit(c)
        for LL in T.lanes:
            self.try_full(LL)
            self.try_stage1(LL)
        return True
