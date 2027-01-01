"""Run with python3 tests/profile_switch_pty.py /absolute/path/to/agent-yes."""

import json
import os
import pathlib
import pty
import select
import signal
import subprocess
import sys
import tempfile
import time

AY = str(pathlib.Path(sys.argv[1]).resolve())
THREAD = "01912345-6789-7abc-8def-0123456789ab"
FAKE = r"""
import json, os, sys, tty
home=os.path.basename(os.environ['CODEX_HOME'])
if 'app-server' in sys.argv:
    for line in sys.stdin:
        req=json.loads(line)
        if 'id' not in req: continue
        result={'account':{'type':'apiKey'}}
        if req['method']=='thread/resume':
            assert req['params']['threadId']==os.environ['EXPECTED']
            result={'thread':{'id':os.environ['EXPECTED'],'status':{'type':'idle'}}}
        print(json.dumps({'id':req['id'],'result':result}),flush=True)
    sys.exit()
tty.setraw(0)
def prompt():
    print('\r\n› \r\n? for shortcuts\r\n',flush=True)
def read():
    line=b''
    while not line.endswith(b'\r'): line+=os.read(0,1)
    return line
if 'resume' in sys.argv:
    assert sys.argv[-2:]==['resume',os.environ['EXPECTED']]
    assert home=='beta'
    prompt()
    assert read()==b'exit\r'
else:
    assert home=='alpha'
    prompt()
    assert read()==b'/quit\r'
    print('To continue this session, run codex resume '+os.environ['EXPECTED'],flush=True)
"""


def wait_wrapper_pid(env):
    # A packaged ay can hand off to Node, which spawns the Rust wrapper.
    # Read the PID that ay ls would display from the isolated test registry.
    registry = pathlib.Path(env["AGENT_YES_HOME"]) / "pids.jsonl"
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            for line in reversed(registry.read_text().splitlines()):
                record = json.loads(line)
                if record["cli"] == "codex" and record["status"] != "exited":
                    return record["pid"]
        except (FileNotFoundError, json.JSONDecodeError):
            pass  # Registration or a concurrent rewrite is still in progress.
        time.sleep(0.05)
    raise AssertionError("No active Codex wrapper in the test registry")


def run():
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp).resolve()
        exe = root / "codex"
        exe.write_text("#!" + sys.executable + "\n" + FAKE)
        exe.chmod(0o700)
        registry = root / ".config/agent-yes/codex-profiles.json"
        registry.parent.mkdir(parents=True)
        profiles = []
        for name in ["alpha", "beta", "beta2"]:
            (root / name).mkdir()
            profiles.append(
                {
                    "alias": name,
                    "home": str(root / name),
                    "kind": "apiKey",
                    "email": name + "@example.test",
                }
            )
        registry.write_text(json.dumps({"profiles": profiles}))
        env = {
            "HOME": str(root),
            "PATH": str(root) + ":" + os.environ["PATH"],
            "TERM": "xterm-256color",
            "AGENT_YES_HOME": str(root / "ay"),
            "AGENT_YES_NO_UPDATE": "1",
            "EXPECTED": THREAD,
        }
        pid, fd = pty.fork()
        if not pid:
            os.chdir(root)
            os.execve(AY, [AY, "--profile=alpha", "codex"], env)

        def switch(word, q):
            return subprocess.run(
                [AY, word, "codex", "switch", str(wrapper), "--profile=" + q],
                cwd=root,
                env=env,
                timeout=25,
                check=False,
                capture_output=True,
                text=True,
            )

        try:
            deadline = time.monotonic() + 15
            buf = b""
            while b"for shortcuts" not in buf:
                assert time.monotonic() < deadline, buf[-400:]
                if select.select([fd], [], [], 0.2)[0]:
                    block = os.read(fd, 4096)
                    assert block, buf[-400:]
                    buf += block
            time.sleep(0.5)
            wrapper = wait_wrapper_pid(env)
            res = switch("profiles", "beta")
            assert res.returncode and "Ambiguous" in res.stderr, res
            res = switch("profile", "beta@")
            assert res.returncode == 0 and "resumed" in res.stdout, res
            os.write(fd, b"exit\r")
            print("PASS ambiguity, exact thread resume, same wrapper")
        finally:
            os.close(fd)
            for _ in range(40):
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
                time.sleep(0.05)
            else:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)


if __name__ == "__main__":
    run()
