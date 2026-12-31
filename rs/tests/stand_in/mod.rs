//! An agent that is only a registry line, a log and a `sleep`, in a HOME of its
//! own, and an installed `ay` whose JavaScript prints what it was given.
#![allow(dead_code)] // Each test file uses some of it.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant, SystemTime};

const SOON: Duration = Duration::from_secs(30);

pub struct Agent {
    dir: tempfile::TempDir,
    process: Child,
    /// What is started as `ay`.
    pub program: PathBuf,
}

impl Agent {
    pub fn showing(text: &str) -> Self {
        let agent = Self::start(None);
        agent.shows(text);
        agent
    }

    /// Of a session that is recorded as text.
    pub fn saying(text: &str) -> Self {
        let agent = Self::start(Some("stream"));
        agent.shows(text);
        agent
    }

    fn start(mode: Option<&str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let process = Command::new("sleep").arg("600").spawn().unwrap();
        let agent = Self {
            program: dir.path().join("ay"),
            dir,
            process,
        };
        // The CLI also reads the current directory's PID registry.
        std::fs::create_dir(agent.path("cwd")).unwrap();
        let state = agent.path("home/.agent-yes");
        std::fs::create_dir_all(&state).unwrap();
        let record = serde_json::json!({
            "pid": agent.pid(), "cli": "claude", "cwd": "/repo/alpha", "status": "active",
            "started_at": 1_700_000_000_000_u64, "agent_id": "0123456789ab",
            "log_file": agent.path("alpha.raw.log"), "mode": mode,
        });
        std::fs::write(state.join("pids.jsonl"), format!("{record}\n")).unwrap();

        let entry = agent.path("agent-yes/dist/agent-yes.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, "#!/bin/sh\necho \"${AGENT_YES_WAITED-unset}\"\n").unwrap();
        std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(0o755)).unwrap();
        let package = serde_json::json!({
            "name": "agent-yes", "version": env!("CARGO_PKG_VERSION"),
            "rustify": { "bins": { "ay": "agent-yes-native" } },
        });
        std::fs::write(agent.path("agent-yes/package.json"), package.to_string()).unwrap();
        let native = agent.path("agent-yes-native");
        std::fs::copy(env!("CARGO_BIN_EXE_agent-yes"), native).unwrap();
        std::os::unix::fs::symlink("agent-yes-native", agent.path("ay")).unwrap();
        agent
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    pub fn pid(&self) -> u32 {
        self.process.id()
    }

    /// Goes on in the log, which stays "written a moment ago" for an hour.
    pub fn shows(&self, text: &str) {
        let mut open = std::fs::OpenOptions::new();
        let path = self.path("alpha.raw.log");
        let mut log = open.create(true).append(true).open(path).unwrap();
        log.write_all(text.as_bytes()).unwrap();
        let later = SystemTime::now() + Duration::from_secs(3600);
        log.set_modified(later).unwrap();
    }

    /// What its wrapper saw last of its turns.
    pub fn has_turn(&self, turn: &serde_json::Value) {
        let activity = self.path("home/.agent-yes/activity");
        std::fs::create_dir_all(&activity).unwrap();
        let file = activity.join(format!("{}.turn", self.pid()));
        std::fs::write(file, turn.to_string()).unwrap();
    }

    /// A note that is no text: only the JavaScript prints those.
    pub fn gets_an_odd_note(&self) {
        let note = format!("{{\"pid\":{},\"note\":5}}\n", self.pid());
        std::fs::write(self.path("home/.agent-yes/notes.jsonl"), note).unwrap();
    }

    /// It takes its input from a pipe, which it holds open.
    pub fn reads(&self) -> std::fs::File {
        let fifo = self.path("alpha.stdin");
        let made = Command::new("mkfifo").arg(&fifo).status().unwrap();
        assert!(made.success());
        let registry = self.path("home/.agent-yes/pids.jsonl");
        let record = std::fs::read_to_string(&registry).unwrap();
        let mut record: serde_json::Value = serde_json::from_str(&record).unwrap();
        record["fifo_file"] = serde_json::json!(fifo);
        std::fs::write(registry, format!("{record}\n")).unwrap();
        let mut open = std::fs::OpenOptions::new();
        open.read(true).write(true).open(fifo).unwrap()
    }

    /// Its terminal has this size now.
    pub fn has_size(&self, rows: usize, cols: usize) {
        let sizes = self.path("home/.agent-yes/ptysize");
        std::fs::create_dir_all(&sizes).unwrap();
        std::fs::write(sizes.join(self.pid().to_string()), format!("{cols} {rows}")).unwrap();
    }

    /// The agent is gone, and this is the log it leaves.
    pub fn ends(&mut self, final_log: &str) {
        std::fs::write(self.path("alpha.log"), final_log).unwrap();
        std::fs::remove_file(self.path("alpha.raw.log")).unwrap();
        self.dies();
    }

    /// The agent is gone, and its log is as it was.
    pub fn dies(&mut self) {
        self.process.kill().unwrap();
        self.process.wait().unwrap();
    }

    /// `ay <command> <the agent's pid> <options>`
    pub fn ay(&self, command: &str, options: &[&str]) -> Running {
        self.ay_into(Stdio::piped(), command, options)
    }

    /// The same, which another `ay` has begun: `waited` is what that one left.
    pub fn ay_after(&self, waited: &serde_json::Value, command: &str, options: &[&str]) -> Running {
        std::fs::write(self.path("waited"), waited.to_string()).unwrap();
        self.ay(command, options)
    }

    pub fn ay_into(&self, stdout: Stdio, command: &str, options: &[&str]) -> Running {
        let pid = self.pid().to_string();
        self.run(stdout, &[&[command, &pid], options].concat())
    }

    /// `ay <args>`
    pub fn run(&self, stdout: Stdio, args: &[&str]) -> Running {
        self.run_with(stdout, args, |_| {})
    }

    /// The same, but for what `change` does to the command.
    pub fn run_with(&self, stdout: Stdio, args: &[&str], change: impl Fn(&mut Command)) -> Running {
        let mut command_line = Command::new(&self.program);
        command_line
            .args(args)
            .current_dir(self.path("cwd"))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", self.path("home"))
            .env("AGENT_YES_NO_UPDATE", "1")
            .env("AGENT_YES_PACKAGE_ROOT", self.path("agent-yes"))
            .envs(std::fs::read_to_string(self.path("waited")).map(|it| ("AGENT_YES_WAITED", it)))
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(Stdio::piped());
        change(&mut command_line);
        // Another test's fork can still have the copy open for writing.
        let mut child = loop {
            match command_line.spawn() {
                Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                other => break other.unwrap(),
            }
        };
        let Some(stdout) = child.stdout.take() else {
            return Running {
                child,
                lines: None,
                reader: None,
            };
        };
        let (send, lines) = channel();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if send.send(line.unwrap()).is_err() {
                    return; // and closes the pipe
                }
            }
        });
        Running {
            child,
            lines: Some(lines),
            reader: Some(reader),
        }
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// A command that ended: what it still printed, and all of its stderr.
pub struct Ended {
    pub code: Option<i32>,
    pub lines: Vec<String>,
    pub stderr: String,
}

/// A command that goes on by itself.
pub struct Running {
    child: Child,
    lines: Option<Receiver<String>>,
    reader: Option<std::thread::JoinHandle<()>>,
}

impl Running {
    pub fn next(&self) -> String {
        self.lines.as_ref().unwrap().recv_timeout(SOON).unwrap()
    }

    /// Nobody reads its output any more.
    pub fn stop_reading(&mut self) {
        self.lines = None;
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn signal(&self, signal: i32) {
        // SAFETY: a signal to the child this test started and still holds.
        unsafe { libc::kill(self.child.id() as i32, signal) };
    }

    pub fn end(mut self) -> Ended {
        let start = Instant::now();
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            assert!(start.elapsed() < SOON, "it does not end");
            std::thread::sleep(Duration::from_millis(20));
        };
        self.reader.take().map(|reader| reader.join().unwrap());
        let lines = self.lines.take();
        let mut stderr = String::new();
        let mut from = self.child.stderr.take().unwrap();
        from.read_to_string(&mut stderr).unwrap();
        Ended {
            code: status.code(),
            lines: lines.map_or_else(Vec::new, |lines| lines.iter().collect()),
            stderr,
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
