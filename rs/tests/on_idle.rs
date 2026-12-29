//! `ay on-idle` end to end on the runner's side (rs/src/idle_hooks.rs): the
//! built binary, a fake `codex` TUI in its PTY (never a real model) and the
//! per-session socket the JS command talks to. Synthetic data only.
#![cfg(unix)]

use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Draws codex's prompt row and footer, echoes what is typed into the row, and
/// "works" for a second after each Enter. Logs every submission.
const FAKE_CODEX: &str = r#"#!/usr/bin/env node
const fs = require("fs");
const say = (line) => fs.appendFileSync(process.env.PROBE_LOG, line + "\n");
if (process.stdin.setRawMode) process.stdin.setRawMode(true);
let box = "";
let busy = false;
const draw = () =>
  process.stdout.write(
    "\x1b[2J\x1b[H" + (busy ? "• Working (0s • esc to interrupt)" : "• done") +
      "\r\n\r\n› " + (box || "\x1b[2mAsk Codex to do anything\x1b[22m") +
      "\r\n\r\n  gpt-test high · /repo/alpha\r\n");
process.stdout.write("\x1b[?2004h");
draw();
process.stdin.on("data", (d) => {
  const text = d.toString();
  if (text === "\r") {
    say("SUBMIT " + JSON.stringify(box));
    box = "";
    busy = true;
    setTimeout(() => { busy = false; draw(); }, 1000);
  } else {
    say("TYPED " + JSON.stringify(text));
    box += text.replace(/\x1b\[20[01]~/g, "");
  }
  draw();
});
// The prompt `self-register`: a turn that runs `ay on-idle` like an agent would.
if (process.argv[2] === "self-register") {
  busy = true;
  draw();
  const args = [process.env.AY_CLI, "on-idle", "1s", "--name", "own", "From the CLI"];
  require("child_process").execFile("bun", args, (error, stdout, stderr) => {
    say("CLI " + JSON.stringify({ code: error ? error.code : 0, stdout, stderr }));
    busy = false;
    draw();
  });
}
setTimeout(() => process.exit(2), 60000);
"#;

fn on_path(program: &str) -> bool {
    Command::new("sh")
        .args(["-c", &format!("command -v {program} >/dev/null 2>&1")])
        .status()
        .is_ok_and(|s| s.success())
}

struct Rig {
    dir: tempfile::TempDir,
    child: Child,
}

impl Drop for Rig {
    fn drop(&mut self) {
        // SAFETY: signalling a child we started.
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let end = Instant::now() + Duration::from_secs(8);
        while Instant::now() < end {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Rig {
    /// `None` when node or bun is missing: a failure on CI, like in
    /// tests/pipe_stdin.rs.
    fn start(args: &[&str]) -> Option<Rig> {
        if !on_path("node") || !on_path("bun") {
            assert!(
                std::env::var_os("CI").is_none_or(|v| v.is_empty() || v == "false"),
                "node and bun are required for the on_idle end-to-end tests"
            );
            eprintln!("skipping: node and bun are needed for the fake harness and the CLI");
            return None;
        }
        let cli = concat!(env!("CARGO_MANIFEST_DIR"), "/../ts/cli.ts");
        // A short path: a socket path has to fit in about 100 bytes.
        let dir = tempfile::Builder::new()
            .prefix("ay")
            .tempdir_in("/tmp")
            .unwrap();
        let bin = dir.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(dir.path().join("home")).unwrap();
        fs::write(bin.join("codex"), FAKE_CODEX).unwrap();
        fs::set_permissions(bin.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(dir.path().join("probe.log"), "").unwrap();
        let path = std::env::var("PATH").unwrap_or_default();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_agent-yes"));
        cmd.args(args)
            .current_dir(dir.path())
            .env_remove("AGENT_YES_PID")
            .env("PATH", format!("{}:{path}", bin.display()))
            .env("HOME", dir.path().join("home"))
            .env("AGENT_YES_HOME", dir.path().join("s"))
            .env("PROBE_LOG", dir.path().join("probe.log"))
            .env("AY_CLI", cli)
            .env("RUST_LOG", "info")
            .stdin(Stdio::null())
            .stdout(File::create(dir.path().join("out.txt")).unwrap())
            .stderr(File::create(dir.path().join("err.txt")).unwrap());
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let child = cmd.spawn().unwrap();
        Some(Rig { dir, child })
    }

    fn socket(&self) -> PathBuf {
        self.dir
            .path()
            .join(format!("s/idle/{}.sock", self.child.id()))
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
    }

    fn wait<T>(&self, what: &str, secs: u64, get: impl Fn() -> Option<T>) -> T {
        let end = Instant::now() + Duration::from_secs(secs);
        loop {
            if let Some(found) = get() {
                return found;
            }
            assert!(
                Instant::now() < end,
                "timed out waiting for {what}\n--- probe\n{}\n--- stderr\n{}",
                self.read("probe.log"),
                self.read("err.txt")
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The agent id the registry has for this wrapper: what the JS CLI sends.
    fn agent_id(&self) -> String {
        self.wait("the registry record", 30, || {
            self.read("s/pids.jsonl")
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter(|r| r["pid"] == self.child.id())
                .find_map(|r| r["agent_id"].as_str().map(str::to_string))
        })
    }

    fn ask(&self, request: Value) -> Value {
        let mut stream = self.wait("the socket", 30, || UnixStream::connect(self.socket()).ok());
        stream.write_all(format!("{request}\n").as_bytes()).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        serde_json::from_str(&reply).unwrap()
    }

    fn submissions(&self) -> Vec<String> {
        self.read("probe.log")
            .lines()
            .filter_map(|l| l.strip_prefix("SUBMIT "))
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

#[cfg_attr(tarpaulin, ignore)]
#[test]
fn a_registered_message_is_submitted_once_after_the_work_ends() {
    let Some(rig) = Rig::start(&["--robust", "false", "codex"]) else {
        return;
    };
    let id = rig.agent_id();
    let set = |name: &str, message: &str, delay: u64| {
        rig.ask(json!({
            "agentId": id, "op": "set", "name": name, "message": message, "delayMs": delay,
        }))
    };
    let refused = rig.ask(json!({ "agentId": "someone else", "op": "list" }));
    assert_eq!(refused["ok"], false);
    assert_eq!(set("ci", "/clear", 1000)["ok"], false);

    // Null until the first prompt is on screen; registering again replaces it.
    rig.wait("the first prompt", 30, || {
        (set("ci", "Check CI", 2000)["hooks"][0]["remainingMs"] == 2000).then_some(())
    });
    assert_eq!(set("compact", "/compact", 4000)["ok"], true);
    assert_eq!(set("late", "never sent", 600_000)["ok"], true);

    rig.wait("the message", 20, || {
        (rig.submissions() == ["Check CI"]).then_some(())
    });
    assert!(rig
        .read("probe.log")
        .contains("TYPED \"\\u001b[200~Check CI\\u001b[201~\""));
    // The new turn pushes the compaction back: it follows that turn's end.
    let list = rig.ask(json!({ "agentId": id, "op": "list" }));
    let names: Vec<_> = list["hooks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| &h["name"])
        .collect();
    assert_eq!(names, ["compact", "late"]);
    rig.wait("the compaction", 20, || {
        (rig.submissions() == ["Check CI", "/compact"]).then_some(())
    });
    assert!(rig.read("probe.log").contains("TYPED \"/compact\""));
    let again = set("compact", "/compact", 1);
    assert!(
        again["error"].as_str().unwrap().contains("budget"),
        "{again}"
    );

    let gone = rig.ask(json!({ "agentId": id, "op": "cancel", "name": "all" }));
    assert_eq!(gone, json!({ "ok": true, "hooks": [] }));
    let socket = rig.socket();
    assert!(socket.exists());
    drop(rig);
    assert!(!socket.exists(), "the socket goes away with the session");
}

/// The command an agent really runs, from inside its own turn.
#[cfg_attr(tarpaulin, ignore)]
#[test]
fn an_agent_registers_for_itself_with_the_cli() {
    let Some(rig) = Rig::start(&["--robust", "false", "codex", "self-register"]) else {
        return;
    };
    let cli: Value = rig.wait("the CLI", 40, || {
        rig.read("probe.log").lines().find_map(|l| {
            l.strip_prefix("CLI ")
                .map(|l| serde_json::from_str(l).unwrap())
        })
    });
    assert_eq!(cli["code"], 0, "{cli}");
    assert!(cli["stdout"].as_str().unwrap().contains("own"), "{cli}");
    rig.wait("the message", 20, || {
        (rig.submissions() == ["From the CLI"]).then_some(())
    });
}

#[cfg_attr(tarpaulin, ignore)]
#[test]
fn a_pending_message_does_not_keep_an_idle_agent_alive() {
    let Some(mut rig) = Rig::start(&["--robust", "false", "--timeout", "4s", "codex"]) else {
        return;
    };
    let id = rig.agent_id();
    let reply = rig.ask(json!({
        "agentId": id, "op": "set", "name": "late", "message": "too late", "delayMs": 60_000,
    }));
    assert_eq!(reply["ok"], true, "{reply}");
    let end = Instant::now() + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = rig.child.try_wait().unwrap() {
            break status;
        }
        assert!(
            Instant::now() < end,
            "still running: {}",
            rig.read("err.txt")
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(status.code(), Some(0));
    assert!(rig.submissions().is_empty());
    assert!(!rig.socket().exists());
}
