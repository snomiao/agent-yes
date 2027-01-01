//! A local Codex /restart belongs to this PTY, never to the last writer of a
//! directory-wide session cache. See ts/resume/codexRestart.ts.
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const COMMAND: &[u8] = b"/restart";
const START: &[u8] = b"\x1b[200~";
const END: &[u8] = b"\x1b[201~";

/// Only called for local terminal input. Keep a possible prefix back until
/// Enter or a mismatch. Never interpret bytes inside bracketed pastes, even
/// when either delimiter straddles reads. An edited/unknown line passes through.
#[derive(Default)]
pub struct Keys {
    matched: usize,
    dirty: bool,
    paste: bool,
    escape: usize,
}

impl Keys {
    /// None consumes the command. Some(empty) waits for more keystrokes.
    pub fn feed(&mut self, input: &[u8]) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        for (i, &b) in input.iter().enumerate() {
            if self.paste || self.escape != 0 || b == 27 {
                out.extend_from_slice(&COMMAND[..self.matched]);
                self.matched = 0;
                out.push(b);
                // Focus reports do not edit the current input line.
                if !self.paste && self.escape == 2 && matches!(b, b'I' | b'O') {
                    self.escape = 0;
                    continue;
                }
                let marker = if self.paste { END } else { START };
                self.escape = if b == marker[self.escape] {
                    self.escape + 1
                } else {
                    usize::from(b == 27)
                };
                if self.escape == 0 || self.escape >= 3 {
                    self.dirty = true;
                }
                if self.escape == marker.len() {
                    self.paste = !self.paste;
                    self.escape = 0;
                }
                continue;
            }
            if !self.dirty && COMMAND.get(self.matched) == Some(&b) {
                self.matched += 1;
                continue;
            }
            if self.matched > 0 && (b == 8 || b == 127) {
                self.matched -= 1;
                continue;
            }
            let enter = matches!(b, b'\r' | b'\n');
            if enter
                && self.matched == COMMAND.len()
                && out.is_empty()
                && (i + 1 == input.len() || (b == b'\r' && &input[i + 1..] == b"\n"))
            {
                *self = Self::default();
                return None;
            }
            out.extend_from_slice(&COMMAND[..self.matched]);
            self.matched = 0;
            out.push(b);
            self.dirty = !enter && b != 21 && b != 3;
        }
        // Do not buffer the tail of a multi-line input as a new command.
        if !out.is_empty() && self.matched > 0 {
            out.extend_from_slice(&COMMAND[..self.matched]);
            self.matched = 0;
            self.dirty = true;
        }
        Some(out)
    }
}

pub fn home(config: &crate::config::CliConfig, cwd: &str) -> Option<PathBuf> {
    let configured = |key: &str| {
        config
            .env
            .get(key)
            .and_then(|raw| {
                let mut missing = false;
                let value = crate::pty_spawner::expand_env_vars(raw, &mut missing);
                (!missing).then(|| PathBuf::from(value))
            })
            .or_else(|| std::env::var_os(key).map(PathBuf::from))
    };
    let path = configured("CODEX_HOME")
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| {
            configured("HOME")
                .or_else(dirs::home_dir)
                .map(|p| p.join(".codex"))
        })?;
    Some(Path::new(cwd).join(path))
}

/// Only Codex's final, explicit continuation instruction is authoritative.
/// Never choose a UUID from arbitrary PTY text, inherited variables or a picker.
fn footer(output: &str) -> Option<String> {
    let text = strip_ansi_escapes::strip_str(output);
    let mut lines = text.trim().lines().rev();
    let last = lines.next()?.trim();
    let id = if let Some(id) = last.strip_prefix("To continue this session, run codex resume ") {
        id.trim()
    } else if last.starts_with("Or run codex resume --all and select ") && last.ends_with('.') {
        let id = lines.next()?.trim().strip_prefix("codex resume ")?.trim();
        if !lines
            .next()?
            .trim_end()
            .ends_with("To continue this session, run:")
        {
            return None;
        }
        id
    } else {
        let id = last.strip_prefix("codex resume ")?;
        // Codex can leave a terminal reply immediately before "Disconnected".
        if lines.next()?.trim() != "To reconnect, run:"
            || !lines
                .next()?
                .trim_end()
                .ends_with("Disconnected. No turn is running.")
        {
            return None;
        }
        id.trim()
    };
    if id.len() != 36 {
        return None;
    }
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    (!uuid.is_nil()).then(|| uuid.to_string())
}

