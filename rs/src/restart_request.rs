//! In-place restart requests (`ay restart <kw> --foreground`).
//!
//! The wrapper owns the PTY and the terminal, so the cheapest way to restart an
//! agent without losing either is to respawn only the wrapped CLI inside the
//! existing `run_agent` loop. `ay restart --foreground` asks for that by writing
//! a small JSON marker keyed by the wrapper pid, then sending the CLI its usual
//! graceful exit:
//!
//!   `$AGENT_YES_HOME/restart/<wrapper pid>.json`   (default `~/.agent-yes/…`)
//!
//! A marker file rather than a FIFO control message: the FIFO is a raw byte
//! pipe straight into the agent's stdin (`ay send` writes keystrokes to it), so
//! a control frame would need an in-band escape that every writer and the
//! reader agree on, and a message that arrives while the reader is being torn
//! down between iterations would be lost. A file survives that window, works the
//! same on Windows (where the FIFO is a named pipe), and is trivially observable
//! by the requester, which polls the same file for the wrapper's progress.
//!
//! Lifecycle (`state`), each step an atomic tmp+rename rewrite:
//!   `requested`  — written by `ay restart --foreground` before the exit command
//!   `respawning` — the wrapper consumed it after the CLI exited and is respawning
//!   `ready`      — the respawned CLI reached its ready prompt
//! The requester deletes the file once it has seen `ready` (or gives up). Mirrors
//! `ts/restartRequest.ts`.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const STATE_REQUESTED: &str = "requested";
pub const STATE_RESPAWNING: &str = "respawning";
pub const STATE_READY: &str = "ready";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct RestartRequest {
    pub state: String,
    /// unix ms when `ay restart` wrote the request.
    #[serde(default)]
    pub requested_at: i64,
    /// unix ms after which a still-`requested` marker is ignored. Guards against
    /// a requester that died between writing the marker and sending the exit:
    /// a much later, unrelated exit must not turn into a surprise respawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    /// Replay the original launch (prompt included) instead of resuming.
    #[serde(default)]
    pub fresh: bool,
    /// Explicit CLI args to resume with (e.g. a resume command the CLI printed).
    /// `None` = let the wrapper pick its own resume args (see `resume_args`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    /// pid of the `ay restart` process, for diagnostics only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub respawned_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready_at: Option<i64>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Marker path for a wrapper pid.
pub fn request_path(pid: u32) -> Option<PathBuf> {
    crate::log_files::global_dir().map(|d| d.join("restart").join(format!("{}.json", pid)))
}

fn read_at(path: &Path) -> Option<RestartRequest> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_at(path: &Path, req: &RestartRequest) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec(req)?)?;
    std::fs::rename(&tmp, path)
}

/// Remove this wrapper's marker. Called at startup so a marker left behind by a
/// dead process that had our pid number can never trigger a respawn.
pub fn clear(pid: u32) {
    if let Some(p) = request_path(pid) {
        let _ = std::fs::remove_file(p);
    }
}

/// Consume a pending request at `path`: returns it (and rewrites the marker as
/// `respawning`) when it is `requested` and not expired. An expired or
/// unreadable marker is removed and ignored.
fn take_pending_at(path: &Path, now: i64) -> Option<RestartRequest> {
    if !path.exists() {
        return None;
    }
    let Some(mut req) = read_at(path) else {
        let _ = std::fs::remove_file(path);
        return None;
    };
    if req.state != STATE_REQUESTED {
        return None;
    }
    if req.expires_at.is_some_and(|t| now > t) {
        let _ = std::fs::remove_file(path);
        return None;
    }
    req.state = STATE_RESPAWNING.to_string();
    req.respawned_at = Some(now);
    if let Err(e) = write_at(path, &req) {
        tracing::warn!("restart request: failed to acknowledge {:?}: {}", path, e);
    }
    Some(req)
}

/// See `take_pending_at`.
pub fn take_pending(pid: u32) -> Option<RestartRequest> {
    take_pending_at(&request_path(pid)?, now_ms())
}

