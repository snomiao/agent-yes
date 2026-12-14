#!/usr/bin/env python3
"""Synthetic PTY regression: python3 tests/submitted-restart.e2e.py <built-ay>.

Starts only fake Codex processes in temporary homes; never touches live sessions.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

SESSION = "00000000-0000-4000-8000-000000000001"
FAKE = r'''
import json, pathlib, sys, tty, time
root = pathlib.Path.cwd()
with (root / "calls.jsonl").open("a") as out:
    out.write(json.dumps(sys.argv[1:]) + "\n")
if "resume" in sys.argv:
    time.sleep(0.25)
    (root / "resumed").touch()
    print("RESUMED_CONVERSATION", flush=True)
    sys.exit(0)
tty.setraw(0)
print("Another thread: codex resume 00000000-0000-4000-8000-000000000002", flush=True)
print("  codex resume 00000000-0000-4000-8000-000000000002", flush=True)
print("READY", flush=True)
(root / "ready").touch()
line = ""
while True:
    ch = sys.stdin.read(1)
    if ch == "\x15":
        line = ""
    elif ch in "\r\n":
        if line == "/restart":
            print("UNHANDLED_RESTART", flush=True)
            sys.exit(0)
        if line == "/exit":
            if not (root / "unavailable").exists():
                sys.stdout.write("\x1b[2Kprior content^[[?1;2cDisconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex res")
                sys.stdout.flush()
                time.sleep(0.08)
                print("ume 00000000-0000-4000-8000-000000000001\r", flush=True)
            else:
                print("\x1b[2Kprior content^[[?1;2cDisconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume \r\nAnother thread: codex resume 00000000-0000-4000-8000-000000000002", flush=True)
            sys.exit(0)
        line = ""
    else:
        line += ch
'''


def check(binary, unavailable, paste=False):
    with tempfile.TemporaryDirectory(prefix="ay-restart-test-") as temp:
        root = Path(temp)
        fake = root / "fake-codex"
        fake.write_text("#!" + sys.executable + "\n" + FAKE)
        fake.chmod(0o755)
        if unavailable:
            (root / "unavailable").touch()
        (root / ".agent-yes.config.json").write_text(json.dumps({"clis": {"codex": {
            "binary": str(fake), "defaultArgs": [], "ready": ["READY"], "install": {},
        }}}))
        env = {"PATH": os.environ["PATH"], "HOME": temp, "TERM": "xterm-256color",
               "AGENT_YES_HOME": str(root / "state")}
        proc = subprocess.Popen([binary, "--auto=no", "codex", "FIRST_TASK"], cwd=temp,
                                env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 20
            while not (root / "ready").exists() and proc.poll() is None:
                if time.monotonic() > deadline:
                    raise AssertionError("fake Codex did not become ready")
                time.sleep(0.02)
            assert proc.stdin
            if paste:
                proc.stdin.write(b"\x1b[200~/restart\x1b[201~\r\n")
                proc.stdin.flush()
            else:
                proc.stdin.write(b"/rest")
                proc.stdin.flush()
                time.sleep(0.05)
                proc.stdin.write(b"art\r")
                proc.stdin.flush()
            proc.wait(timeout=20)
            assert proc.stdout
            output = proc.stdout.read().decode(errors="replace")
            calls = [json.loads(line) for line in (root / "calls.jsonl").read_text().splitlines()]
            assert calls[0] == ["FIRST_TASK"], calls
            if unavailable:
                assert len(calls) == 1, calls
                assert "conversation resume unavailable" in output, output
                assert "original prompt was not replayed" in output, output
            else:
                assert calls == [["FIRST_TASK"], ["resume", SESSION]], (calls, output)
                assert (root / "resumed").exists(), output
            print("PASS: " + ("unavailable message; no replay" if unavailable else "exact conversation resumed; no replay"))
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).resolve())
    for paste in (False, True):
        check(binary, False, paste)
        check(binary, True, paste)
