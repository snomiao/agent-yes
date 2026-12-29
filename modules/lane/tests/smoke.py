"""Offline macOS integration check. Run after building the CLI and module."""

import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
STUB = """#!/usr/bin/python3 -I
import json,os,select,sys,time,tty
if "--version" in sys.argv:
    print("codex-cli 0.0.1")
    sys.exit()
assert "--robust" not in sys.argv
tty.setraw(0)
with open("instances","a") as f:
    print(json.dumps([os.getpid(),os.getppid()]),file=f,flush=True)
print("fixture ready - ? for shortcuts",flush=True)
print("› ",end="",flush=True)
stream = os.open("control",os.O_RDWR|os.O_NONBLOCK)
incoming = b""
deadline = time.monotonic() + 150
while time.monotonic() < deadline:
    readable,_,_ = select.select([0,stream],[],[],5)
    for fd in readable:
        chunk = os.read(fd,4096)
        if not chunk: sys.exit()
        incoming += chunk
        line = incoming
        # Like a terminal program, wait for the submit key before acting.
        if fd == 0 and b"\\r" not in line and b"\\n" not in line:
            continue
        if b"/exit" in line or b"/quit" in line or b"finish" in line:
            sys.exit()
        if b"crash" in line:
            sys.exit(11)
        if b"second" in line:
            with open("received","a") as f:
                print("received",file=f)
            incoming = b""
            print("› second\\r\\nacknowledged\\r\\n› ",end="",flush=True)
"""


def until(predicate, label, seconds=30):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = predicate()
        if value:
            return value
        time.sleep(0.1)
    raise RuntimeError("timeout waiting for " + label)