fn mark_ready_at(path: &Path, now: i64) {
    // Only advance a marker we are still respawning for: if the requester
    // already gave up and deleted it, don't resurrect it.
    let Some(mut req) = read_at(path) else {
        return;
    };
    if req.state != STATE_RESPAWNING {
        return;
    }
    req.state = STATE_READY.to_string();
    req.ready_at = Some(now);
    let _ = write_at(path, &req);
}

/// Record that the respawned CLI is ready for input.
pub fn mark_ready(pid: u32) {
    if let Some(p) = request_path(pid) {
        mark_ready_at(&p, now_ms());
    }
}

/// Tracks only a literal submitted command, never output or pasted multiline text.
#[derive(Default)]
pub struct SubmittedRestart {
    line: String,
    escape: String,
    pasted: bool,
}

impl SubmittedRestart {
    pub fn feed(&mut self, data: &[u8]) -> bool {
        let mut submitted = false;
        for &b in data {
            if b == 0x1b || !self.escape.is_empty() {
                self.escape.push(b as char);
                if self.escape == "\x1b[200~" {
                    self.pasted = true;
                    self.escape.clear();
                } else if self.escape == "\x1b[201~" {
                    self.pasted = false;
                    self.escape.clear();
                } else if !"\x1b[200~".starts_with(&self.escape)
                    && !"\x1b[201~".starts_with(&self.escape)
                {
                    self.line.push('\0');
                    self.escape.clear();
                }
                continue;
            }
            match b {
                b'\r' | b'\n' if self.pasted => self.line.push('\0'),
                b'\r' | b'\n' => {
                    if !self.line.is_empty() {
                        submitted = self.line == "/restart";
                        self.line.clear();
                    }
                }
                0x7f | 0x08 => {
                    self.line.pop();
                }
                0x03 | 0x15 => self.line.clear(),
                0x20..=0x7e if self.line.len() < 256 => self.line.push(b as char),
                _ if self.line.len() < 257 => self.line.push('\0'),
                _ => {}
            }
        }
        submitted
    }
}

/// Only explicit session announcements are trustworthy; arbitrary UUIDs in
/// tool output can belong to another conversation.
pub fn announced_codex_session(output: &str, disconnect: bool) -> Option<String> {
    static BANNER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?im)^[ \t]*Session ID:[ \t]*([0-9a-f-]{36})[ \t]*\r?$").unwrap()
    });
    static DISCONNECT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?im)^[ \t]*To continue this session, run codex resume[ \t]+([0-9a-f-]{36})[ \t]*\r?$").unwrap()
    });
    static RECONNECT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?im)Disconnected\. No turn is running\.\r?\n[ \t]*To reconnect, run:[ \t]*\r?\n[ \t]+codex resume[ \t]+([0-9a-f-]{36})[ \t]*\r?$").unwrap()
    });
    let plain = strip_ansi_escapes::strip_str(output);
    // Validate only the field on a recognized announcement. Other UUIDs in
    // the output can refer to different conversations.
    let last_id = |pattern: &regex::Regex| {
        pattern
            .captures_iter(&plain)
            .filter_map(|c| crate::codex_sessions::extract_session_id(&c[1]))
            .last()
    };
    last_id(&RECONNECT)
        .or_else(|| {
            if disconnect {
                last_id(&DISCONNECT)
            } else {
                None
            }
        })
        .or_else(|| last_id(&BANNER))
}

/// Replace a previous resume target, retaining the launcher's model/options.
pub fn submitted_resume_args(base: &[String], session: String) -> Vec<String> {
    let mut options = Vec::new();
    let mut args = base.iter().peekable();
    while let Some(arg) = args.next() {
        if arg == "resume" || arg == "--session" {
            if args.peek().is_some_and(|a| !a.starts_with('-')) {
                args.next();
            }
        } else if arg != "--last" {
            options.push(arg.clone());
        }
    }
    options.extend(["resume".into(), session]);
    options
}

pub const RESUME_UNAVAILABLE: &str = "ay /restart: conversation resume unavailable: no session ID was captured for this Codex process. The original prompt was not replayed. Start Codex with resume <session-id> to select the conversation.";

