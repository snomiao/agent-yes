"""A real module host and fake Codex CLI in a disposable home."""

import json
import os
import pathlib as pl
import subprocess as sp
import sys
import tempfile

os.umask(0o077)
root = pl.Path(__file__).resolve().parents[2]
pilot = pl.Path(os.environ.get("AY_BIN", root / "rs/target/debug/agent-yes")).absolute()
entry = [str(pilot)]
with tempfile.TemporaryDirectory(prefix="account-e2e-") as d:
    td = pl.Path(d)
    home = td / "home"
    wd = td / "work"
    bindir = td / "bin"
    [p.mkdir() for p in [home, wd, bindir]]
    env = dict(
        AGENT_YES_JS_CLI=str(root / "dist/agent-yes.js"),
        HOME=str(home),
        TMPDIR=d,
        PATH=str(bindir) + ":" + os.environ["PATH"],
        LANG="en_US.UTF-8",
        AGENT_YES_HOME=str(home / ".agent-yes"),
        AGENT_YES_NO_UPDATE="1",
        AGENT_YES_ATTACH="1",
        AGENT_YES_STDIN="off",
        TERM="xterm-256color",
        CODEX_HOME=str(td / "dev"),
        EVENTS=str(td / "capture"),
    )
    f = bindir / "codex"
    f.write_text("""#!/usr/bin/python3
import os,sys,json
from pathlib import Path
a=sys.argv[1:]
home=Path(os.environ['CODEX_HOME'])
if a[:1]==['app-server']:
 for line in sys.stdin:
  x=json.loads(line)
  if not x.get('id'):continue
  name=os.environ.get('CHANGE',home.name)
  result={'account':{'type':'chatgpt','email':name+'@example.test'},'userId':name} if x['method']=='account/read' else {'rateLimits':{'primary':{'usedPercent':38,'resetsAt':1800000000}}} if x['method']=='account/rateLimits/read' else {}
  if (home/'key-method').exists() and x['method']=='account/read': result={'account':{'type':'apiKey'}}
  print(json.dumps({'id':x['id'],'result':result}),flush=True)
 sys.exit(0)
if a==['login','--with-api-key']:
 assert sys.stdin.read()=='fixture-input'
 (home/'key-method').touch();sys.exit(0)
if a==['login']:
 (home/'mock-session').write_text('fake');sys.exit(0)
with open(os.environ['EVENTS'],'a')as f:f.write(json.dumps([home.name,a])+'\\n')
if '--json' in a:
 print(json.dumps({'type':'thread.started','thread_id':'synthetic-session'}))
 print(json.dumps({'type':'item.completed','item':{'id':'m','type':'agent_message','text':'done'}}))
 print(json.dumps({'type':'turn.completed','usage':{'input_tokens':1,'output_tokens':1}}))
else:
 print('Hello from sample',flush=True)
 import time
 time.sleep(.3)
""")
    f.chmod(0o700)

    def call(*args, expect=0, must=None, fixture=None):
        p = sp.run(
            [*entry, *args],
            cwd=wd,
            env=env,
            capture_output=True,
            timeout=49,
            input=fixture or b"",
        )
        body = (p.stdout + p.stderr).decode(errors="replace")
        if (expect == 0) != (p.returncode == 0) or (must and must not in body):
            print("error", list(args)[:4], p.returncode, body[-430:])
            raise SystemExit(1)
        return p.stdout

    def auth(*args, **kwargs):
        return call("auth", "profiles", "codex", *args, **kwargs)

    for name in ["dev", "dev2", "artist"]:
        (td / name).mkdir()
    auth("add", "alpha", "--current")
    reg = home / ".config/agent-yes/codex-profiles.json"
    assert reg.exists()
    auth("add", "beta", "--home", str(td / "dev2"))
    auth("add", "studio", "--home", str(td / "artist"))
    auth("add", "scratch")
    auth("remove", "scratch")
    assert len(list(home.glob(".codex-profiles/*/mock-session"))) == 1
    assert reg.stat().st_mode & 0o777 == 0o600
    assert b"@" not in auth("list", "--json")
    assert b"dev2@example.test" in auth("show", "EV2", "--show-email")
    assert len(json.loads(auth("usage", "--json"))) == 3
    auth("switch", "dev", expect=1, must="Ambiguous")
    auth("switch", "dev@")
    auth("update", "alpha", "primary")
    assert json.loads(auth("list", "--json"))[0]["selected"]
    auth("switch", "missing", expect=1, must="No matching")

    for name in ("rech", "claude", "weblm"):
        file = bindir / name
        file.write_text('#!/bin/sh\ntouch "$HOME/unexpected-web"\nexit 42\n')
        file.chmod(0o700)
    ext = "dylib" if sys.platform == "darwin" else "so"
    lib = root / ("modules/codex-cloud/target/debug/libcodex_cloud." + ext)
    def cloud_listing():
        return b"\n".join(line for line in call("mod", "ls").splitlines()
                            if not line.startswith(b"profile"))

    assert cloud_listing().strip() == b"codex-cloud  bundled"
    call("mod", "rm", "codex-cloud")
    assert not cloud_listing().strip()
    for args in [
        ("codex-cloud", "ls"),
        ("mod", "run", "codex-cloud"),
        ("--profile=beta", "codex-cloud"),
        ("--cli=codex-cloud",),
        ("--no-rust", "codex-cloud"),
    ]:
        call(*args, expect=1, must="ay mod add codex-cloud")
    assert not (td / "capture").exists()
    call("mod", "add", "codex-cloud")
    mods = cloud_listing().decode().strip().splitlines()
    assert len(mods) == 1 and mods[0].startswith("codex-cloud ")
    assert b"native Codex Cloud terminal" in call("codex-cloud", "--help")
    assert b"native Codex Cloud terminal" in call("mod", "run", "codex-cloud", "--help")
    assert b"primary" in call("codex-cloud", "profiles", "list")
    assert json.loads(call("codex-cloud", "ls", "--json")) == []
    call(
        "codex-cloud",
        "send",
        "abcdef012345",
        "message",
        expect=1,
        must="expected one active",
    )
    call("--profile=dev", "codex-cloud", "--", "test", expect=1, must="Ambiguous")
    assert not (td / "capture").exists()
    print(
        "PASS only codex-cloud registered, module help, list, profiles, missing destination and ambiguity",
        flush=True,
    )

    def launch(alias, *args):
        call(*args)
        lines = (td / "capture").read_text().splitlines()
        (td / "capture").unlink()
        assert len(lines) == 1
        who, args = json.loads(lines[0])
        assert who == alias and args.count("--cloud") == 1, (alias, who, args)
        return args

    assert launch("dev", "codex-cloud", "--", "test")[-1] == "test"
    assert launch("dev", "codex-cloud", "--", "codex")[-1] == "codex"
    assert (
        launch("dev", "codex-cloud", "--", "--output-format", "stream-json")[-1]
        == "--output-format stream-json"
    )
    assert launch("dev", "codex-cloud", "--", "--version")[-1] == "--version"
    assert launch("dev", "mod", "run", "codex-cloud", "--", "ls")[-1] == "ls"
    assert launch("dev2", "--profile=beta", "codex-cloud", "--", "test")[-1] == "test"
    assert "--profile=review" in launch(
        "dev", "codex-cloud", "--profile=review", "--", "test"
    )
    assert "resume" in launch("dev", "codex-cloud", "resume", "thread-example")
    assert "exec" in launch("dev", "codex-cloud", "exec", "--json", "--", "test")
    assert not (home / "unexpected-web").exists()
    print(
        "PASS one Codex launch per call, default and explicit profiles, resume, exec, zero browser calls",
        flush=True,
    )
    call("mod", "add", "codex-cloud", str(lib))
    assert b"bundled" not in cloud_listing()
    assert b"native Codex Cloud terminal" in call("codex-cloud", "--help")
    call("mod", "update", "codex-cloud", str(lib))
    call("mod", "rollback", "codex-cloud")
    call("mod", "rm", "codex-cloud")
    assert not cloud_listing().strip()
    call("codex-cloud", "--", "test", expect=1, must="ay mod add codex-cloud")
    call("mod", "add", "codex-cloud")
    assert launch("dev", "codex-cloud", "--", "test")[-1] == "test"
    print(
        "PASS update, rollback, removal disable and restore without a download",
        flush=True,
    )
