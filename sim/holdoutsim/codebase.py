"""Codebase model: files grouped into modules, Zipf popularity, task footprints.

A task (one agent change) picks a *home* module by popularity, then touches k
files (k ~ discretised lognormal). Each file after the first comes from the
home module with probability 1 - cross_module_p, otherwise from a module drawn
by popularity. Within a module, files are Zipf-distributed too, so every module
has a few hot files (registries, routers, index files).
"""
from __future__ import annotations

import heapq
import math
from bisect import bisect_right
from itertools import accumulate


class Codebase:
    def __init__(self, p, rng):
        self.p = p
        self.rng = rng
        F, ms = p.n_files, p.module_size
        M = (F + ms - 1) // ms
        self.n_files, self.n_modules = F, M
        self.module_of = [f // ms for f in range(F)]
        self.first_file = [m * ms for m in range(M)]
        self.size_of = [min(F, (m + 1) * ms) - m * ms for m in range(M)]
        w = [1.0 / (r + 1) ** p.zipf_module for r in range(M)]
        tot = sum(w)
        self.mod_w = [x / tot for x in w]
        self.mod_cum = list(accumulate(self.mod_w))
        self.mod_cum[-1] = 1.0
        # one cumulative table per distinct module size (all but maybe the last are equal)
        self._file_cum = {}
        for sz in set(self.size_of):
            fw = [1.0 / (r + 1) ** p.zipf_file for r in range(sz)]
            ft = sum(fw)
            c = list(accumulate(x / ft for x in fw))
            c[-1] = 1.0
            self._file_cum[sz] = c
        self._mu_k = math.log(p.k_median)

    # ------------------------------------------------------------------ sampling
    def sample_module(self) -> int:
        return bisect_right(self.mod_cum, self.rng.random())

    def sample_file_in(self, m: int) -> int:
        c = self._file_cum[self.size_of[m]]
        return self.first_file[m] + bisect_right(c, self.rng.random())

    def sample_k(self) -> int:
        p = self.p
        k = int(round(math.exp(self._mu_k + p.k_sigma * self.rng.gauss(0.0, 1.0))))
        return 1 if k < 1 else (p.k_max if k > p.k_max else k)

    def sample_task(self):
        """Return (files: tuple[int] sorted, home_module: int)."""
        rng = self.rng
        x = self.p.cross_module_p
        home = self.sample_module()
        k = self.sample_k()
        files = {self.sample_file_in(home)}
        tries = 0
        while len(files) < k and tries < 8 * k:
            tries += 1
            m = home if rng.random() >= x else self.sample_module()
            files.add(self.sample_file_in(m))
        return tuple(sorted(files)), home

    # ------------------------------------------------------------------ partitions
    def partition(self, n_parts: int):
        """Greedy popularity-balanced assignment of modules to n parts.

        Returns (part_of_module, load_of_part). The hottest module cannot be split,
        so max(load) >= max(mod_w): that is the Amdahl cap on lane/repo speedup.
        """
        part_of = [0] * self.n_modules
        loads = [0.0] * n_parts
        if n_parts <= 1:
            return part_of, [1.0]
        heap = [(0.0, i) for i in range(n_parts)]
        for m in sorted(range(self.n_modules), key=lambda m: -self.mod_w[m]):
            load, i = heapq.heappop(heap)
            part_of[m] = i
            load += self.mod_w[m]
            loads[i] = load
            heapq.heappush(heap, (load, i))
        return part_of, loads

    # ------------------------------------------------------------------ diagnostics
    def file_weights(self):
        """Exact marginal P(a uniformly random file draw is f) under the home-module draw."""
        out = [0.0] * self.n_files
        for m in range(self.n_modules):
            c = self._file_cum[self.size_of[m]]
            prev = 0.0
            for i, ci in enumerate(c):
                out[self.first_file[m] + i] = self.mod_w[m] * (ci - prev)
                prev = ci
        return out