pub struct Restart {
    pub target: Option<crate::profile_switch::Request>,
    file: File,
    tail: String,
    pub thread: Option<String>,
    home: PathBuf,
    original: PathBuf,
    pub requested: std::time::Instant,
}

impl Restart {
    pub fn start(home: &Path, original: &Path) -> io::Result<Self> {
        let root = crate::log_files::global_dir().ok_or(io::ErrorKind::NotFound)?;
        Self::create(&root, home, original)
    }

    fn create(root: &Path, home: &Path, original: &Path) -> io::Result<Self> {
        if home.canonicalize()? != original {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let dir = root.join("restart").join("codex");
        std::fs::create_dir_all(&dir)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(dir.join(format!("{}.jsonl", uuid::Uuid::new_v4())))?;
        let mut r = Self {
            target: None,
            file,
            tail: String::new(),
            thread: None,
            home: home.into(),
            original: original.into(),
            requested: std::time::Instant::now(),
        };
        r.event("requested")?;
        #[cfg(unix)]
        File::open(dir)?.sync_all()?;
        Ok(r)
    }

    pub fn observe(&mut self, chunk: &str) {
        self.tail.push_str(chunk);
        if self.tail.len() > 4096 {
            let mut start = self.tail.len() - 4096;
            while !self.tail.is_char_boundary(start) {
                start += 1;
            }
            self.tail.drain(..start);
        }
    }

    pub fn prepare(&mut self) -> io::Result<String> {
        self.capture_thread();
        let id = self.thread.clone().ok_or(io::ErrorKind::InvalidData)?;
        if self.home.canonicalize()? != self.original {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.event("resuming")?;
        Ok(id)
    }

    pub fn event(&mut self, state: &str) -> io::Result<()> {
        // No argv, cwd, account names, PTY text, environment or error payloads.
        let entry = serde_json::json!({"at":chrono::Utc::now().timestamp_millis(),"pid":std::process::id(),"state":state,"thread":self.thread});
        writeln!(self.file, "{entry}")?;
        self.file.sync_all()
    }

    fn capture_thread(&mut self) {
        if self.thread.is_none() {
            self.thread = footer(&self.tail);
        }
        self.tail.clear();
    }

    pub fn failed(&mut self) {
        self.capture_thread();
        let _ = self.event("failed");
        let hint = self.thread.as_deref().unwrap_or("<thread-UUID>");
        eprintln!("\r\nay: Codex restart failed. In the original account, CODEX_HOME and directory, run `codex resume {hint}`. If the UUID was unavailable, look up the session in that account's Codex history by time and directory. No startup prompt was replayed.\r");
    }
}

/// The caller built this from flag arguments before adding the task text.
/// Retain the original profile, model and permission flags.
pub fn resume_args(base: &[String], id: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut it = base.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--" => break,
            "--last" | "--all" | "--continue" | "--session" | "--resume" | "-i" | "--image" => {}
            _ if ["--session=", "--resume=", "--image="]
                .iter()
                .any(|prefix| arg.starts_with(prefix)) => {}
            // Only copy a positional value for an option that consumes one.
            // A previous resume UUID or startup task can also be in cli_args.
            "-c"
            | "--config"
            | "--enable"
            | "--disable"
            | "--remote"
            | "--remote-auth-token-env"
            | "--env"
            | "-m"
            | "--model"
            | "--local-provider"
            | "-p"
            | "--profile"
            | "-s"
            | "--sandbox"
            | "-C"
            | "--cd"
            | "--add-dir"
            | "-a"
            | "--ask-for-approval" => {
                args.push(arg.clone());
                if let Some(value) = it.next() {
                    args.push(value.clone());
                }
            }
            _ if arg.starts_with('-') => args.push(arg.clone()),
            _ => {}
        }
    }
    args.extend(["resume".to_owned(), id.to_owned()]);
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "01912345-6789-7abc-8def-0123456789ab";

