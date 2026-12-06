#!/usr/bin/env python3
"""The stand-in CLI of the front door's end-to-end comparison (tests/front-door/e2e.ts).

Installed as `claude` in a bin directory of its own. It writes probe.json into its
working directory: everything about the process it was started as that the
comparison asks about (its nice once the runner's renice has landed, see
settled_nice). Then it prints claude's ready line, waits until a file
`release` appears in its working directory (every 20 ms, for 180 s at most) and
exits 0. The script creates `release` once probe.json is there and the captured
output has stopped growing, so the runner's start-up output is complete before
the agent ends.

A file `stop-pid` in the working directory names the process (the script's own
child) at which the walk up the ancestors stops.
"""
import json
import os
import resource
import signal
import sys
import time

SIGNALS = ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP", "SIGPIPE", "SIGCHLD", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGWINCH"]
LIMITS = ["RLIMIT_NOFILE", "RLIMIT_NPROC", "RLIMIT_STACK", "RLIMIT_CORE"]


def text(b):
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return "hex:" + b.hex()


def read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return None


def proc_fields(pid, names):
    """Fields of /proc/<pid>/status (Linux)."""
    raw = read("/proc/%d/status" % pid)
    if raw is None:
        return None
    out = {}
    for line in raw.decode("utf-8", "replace").splitlines():
        key, _, value = line.partition(":")
        if key in names:
            out[key] = value.strip()
    return out


def command_of(pid):
    """A process's command name and arguments: /proc on Linux, ps elsewhere."""
    cmdline = read("/proc/%d/cmdline" % pid)
    if cmdline is not None:
        comm = (read("/proc/%d/comm" % pid) or b"").decode("utf-8", "replace").strip()
        return {"comm": comm, "args": [text(a) for a in cmdline.split(b"\0") if a]}
    try:
        import subprocess

        comm = subprocess.run(["ps", "-o", "comm=", "-p", str(pid)], capture_output=True).stdout
        args = subprocess.run(["ps", "-o", "args=", "-p", str(pid)], capture_output=True).stdout
        return {"comm": text(comm).strip(), "args": text(args).strip().split(" ")}
    except Exception as e:  # noqa: BLE001
        return {"error": str(e)}


def parent_of(pid):
    fields = proc_fields(pid, {"PPid"})
    if fields is not None:
        return int(fields.get("PPid", "0"))
    try:
        import subprocess

        return int(subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True).stdout.strip() or 0)
    except Exception:  # noqa: BLE001
        return 0


def fd_info(pid, fd):
    raw = read("/proc/%d/fdinfo/%d" % (pid, fd))
    if raw is None:
        return None
    for line in raw.decode().splitlines():
        if line.startswith("flags:"):
            return line.split(":", 1)[1].strip()
    return None


def expected_nice():
    """The nice the runner gives the agent: AGENT_YES_AGENT_NICE parsed as
    ts/agentNice.ts and rs/src/pty_spawner.rs parse it (0..19, default 5), or
    None when it is 0, which turns the renice off."""
    raw = os.environ.get("AGENT_YES_AGENT_NICE", "")
    try:
        n = float(raw)
    except ValueError:
        n = float("nan")
    if raw.strip() == "" or n != n or n in (float("inf"), float("-inf")):
        return 5
    n = max(0, min(19, int(n)))
    return n or None


def settled_nice():
    """The runner renices the agent from outside, just after it spawns it, so the
    agent can start before the renice lands and read the nice it inherited (on
    the macOS runners -10). Wait, up to 3 s, for the expected value; a missing
    renice still shows as the inherited value."""
    want = expected_nice()
    deadline = time.time() + 3
    nice = os.nice(0)
    while want is not None and nice != want and time.time() < deadline:
        time.sleep(0.01)
        nice = os.nice(0)
    return nice


def main():
    probe = {}
    probe["args"] = [text(os.fsencode(a)) for a in sys.argv[1:]]
    probe["env"] = {text(k): text(v) for k, v in sorted(os.environb.items())}
    probe["cwd"] = os.getcwd()
    probe["tty"] = [os.isatty(fd) for fd in (0, 1, 2)]
    try:
        size = os.get_terminal_size(1)
        probe["size"] = [size.columns, size.lines]
    except OSError:
        probe["size"] = None
    probe["limits"] = {name: list(resource.getrlimit(getattr(resource, name))) for name in LIMITS if hasattr(resource, name)}
    mask = os.umask(0)
    os.umask(mask)
    probe["umask"] = oct(mask)
    probe["nice"] = settled_nice()
    probe["signals"] = {}
    for name in SIGNALS:
        num = getattr(signal, name, None)
        if num is None:
            continue
        handler = signal.getsignal(num)
        probe["signals"][name] = "ignored" if handler == signal.SIG_IGN else "default" if handler == signal.SIG_DFL else "python"
    probe["blocked"] = sorted(signal.Signals(s).name for s in signal.pthread_sigmask(signal.SIG_BLOCK, []))
    probe["blocking"] = [os.get_blocking(fd) for fd in (0, 1, 2)]
    pid = os.getpid()
    probe["pid"] = pid
    probe["ppid"] = os.getppid()
    probe["pgrp"] = os.getpgrp()
    probe["sid"] = os.getsid(0)
    try:
        probe["fg"] = os.tcgetpgrp(1) if os.isatty(1) else None
    except OSError:
        probe["fg"] = None
    # The script writes stop-pid as soon as it knows the pid it started.
    for _ in range(100):
        if os.path.exists("stop-pid"):
            break
        time.sleep(0.02)
    stop = read("stop-pid")
    stop = int(stop.strip()) if stop else 1
    chain = []
    p = os.getppid()
    while p > 1 and len(chain) < 12:
        entry = {"pid": p}
        entry.update(command_of(p))
        chain.append(entry)
        if p == stop:
            break
        p = parent_of(p)
    probe["ancestors"] = chain
    parent = os.getppid()
    status = proc_fields(parent, {"SigIgn", "SigBlk"})
    if status is not None:
        probe["parentSignals"] = status
        limits = read("/proc/%d/limits" % parent)
        probe["parentLimits"] = limits.decode("utf-8", "replace").splitlines() if limits else None
        probe["parentFdFlags"] = [fd_info(parent, fd) for fd in (0, 1, 2)]

    with open("probe.json.tmp", "w") as f:
        json.dump(probe, f, indent=1, sort_keys=True)
    os.replace("probe.json.tmp", "probe.json")

    sys.stdout.write("? for shortcuts\n")
    sys.stdout.flush()
    deadline = time.time() + 180
    while time.time() < deadline:
        if os.path.exists("release"):
            return 0
        time.sleep(0.02)
    return 3


if __name__ == "__main__":
    sys.exit(main())