/// The resume args the wrapper appends on its own: a codex-family CLI resumes
/// its stored session for this cwd, everything else uses the config's
/// `restore_args` (e.g. claude `--continue`). Same choice as `--continue`
/// (`continue_session`) at launch.
pub fn resume_args(
    is_codex: bool,
    codex_session: Option<String>,
    restore: &[String],
) -> Vec<String> {
    match (is_codex, codex_session) {
        (true, Some(id)) => vec!["--session".to_string(), id],
        _ => restore.to_vec(),
    }
}

/// The argv for the respawn an in-place restart asks for.
///
/// * `fresh` replays the original launch argv (`initial`, prompt included).
/// * otherwise `base` (the launch argv WITHOUT the prompt, so a resumed session
///   is not handed its first task a second time) plus either the requester's
///   explicit `args` or the wrapper's own `default_resume`. Any restore arg
///   already in `base` is dropped first so it is not passed twice.
pub fn respawn_args(
    req: &RestartRequest,
    initial: &[String],
    base: &[String],
    restore: &[String],
    default_resume: Vec<String>,
) -> Vec<String> {
    if req.fresh {
        return initial.to_vec();
    }
    let extra = match &req.args {
        Some(a) if !a.is_empty() => a.clone(),
        _ => default_resume,
    };
    let mut out: Vec<String> = base
        .iter()
        .filter(|a| !restore.contains(a))
        .cloned()
        .collect();
    out.extend(extra);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submitted_restart_is_exact_and_requires_enter() {
        let mut input = SubmittedRestart::default();
        assert!(!input.feed(b"/rest"));
        assert!(!input.feed(b"art"));
        assert!(input.feed(b"\r"));
        assert!(!input.feed(b"please /restart\r"));
        assert!(!input.feed(b"/restart extra\r"));
        assert!(!input.feed(b"\x1b[200~/restart\n\x1b[201~"));
        assert!(!input.feed(b"\r"));
        input.feed(b"\x15");
        assert!(!input.feed(b"\x1b[200~/restart\x1b[201~"));
        assert!(input.feed(b"\r"));
        assert!(input.feed(b"/restarx\x7ft\r"));
        assert!(!input.feed(b"/restart\x03\r"));
    }

    #[test]
    fn disconnect_announcement_wins_over_another_thread_reference() {
        let current = "00000000-0000-4000-8000-000000000001";
        let other = "00000000-0000-4000-8000-000000000002";
        let mention = format!("Another thread: codex resume {other}\n  codex resume {other}\n");
        assert_eq!(announced_codex_session(&mention, true), None);
        let invalid = format!("Session ID: {}", "a".repeat(36));
        assert_eq!(announced_codex_session(&invalid, true), None);
        assert_eq!(announced_codex_session(&format!("Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume \r\n{mention}"), true), None);
        for eol in ["\n", "\r\n"] {
            let first = format!("Session ID: {other}{eol}{mention}\x1b[2Kprior content^[[?1;2cDisconnected. No turn is running.{eol}To reconnect, run:{eol}  codex res");
            assert_eq!(
                announced_codex_session(&first, true).as_deref(),
                Some(other)
            );
            let full = format!("{first}ume {current}{eol}");
            assert_eq!(
                announced_codex_session(&full, true).as_deref(),
                Some(current)
            );
            assert_eq!(
                announced_codex_session(&full, false).as_deref(),
                Some(current)
            );
        }
    }

    #[test]
    fn submitted_restart_replaces_previous_resume_target() {
        assert_eq!(
            submitted_resume_args(&s(&["--model", "example", "resume", "old"]), "new".into()),
            s(&["--model", "example", "resume", "new"])
        );
        assert_eq!(
            submitted_resume_args(&s(&["resume", "--last"]), "new".into()),
            s(&["resume", "new"])
        );
    }

    #[test]
    fn submitted_restart_resumes_announced_conversation_without_first_prompt() {
        let id = "00000000-0000-4000-8000-000000000001";
        assert_eq!(
            announced_codex_session(&format!("tool UUID: {id}"), true),
            None
        );
        let session = announced_codex_session(
            &format!("To continue this session, run codex resume {id}"),
            true,
        );
        let req = RestartRequest {
            args: session.map(|id| vec!["resume".into(), id]),
            ..Default::default()
        };
        assert_eq!(
            respawn_args(
                &req,
                &s(&["first task"]),
                &s(&["--model", "example"]),
                &[],
                vec![]
            ),
            s(&["--model", "example", "resume", id])
        );
        assert!(RESUME_UNAVAILABLE.contains("original prompt was not replayed"));
    }

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    fn requested(now: i64) -> RestartRequest {
        RestartRequest {
            state: STATE_REQUESTED.into(),
            requested_at: now,
            expires_at: Some(now + 60_000),
            ..Default::default()
        }
    }

    #[test]
    fn take_pending_consumes_once_and_acks() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("restart").join("1111.json");
        write_at(&p, &requested(1_000)).unwrap();

        let got = take_pending_at(&p, 2_000).expect("pending request");
        assert_eq!(got.state, STATE_RESPAWNING);
        // Acknowledged on disk so the requester can see it was consumed...
        let on_disk = read_at(&p).unwrap();
        assert_eq!(on_disk.state, STATE_RESPAWNING);
        assert_eq!(on_disk.respawned_at, Some(2_000));
        // ...and a second exit does not respawn again.
        assert!(take_pending_at(&p, 3_000).is_none());

        mark_ready_at(&p, 4_000);
        let ready = read_at(&p).unwrap();
        assert_eq!(ready.state, STATE_READY);
        assert_eq!(ready.ready_at, Some(4_000));
    }

    #[test]
    fn take_pending_ignores_missing_expired_and_garbage() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("2222.json");
        assert!(take_pending_at(&p, 0).is_none());

        write_at(&p, &requested(1_000)).unwrap();
        assert!(take_pending_at(&p, 1_000 + 60_001).is_none());
        assert!(!p.exists(), "an expired marker is removed");

        std::fs::write(&p, "not json").unwrap();
        assert!(take_pending_at(&p, 0).is_none());
        assert!(!p.exists(), "a corrupt marker is removed");
    }

    #[test]
    fn mark_ready_does_not_resurrect_a_cleared_marker() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("3333.json");
        mark_ready_at(&p, 1);
        assert!(!p.exists());
        // nor advance one that was never consumed
        write_at(&p, &requested(1)).unwrap();
        mark_ready_at(&p, 2);
        assert_eq!(read_at(&p).unwrap().state, STATE_REQUESTED);
    }

    #[test]
    fn respawn_args_resume_drops_prompt_and_dedupes_restore() {
        let initial = s(&["--model", "x", "do the task"]);
        let base = s(&["--model", "x", "--continue"]);
        let restore = s(&["--continue"]);
        let req = RestartRequest {
            state: STATE_RESPAWNING.into(),
            ..Default::default()
        };
        assert_eq!(
            respawn_args(&req, &initial, &base, &restore, restore.clone()),
            s(&["--model", "x", "--continue"])
        );
    }

    #[test]
    fn respawn_args_prefers_explicit_args_then_fresh() {
        let initial = s(&["task"]);
        let base = s(&["--search"]);
        let mut req = RestartRequest {
            args: Some(s(&["--resume", "abc123"])),
            ..Default::default()
        };
        assert_eq!(
            respawn_args(&req, &initial, &base, &[], s(&["--continue"])),
            s(&["--search", "--resume", "abc123"])
        );
        req.fresh = true;
        assert_eq!(
            respawn_args(&req, &initial, &base, &[], s(&["--continue"])),
            s(&["task"])
        );
    }

    #[test]
    fn resume_args_uses_codex_session_when_known() {
        let restore = s(&["--continue"]);
        assert_eq!(
            resume_args(true, Some("sess-1".into()), &restore),
            s(&["--session", "sess-1"])
        );
        assert_eq!(resume_args(true, None, &restore), restore);
        assert_eq!(
            resume_args(false, Some("ignored".into()), &restore),
            restore
        );
    }
}