    #[test]
    fn exact_command_with_split_keys_and_focus() {
        for split in 0..=COMMAND.len() {
            let mut keys = Keys::default();
            assert_eq!(keys.feed(b"\x1b[I").unwrap(), b"\x1b[I");
            assert!(keys.feed(&COMMAND[..split]).unwrap().is_empty());
            assert!(keys.feed(&COMMAND[split..]).unwrap().is_empty());
            assert!(keys.feed(b"\r").is_none());
        }
        assert!(Keys::default().feed(b"/rest\x7ftart\r\n").is_none());
    }

    #[test]
    fn pasted_and_edited_text_is_preserved() {
        for text in [
            "text /restart\r",
            "/restart now\r",
            "/restart\rmore\r",
            "text\n/restart\n",
            "\x1b[A/restart\r",
            "\x1b[200~text\r/restart\r\x1b[201~\r",
            "\x1b[200~/restart\x1b[201~\r",
        ] {
            assert_eq!(
                Keys::default().feed(text.as_bytes()).unwrap(),
                text.as_bytes()
            );
            if text.starts_with('\x1b') {
                let mut keys = Keys::default();
                let output: Vec<u8> = text
                    .as_bytes()
                    .chunks(1)
                    .flat_map(|b| keys.feed(b).unwrap())
                    .collect();
                assert_eq!(output, text.as_bytes());
                assert!(keys.feed(b"/restart\r").is_none());
            }
        }
    }

    #[test]
    fn only_authoritative_last_line() {
        assert_eq!(footer(&format!("terminal replyTo continue this session, run:\n  codex resume {ID}\nOr run codex resume --all and select title." )).as_deref(),Some(ID));
        let line = format!("To continue this session, run codex resume {ID}");
        assert_eq!(
            footer(&format!("ignore\n\x1b[32m{line}\x1b[0m\r\n")).as_deref(),
            Some(ID)
        );
        let reconnect = format!("prior content\x1b[2KDisconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume {ID}\r\n");
        assert_eq!(footer(&reconnect).as_deref(), Some(ID));
        for bad in [
            format!("  codex resume {ID}"),
            format!("To reconnect, run:\n  codex resume {ID}"),
            ID.to_string(),
            format!("echo {line}"),
            format!("{line}\nother"),
            line.replace(ID, &uuid::Uuid::nil().to_string()),
        ] {
            assert!(footer(&bad).is_none());
        }
    }

    #[test]
    fn no_task_or_old_target() {
        let base = [
            "--search",
            "--profile",
            "resume",
            "-c",
            "model_provider=example",
            "resume",
            "old",
            "--last",
            "private",
            "--",
            "more",
        ]
        .map(String::from);
        assert_eq!(
            resume_args(&base, ID),
            [
                "--search",
                "--profile",
                "resume",
                "-c",
                "model_provider=example",
                "resume",
                ID
            ]
        );
    }

    #[test]
    fn request_persisted_before_quit() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap();
        let mut request = Restart::create(root.path(), &home, &home).unwrap();
        let file = std::fs::read_dir(root.path().join("restart/codex"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let log = || std::fs::read_to_string(&file).unwrap();
        assert!(log().contains("\"requested\""));
        request.observe("private prompt\nTo continue this session, run codex res");
        request.observe(&format!("ume {ID}\n"));
        assert_eq!(request.prepare().unwrap(), ID);
        assert!(log().contains(ID));
        assert!(!log().contains("private"));
        assert!(Restart::create(root.path(), &home, &home.join("other")).is_err());
    }
}
