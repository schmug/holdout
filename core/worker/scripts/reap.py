#!/usr/bin/env python3
"""Run a command as a child *subreaper* so orphaned descendants get reaped.

`wrangler dev` exits without waiting for its workerd children, and PID 1 in some sandboxes never
reaps orphans, which leaves `[workerd] <defunct>` zombies behind. As a subreaper this wrapper
adopts those orphans and reaps them; when the main command exits it SIGKILLs any straggler
after a grace period, so nothing is left running.

Usage: python3 scripts/reap.py <command> [args...]
"""
import ctypes
import os
import signal
import subprocess
import sys
import time

PR_SET_CHILD_SUBREAPER = 36


def children_of(pid):
    out = []
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/stat") as f:
                stat = f.read()
            # field 4 (after the parenthesised comm) is ppid; field 3 is state
            rest = stat[stat.rindex(")") + 2 :].split()
            if int(rest[1]) == pid and rest[0] != "Z":
                out.append(int(d))
        except (OSError, ValueError):
            pass
    return out


def reap_nonblocking():
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return


def main():
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        ctypes.CDLL(None, use_errno=True).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    except (AttributeError, OSError):
        # Not Linux (macOS has no prctl): launchd reaps orphans there, so just run the command.
        child = subprocess.Popen(sys.argv[1:])
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, lambda s, _f: child.send_signal(s))
        while True:
            try:
                code = child.wait()
                break
            except InterruptedError:
                continue
        return code if code >= 0 else 1
    child = subprocess.Popen(sys.argv[1:])
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda s, _f: child.send_signal(s))
    code = None
    while code is None:
        try:
            pid, status = os.waitpid(-1, 0)
        except ChildProcessError:
            break
        except InterruptedError:
            continue
        if pid == child.pid:
            code = os.waitstatus_to_exitcode(status)
    # main command finished: give adopted stragglers a moment, then kill and reap them
    deadline = time.time() + 10
    while children_of(os.getpid()) and time.time() < deadline:
        reap_nonblocking()
        time.sleep(0.1)
    for pid in children_of(os.getpid()):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    time.sleep(0.2)
    reap_nonblocking()
    return code if code is not None and code >= 0 else 1


if __name__ == "__main__":
    sys.exit(main())