def run(base, runner):
    home = base / "home"
    tools = base / "bin"
    package = base / "package"
    work = base / "one"
    review = base / "two"
    for directory in [home, tools, package, work, review]:
        directory.mkdir(mode=0o700)
    for cwd in [work, review]:
        os.mkfifo(cwd / "control")
    (tools / "bun").symlink_to(shutil.which("bun"))
    (tools / "codex").write_text(STUB)
    (tools / "codex").chmod(0o700)
    shutil.copytree(ROOT / "dist", package / "dist")
    for name in ("package.json", "default.config.yaml"):
        shutil.copyfile(ROOT / name, package / name)
    (package / "node_modules").symlink_to(ROOT / "node_modules")
    host = package / "rs/target/debug/agent-yes"
    host.parent.mkdir(parents=True)
    shutil.copy2(runner, host)
    js = package / "dist/agent-yes.js"
    (tools / "ay").symlink_to(js)
    env = {
        "HOME": str(base),
        "AGENT_YES_HOME": str(home),
        "NO_COLOR": "1",
        "AGENT_YES_JS_CLI": str(js),
        "PATH": str(tools) + ":/bin:/usr/bin",
        "TERM": "xterm-256color",
        "SHELL": "/bin/sh",
        "TMPDIR": str(base),
    }
    fleet = base / "fleet.yaml"
    fleet.write_text("""version: 1
fleet: alpha
agents:
  build: {cli: codex, cwd: ./one}
  review: {cli: codex, cwd: ./two, mode: on-demand}
""")
    state = home / "fleets/alpha.json"

    def call(*args):
        result = sp.run(
            [host, *args],
            cwd=base,
            env=env,
            stdin=sp.DEVNULL,
            capture_output=True,
            check=False,
            timeout=40,
            text=True,
        )
        if (
            result.returncode == 1
            and args[:2] == ("lane", "wake")
            and result.stdout.startswith("{")
            and json.loads(result.stdout)["roles"][0]["status"] == "unconfirmed"
        ):
            # A minimal fake terminal cannot always prove prompt submission.
            # Verify the actual bytes and deduplication separately below.
            return result.stdout
        if result.returncode != 0:
            raise RuntimeError(
                f"{args[:2]} returned {result.returncode}: {result.stderr[-600:]} {result.stdout[-380:]}"
            )
        return result.stdout

    def lane(*args):
        return json.loads(call("lane", *args, "--json"))["roles"][0]

    def instances(cwd):
        log = cwd / "instances"
        return (
            [json.loads(line) for line in log.read_text().splitlines()]
            if log.exists()
            else []
        )

    def active(cwd, name, count):
        if not state.exists() or len(instances(cwd)) < count:
            return False
        row = json.loads(state.read_text())[name]
        return (
            row.get("pid") == instances(cwd)[-1][1]
            and row.get("lane", {}).get("wrapper") == row["pid"]
        )

    def gone(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        return False

    def write(cwd, value):
        fd = os.open(cwd / "control", os.O_NONBLOCK | os.O_WRONLY)
        try:
            os.write(fd, value)
        finally:
            os.close(fd)

    def watch():
        return sp.Popen(
            [host, "lane", "run", "--role", "build,review", "-f", fleet],
            cwd=base,
            env=env,
            stdin=sp.DEVNULL,
            start_new_session=True,
        )

    manager = None
    try:
        call("mod", "add", "lane", ROOT / "modules/lane/target/release/liblane.dylib")
        assert (home / "modules/lane.json").exists()
        assert lane("wake", "build", "--dry-run")["status"] == "would-start"
        assert not state.exists()
        print("isolated plan passed", flush=True)
        assert (
            lane("wake", "build", "first", "--id", "request-a")["status"] == "started"
        )
        until(lambda: instances(work), "first fixture")
        assert lane("wake", "build", "first", "--id", "request-a")["duplicate"]
        first_id = json.loads(state.read_text())["build"]["agentId"]
        manager = watch()
        until(lambda: active(work, "build", 1), "adoption")
        assert not instances(review)
        old = instances(work)[0][1]
        manager.terminate()
        manager.wait(timeout=10)
        until(lambda: gone(-manager.pid), "manager group exit")
        # Restart the watcher with an empty synthetic registry, while the
        # previously observed wrapper and its CLI are still alive.
        index = home / "pids.jsonl"
        owned = index.read_bytes()
        assert owned and not gone(old)
        try:
            index.write_bytes(b"")
            manager = watch()
            assert lane("status", "--role", "build")["status"] == "conflict"
            for args in [["wake", "build", "one more"], ["stop", "build"]]:
                fail = sp.run(
                    [host, "lane", *args, "--json"],
                    cwd=base,
                    env=env,
                    stdin=sp.DEVNULL,
                    capture_output=True,
                    timeout=36,
                    check=False,
                )
                assert (
                    fail.returncode == 1
                    and json.loads(fail.stdout)["roles"][0]["status"] == "conflict"
                )
            assert (
                len(instances(work)) == 1 and not gone(old) and manager.poll() is None
            )
            manager.terminate()
            manager.wait(timeout=10)
            until(lambda: gone(-manager.pid), "unregistered manager group exit")
        finally:
            index.write_bytes(owned)
        manager = watch()
        assert lane("wake", "build")["pid"] == old
        assert len(instances(work)) == 1
        print(
            "missing registration blocked mutation, restored owner reused", flush=True
        )
        call("tail", str(instances(work)[0][1]), "--plain", "-n", "4")
        delivered = lane("wake", "build", "second", "--id", "request-b")
        assert delivered["status"] in ("sent", "unconfirmed"), delivered
        until(lambda: (work / "received").exists(), "guarded message", 12)
        assert lane("wake", "build", "second", "--id", "request-b")["duplicate"]
        assert (work / "received").read_text().splitlines() == ["received"]
        print("guarded delivery and receipt passed", delivered["status"], flush=True)
        assert lane("wake", "review")["status"] == "started"
        until(lambda: active(review, "review", 1), "on-demand registration")
        print("wake and atomic state replacement passed", flush=True)
        write(review, b"crash\n")
        write(work, b"crash\n")
        until(lambda: active(work, "build", 2), "resident recovery", 50)
        assert len(instances(review)) == 1
        assert json.loads(state.read_text())["build"]["agentId"] == first_id
        assert lane("status", "--role", "review")["status"] == "sleeping"
        print("resident recovered with stable ID, on-demand stayed down", flush=True)
        assert lane("stop", "build")["status"] == "stop-requested"
        until(
            lambda: json.loads(state.read_text())["build"]["lane"].get("held"),
            "durable stop",
        )
        until(lambda: gone(instances(work)[-1][1]), "wrapper shutdown", 20)
        time.sleep(2)
        assert len(instances(work)) == 2
        assert lane("status", "--role", "build")["status"] == "held"
        assert manager.poll() is None
        manager.terminate()
        manager.wait(timeout=10)
        assert lane("release", "build")["status"] == "released"
        call("mod", "rm", "lane")
        print("stop, detach, release and module removal passed", flush=True)
    finally:
        if manager and manager.poll() is None:
            until(
                lambda: not state.with_suffix(".json.lock").exists(),
                "fleet lock release",
            )
            manager.terminate()
            manager.wait(timeout=10)
        for cwd in [work, review]:
            try:
                write(cwd, b"finish\n")
            except OSError:
                pass
        for cwd in [work, review]:
            for _, pid in instances(cwd):
                until(lambda pid=pid: gone(pid), "test wrapper cleanup", 20)
        if manager:
            until(lambda: gone(-manager.pid), "last reconciliation", 20)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="lane-check-") as directory:
        run(Path(directory).resolve(), Path(sys.argv[1]).resolve(strict=True))
