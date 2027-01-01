"""Run with Python and pywinpty on Windows. All test credentials are disposable."""

import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

from winpty import PtyProcess

ay = str(pathlib.Path(sys.argv[1]).resolve())
hot = "--restart" not in sys.argv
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
with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
    root = pathlib.Path(tmp).resolve()
    registry = root / ".config/agent-yes/codex-profiles.json"
    registry.parent.mkdir(parents=True)
    profiles = []
    for name in ["alpha", "beta"]:
        (root / name).mkdir()
        (root / name / "config.toml").write_text(f"""cli_auth_credentials_store="file"
model_provider="fixture"
model="local"
check_for_update_on_startup=false
[model_providers.fixture]
name="Fixture"
requires_openai_auth=true
base_url="http://127.0.0.1:{mock.server_port}/{name}/v1"
wire_api="responses"
[projects.'{root}']
trust_level="trusted"
""")
        profiles.append({"alias": name, "home": str(root / name), "kind": "apiKey"})
    registry.write_text(json.dumps({"profiles": profiles}))
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.upper().startswith(("CODEX_", "OPENAI_", "AY_", "AGENT_YES_"))
    }
    env.update(
        HOME=str(root),
        USERPROFILE=str(root),
        AGENT_YES_HOME=str(root / "ay"),
        AGENT_YES_NO_UPDATE="1",
        TERM="xterm-256color",
    )
    for item in profiles:
        subenv = dict(env, CODEX_HOME=item["home"])
        subprocess.run(
            [real, "login", "--with-api-key"],
            input=b"local-fixture-only\n",
            env=subenv,
            cwd=root,
            timeout=15,
            check=True,
            capture_output=True,
        )

    def command(*args):
        return subprocess.run(
            [ay, *args],
            cwd=root,
            env=env,
            timeout=55,
            check=False,
            capture_output=True,
            text=True,
        )

    if hot:
        assert command("mod", "add", "profile-hot").returncode == 0
    proc = PtyProcess.spawn(
        [ay, "--profile=alpha", "codex"], cwd=str(root), env=env, dimensions=(40, 140)
    )
    output = []

    def reader():
        while proc.isalive():
            try:
                chunk = proc.read(16384)
                if "\x1b[6n" in chunk:
                    proc.write("\x1b[1;1R")
                output.append(chunk)
            except (OSError, EOFError):
                break

    threading.Thread(target=reader, daemon=True).start()

    def wait(predicate, secs=18):
        end = time.monotonic() + secs
        while time.monotonic() < end and proc.isalive():
            if predicate():
                return
            time.sleep(0.2)
        raise AssertionError("fixture not ready")

    def turn(name):
        calls.clear()
        proc.write("hello")
        time.sleep(1.5)
        proc.write("\r")
        time.sleep(3)
        if not calls:
            proc.write("\r")
        wait(lambda: any(path.startswith("/" + name + "/") for path in calls))
        print("turn", name, flush=True)
        time.sleep(3)

    try:
        wait(lambda: "shortcuts" in "".join(output))
        time.sleep(3)
        turn("alpha")
        # A user launcher may be the parent of the registered ay process.
        pipes = list((root / ".agent-yes" / "switch").glob("*.pipe"))
        assert len(pipes) == 1, "Expected one private switch endpoint"
        wrapper = int(pipes[0].stem)
        for name in ["beta", "alpha"]:
            result = command(
                "profile", "codex", "switch", str(wrapper), "--profile=" + name
            )
            print(
                result.returncode,
                result.stdout.strip(),
                result.stderr[:190],
                flush=True,
            )
            assert (
                result.returncode == 0
                and ("without restarting" if hot else "resumed") in result.stdout
            )
            time.sleep(3)
            turn(name)
        assert len(list((root / ".codex" / "sessions").rglob("*.jsonl"))) == 1
        print("PASS Windows", "hot" if hot else "resume")
    except Exception:
        text = re.sub(r"\x1b\[[0-9;?:<>]*[a-zA-Z~]", "", "".join(output)).replace(
            "─", ""
        )
        print(
            re.sub(r"[a-zA-Z0-9_-]{28,}", "[redacted]", text[-700:])
            .encode("ascii", "ignore")
            .decode()
        )
        raise
    finally:
        if proc.isalive():
            proc.write("\x03")
            time.sleep(0.3)
            proc.write("\x03")
            time.sleep(1)
            if proc.isalive():
                proc.close(force=True)
