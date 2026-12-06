"""Discrete-event core: event loop, CI sandbox pool, rate limiters, helpers."""
from __future__ import annotations

import heapq
from collections import deque

_M64 = 0xFFFFFFFFFFFFFFFF


def u01(a: int, b: int, c: int, seed: int) -> float:
    """Deterministic uniform(0,1) for an (a, b, c) triple (splitmix64 finaliser).

    Used for *pairwise* conflict draws so that re-checking the same pair of change
    revisions (e.g. after a speculative chain is rebuilt) gives the same answer.
    """
    x = ((a * 0x9E3779B97F4A7C15) ^ (b * 0xC2B2AE3D27D4EB4F) ^ (c * 0x165667B19E3779F9) ^ seed) & _M64
    x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & _M64
    x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & _M64
    x ^= x >> 31
    return x * 5.421010862427522e-20


class EventLoop:
    __slots__ = ("now", "_h", "_c", "events")

    def __init__(self):
        self.now = 0.0
        self._h = []
        self._c = 0
        self.events = 0

    def at(self, t, fn, *args):
        self._c += 1
        heapq.heappush(self._h, (t, self._c, fn, args))

    def run(self, until: float):
        h = self._h
        pop = heapq.heappop
        n = 0
        while h:
            if h[0][0] > until:
                break
            t, _, fn, args = pop(h)
            self.now = t
            fn(*args)
            n += 1
        self.events += n
        self.now = until


class Window:
    """Measurement window bookkeeping: only events inside [t0, t1] count."""
    __slots__ = ("t0", "t1")

    def __init__(self, t0, t1):
        self.t0, self.t1 = t0, t1

    def inside(self, t):
        return self.t0 <= t <= self.t1

    def overlap(self, a, b):
        lo = a if a > self.t0 else self.t0
        hi = b if b < self.t1 else self.t1
        return hi - lo if hi > lo else 0.0


class Integrator:
    """Time integral of a piecewise-constant value, clipped to the window."""
    __slots__ = ("v", "t", "acc", "w", "peak")

    def __init__(self, w: Window, v=0.0):
        self.v, self.t, self.acc, self.w, self.peak = v, 0.0, 0.0, w, v

    def set(self, now, v):
        if self.v:
            self.acc += self.v * self.w.overlap(self.t, now)
        self.t, self.v = now, v
        if v > self.peak and self.w.inside(now):
            self.peak = v

    def close(self, now):
        self.set(now, self.v)
        return self.acc


class Job:
    __slots__ = ("dur", "cb", "args", "cat", "t0", "state")


class Pool:
    """FIFO pool of CI sandboxes (capacity C). Supports cancelling running jobs."""

    def __init__(self, loop: EventLoop, cap: int, w: Window):
        self.loop, self.cap, self.w = loop, cap, w
        self.busy = 0
        self.q = deque()
        self.util = Integrator(w)
        self.compute = {}            # category -> sandbox-minutes inside window
        self.cancelled = 0.0
        self.wait = 0.0              # total queueing minutes (window)
        self.jobs = 0

    def submit(self, dur, cb, args, cat):
        j = Job()
        j.dur, j.cb, j.args, j.cat, j.state = dur, cb, args, cat, 0
        j.t0 = self.loop.now        # enqueue time until started
        if self.busy < self.cap:
            self._start(j)
        else:
            self.q.append(j)
        return j

    def _start(self, j):
        now = self.loop.now
        if self.w.inside(now):
            self.wait += now - j.t0
            self.jobs += 1
        self.busy += 1
        self.util.set(now, self.busy)
        j.state, j.t0 = 1, now
        self.loop.at(now + j.dur, self._finish, j)

    def _account(self, j, minutes):
        m = self.w.overlap(j.t0, j.t0 + minutes)
        if m:
            self.compute[j.cat] = self.compute.get(j.cat, 0.0) + m

    def _finish(self, j):
        if j.state != 1:
            return
        self.busy -= 1
        self.util.set(self.loop.now, self.busy)
        j.state = 2
        self._account(j, j.dur)
        self._next()
        j.cb(*j.args)

    def _next(self):
        q = self.q
        while q and self.busy < self.cap:
            j = q.popleft()
            if j.state == 0:
                self._start(j)

    def cancel(self, j):
        if j is None:
            return
        if j.state == 1:
            now = self.loop.now
            self.busy -= 1
            self.util.set(now, self.busy)
            j.state = 3
            spent = now - j.t0
            self._account(j, spent)
            self.cancelled += self.w.overlap(j.t0, now)
            self._next()
        elif j.state == 0:
            j.state = 3


class GroupJob:
    """Run several sandbox jobs in parallel; callback(results...) when all finish."""
    __slots__ = ("left", "cb", "args", "jobs", "dead")

    def __init__(self, pool: Pool, durs, cb, args, cat):
        self.left = len(durs)
        self.cb, self.args, self.dead = cb, args, False
        self.jobs = [pool.submit(d, self._part, (), cat) for d in durs]

    def _part(self):
        self.left -= 1
        if self.left == 0 and not self.dead:
            self.cb(*self.args)

    def cancel(self, pool: Pool):
        self.dead = True
        for j in self.jobs:
            pool.cancel(j)


class Bucket:
    """GCRA token bucket: rate r requests/minute, burst b. FIFO delays, O(1)."""
    __slots__ = ("T", "tau", "tat", "reqs", "wait", "w", "peak_win", "_win_t", "_win_n")

    def __init__(self, rate_per_s: float, burst: int, w: Window):
        self.T = 1.0 / (rate_per_s * 60.0)       # minutes per request
        self.tau = burst * self.T
        self.tat = 0.0
        self.reqs = 0                              # requests inside window
        self.wait = 0.0                            # total throttle wait inside window
        self.w = w
        self.peak_win = 0                          # max requests in any 10 s bucket (window)
        self._win_t = -1
        self._win_n = 0

    def delay(self, now: float, n: int) -> float:
        tat = self.tat if self.tat > now else now
        d = tat + n * self.T - self.tau - now
        self.tat = tat + n * self.T
        if d < 0:
            d = 0.0
        if self.w.inside(now):
            self.reqs += n
            self.wait += d
            slot = int((now + d) * 6)              # 10-second slots
            if slot != self._win_t:
                self._win_t, self._win_n = slot, 0
            self._win_n += n
            if self._win_n > self.peak_win:
                self.peak_win = self._win_n
        return d
