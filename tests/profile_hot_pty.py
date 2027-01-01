"""Optional Unix integration test with real Codex, fake login checks and loopback inference."""

import fcntl
import http.server
import json
import os
import pathlib
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time

from profile_switch_pty import AY, FAKE, wait_wrapper_pid

real = shutil.which("codex")

calls = []


class Mock(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        calls.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for evt in [
            {
                "type": "response.created",
                "response": {"id": "resp_test", "status": "in_progress"},
            },
            {
                "type": "response.output_item.done",
                "item": {
                    "type": "message",
                    "id": "msg_1",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "fixture OK"}],
                },
            },
            {
                "type": "response.completed",
                "response": {"id": "resp_test", "status": "completed"},
            },
        ]:
            self.wfile.write(
                (
                    "event: " + evt["type"] + "\ndata: " + json.dumps(evt) + "\n\n"
                ).encode()
            )

    def log_message(self, *a):
        pass


mock = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mock)
threading.Thread(target=mock.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
    root = pathlib.Path(tmp).resolve()
    exe = root / "codex"
    exe.write_text(
        "#!"
        + sys.executable
        + "\n"
        + """import os,sys
if os.getcwd()!=os.environ["CODEX_HOME"]:
    if 'app-server' not in sys.argv: open('tui-pid','a').write(str(os.getpid())+' ')
    os.execv("""
        + repr(real)
        + """,["codex"]+sys.argv[1:])
"""
        + FAKE
    )
    exe.chmod(0o700)
    registry = root / ".config/agent-yes/codex-profiles.json"
    registry.parent.mkdir(parents=True)
    profiles = []
    for name in ["alpha", "beta"]:
        (root / name).mkdir()
        (root / name / "config.toml").write_text(f'''model_provider="fixture"
model="local"
check_for_update_on_startup=false
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:{mock.server_port}/{name}/v1"
wire_api="responses"
[projects."{root}"]
trust_level="trusted"
''')
        profiles.append({"alias": name, "home": str(root / name), "kind": "apiKey"})
    registry.write_text(json.dumps({"profiles": profiles}))
    env = {
        "HOME": str(root),
        "PATH": str(root) + ":" + os.environ["PATH"],
        "TERM": "xterm-256color",
        "AGENT_YES_HOME": str(root / "ay"),
        "AGENT_YES_NO_UPDATE": "1",
    }
    hot = "--restart" not in sys.argv
    if hot:
        subprocess.run([AY, "mod", "add", "profile-hot"], cwd=root, env=env, check=True)
    pid, fd = pty.fork()
    if not pid:
        os.chdir(root)
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
        os.execve(AY, [AY, "--profile=alpha", "codex"], env)

    def drain(t):
        deadline = time.time() + t
        while time.time() < deadline:
            if select.select([fd], [], [], 0.1)[0]:
                block = os.read(fd, 65536)
                if not block:
                    break
                if b"\x1b[6n" in block:
                    os.write(fd, b"\x1b[1;1R")

    def turn(target):
        calls.clear()
        os.write(fd, b"hello")
        time.sleep(0.6)
        os.write(fd, b"\r")
        drain(4)
        if not calls:
            drain(6)
        assert any(path.startswith("/" + target + "/") for path in calls), calls

    def switch(q):
        proc = subprocess.Popen(
            [AY, "profile", "codex", "switch", str(wrapper), "--profile=" + q],
            cwd=root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        deadline = time.time() + 45
        while proc.poll() is None and time.time() < deadline:
            drain(0.1)
        out, err = proc.communicate(timeout=1)
        return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)

    try:
        drain(7)
        wrapper = wait_wrapper_pid(env)
        if hot:
            assert switch("beta").returncode != 0
        turn("alpha")
        for q in ["beta", "alpha"]:
            result = switch(q)
            assert (
                result.returncode == 0
                and ("without restarting" if hot else "resumed") in result.stdout
            ), result
            drain(1)
            turn(q)
        assert len((root / "tui-pid").read_text().split()) == (1 if hot else 3)
        assert len(list((root / ".codex" / "sessions").rglob("*.jsonl"))) == 1
        subprocess.run([AY, "mod", "rm", "profile-hot"], cwd=root, env=env, check=True)
        print("PASS three turns on alpha, beta, alpha with one rollout")
    finally:
        os.close(fd)
        for _ in range(40):
            if os.waitpid(pid, os.WNOHANG)[0]:
                break
            time.sleep(0.05)
        else:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
