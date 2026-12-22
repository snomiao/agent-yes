"""Run a built ay against a synthetic Codex in a disposable POSIX terminal.

python3 tests/codex_restart_pty.py "$PWD/rs/target/debug/agent-yes"
python3 tests/codex_restart_pty.py "$(command -v bun)" "$PWD/dist/cli.js" --no-rust
"""

import json
import os
import pathlib
import pty
import select
import signal
import sys
import tempfile
import time

THREAD = "01912345-6789-7abc-8def-0123456789ab"
FAKE = r'''
import json, os, pathlib, sys, tty, time

tty.setraw(0)
case = os.environ["CASE"]
records = pathlib.Path(os.environ["AGENT_YES_HOME"]) / "restart" / "codex"

def emit(text):
    print(text, flush=True)

def read():
    line = b""
    while not line.endswith(b"\r"):
        line += os.read(0, 1)
    return line

assert os.environ["CODEX_HOME"] == os.getcwd() + ("/original" if "resume" in sys.argv else "/account")
if "resume" in sys.argv:
    assert case in ("ok", "fail")
    assert sys.argv[-2:] == ["resume", os.environ["EXPECTED"]]
    assert "PRIVATE_TASK" not in " ".join(sys.argv)
    assert "--search" in sys.argv
    if case == "fail":
        emit("session unavailable")
        sys.exit(2)
    emit("RESUMED ? for shortcuts")
    assert read() == b"done\r"
    emit("INPUT_OK")
    assert read() == b"exit\r"
else:
    assert "PRIVATE_TASK" in " ".join(sys.argv)
    emit("01912345-1234-7abc-8def-0123456789ab")
    emit("ORIGINAL ? for shortcuts")
    assert read() == b"\x1b[200~/restart\x1b[201~\r"
    if case == "before":
        os.unlink("account")
        os.symlink("other", "account")
    emit("PASTE_OK")
    cmd = read()
    if cmd == b"/restart\r":
        emit("FORWARDED_TO_CODEX")
        sys.exit(0)
    if case in ("blocked", "before"):
        assert cmd == b"done\r"
        emit("STILL_RUNNING")
        assert read() == b"exit\r"
        sys.exit(0)
    assert cmd == b"/quit\r"
    # The request must already be durable when the child gets /quit.
    record, = records.glob("*.jsonl")
    assert json.loads(record.read_text())["state"] == "requested"
    if case == "switch":
        os.unlink("account")
        os.symlink("other", "account")
    emit("SYNTHETIC_PRIVATE_OUTPUT")
    if case != "missing":
        prefix = "To continue this session, run "
        if case == "ok":
            prefix = "prior content\x1b[2K^[[?1;2cDisconnected. No turn is running.\r\nTo reconnect, run:\r\n  "
        print("\x1b[32m" + prefix + "codex res", end="", flush=True)
        time.sleep(0.02)
        emit("ume " + os.environ["EXPECTED"] + "\x1b[0m")
'''


def verify_record(directory, case):
    files = list((directory / "ay/restart/codex").glob("*.jsonl"))
    if case in ("blocked", "before"):
        assert not files
        return
    record, = files
    assert record.stat().st_mode & 0o077 == 0
    data = record.read_text()
    for private in ("PRIVATE_TASK", "SYNTHETIC_PRIVATE_OUTPUT", "TEST_SECRET", str(directory)):
        assert private not in data
    rows = [json.loads(line) for line in data.splitlines()]
    assert all(set(row) == {"pid", "at", "state", "thread"} for row in rows)
    states = ["requested"]
    if case in ("ok", "fail"):
        states.append("resuming")
    states.append("ready" if case == "ok" else "failed")
    assert [row["state"] for row in rows] == states, rows
    assert rows[0]["thread"] is None
    assert rows[-1]["thread"] == (None if case == "missing" else THREAD)


def run(case):
    with tempfile.TemporaryDirectory() as root:
        d = pathlib.Path(root).resolve()
        (d / "original").mkdir()
        (d / "other").mkdir()
        (d / "account").symlink_to("original")
        if case == "blocked":
            (d / "ay").mkdir()
            (d / "ay/restart").touch()
        exe = d / "codex"
        exe.write_text("#!" + sys.executable + "\n" + FAKE)
        exe.chmod(0o700)
        args = sys.argv[1:] + ["--cli", "codex", "-p", "PRIVATE_TASK"]
        env = dict(
            PATH=f"{d}:/usr/bin:/bin:/usr/local/bin",
            HOME=str(d),
            TERM="xterm-256color",
            CODEX_HOME=str(d / "account"),
            AGENT_YES_HOME=str(d / "ay"),
            AGENT_YES_NO_RUST="1",
            AGENT_YES_NO_UPDATE="1",
            EXPECTED=THREAD,
            CASE=case,
            CODEX_THREAD_ID="01912345-9876-7abc-8def-0123456789ab",
            EXAMPLE_PRIVATE_VALUE="TEST_SECRET",
        )
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(d)
            os.execve(args[0], args, env)
        buf = b""

        def wait(marker):
            nonlocal buf
            deadline = time.monotonic() + 14
            while marker not in buf:
                if time.monotonic() > deadline:
                    raise AssertionError(marker)
                if not select.select([fd], [], [], 0.2)[0]:
                    continue
                chunk = os.read(fd, 4096)
                if not chunk:
                    raise AssertionError(marker)
                if b"\x1b[6n" in chunk:
                    os.write(fd, b"\x1b[1;1R")
                buf += chunk
                if b"FORWARDED_TO_CODEX" in buf:
                    raise AssertionError("literal /restart reached child")

        try:
            wait(b"ORIGINAL")
            time.sleep(0.25)
            for part in (b"\x1b[20", b"0~/restart", b"\x1b[201~\r"):
                os.write(fd, part)
                time.sleep(0.03)
            wait(b"PASTE_OK")
            for part in (b"/res", b"tart", b"\r"):
                os.write(fd, part)
                time.sleep(0.04)
            success = case in ("ok", "blocked", "before")
            if success:
                wait(b"RESUMED" if case == "ok" else b"/restart cancelled")
                time.sleep(0.25)
                os.write(fd, b"done\r")
                wait(b"INPUT_OK" if case == "ok" else b"STILL_RUNNING")
                os.write(fd, b"exit\r")
            else:
                wait(b"original account")
                if case != "missing":
                    wait(b"codex resume " + THREAD.encode())
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                child, status = os.waitpid(pid, os.WNOHANG)
                if child:
                    pid = None
                    assert (os.waitstatus_to_exitcode(status) == 0) == success, status
                    break
                time.sleep(0.05)
            assert pid is None
            verify_record(d, case)
            print("PASS", case)
        finally:
            if pid:
                os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
            os.close(fd)


if __name__ == "__main__":
    for scenario in ("ok", "fail", "missing", "switch", "blocked", "before"):
        run(scenario)
