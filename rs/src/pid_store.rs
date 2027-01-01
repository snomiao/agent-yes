//! JSONL-based process registry — tracks running agent-yes processes

use crate::agent_permissions::AgentPermissions;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::{Duration, SystemTime};
use tracing::warn;

const DEFAULT_LOG_RETENTION_DAYS: i64 = 7;

// Cross-runtime registry lock, interoperable with the TS side's `proper-lockfile`
// (see ts/globalPidIndex.ts). proper-lockfile acquires by `mkdir(<file>.lock)`,
// treats a lock dir whose mtime is older than `stale` (10s) as abandoned and
// steals it, and releases by `rmdir`. We mirror that exact protocol so a Rust
// wrapper's write never clobbers a concurrent TS (or Rust) append — the bug that
// silently dropped live agents from `ay ls` when many were launched at once.
const LOCK_STALE_MS: u64 = 10_000; // == proper-lockfile default
const LOCK_RETRIES: u32 = 12;
const LOCK_RETRY_MIN_MS: u64 = 50;
const LOCK_RETRY_MAX_MS: u64 = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PidRecord {
    /// Preserve the TypeScript stream transport marker through registry rewrites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub pid: u32,
    /// Public-safe login alias, never the email, credential or home path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_profile: Option<String>,
    pub cli: String,
    pub prompt: Option<String>,
    pub cwd: String,
    pub log_file: Option<String>,
    /// Path to per-pid FIFO for `cy send`. None when FIFO IPC is unavailable
    /// (Windows, or a build that disables it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fifo_file: Option<String>,
    pub status: String, // "active" | "idle" | "exited"
    /// True when the agent was sent stdin but produced no PTY output within
    /// its configured liveness window — i.e. it looks stuck. Orthogonal to
    /// `status` (which stays "active"); cleared on recovery and on exit.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unresponsive: bool,
    pub exit_code: Option<i32>,
    pub exit_reason: Option<String>,
    pub started_at: i64, // unix ms
    /// The `ay` wrapper pid that owns this agent (our own pid). Mirrors the TS
    /// `wrapper_pid`; a child `ay send` maps its inherited AGENT_YES_PID here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapper_pid: Option<u32>,
    /// The AGENT_YES_PID we inherited from our env = the parent agent's
    /// wrapper_pid. None for top-level agents. Builds the agent>subagent tree:
    /// child.parent_pid == parent.wrapper_pid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_pid: Option<u32>,
    /// Stable identifier minted once at registration, so a share grant or an
    /// `ay <cmd> <id>` can reference this agent without depending on its
    /// ephemeral pid. Currently per-process; cross-restart re-binding is a
    /// follow-up (see docs/agent-sharing.md). Mirrors the TS `agent_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// The child CLI's most recent terminal title (OSC 0/2 from its PTY
    /// stream — claude/opencode continuously set it to a task summary), so
    /// `ay whoami` / `ay ls --json` answer "what is this agent doing" without
    /// reading its screen. Mirrors the TS `title`. A real field (not dropped
    /// on rewrite) so compaction preserves it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The permission posture this agent was SPAWNED with (yolo flag + the
    /// wrapper's robust/auto-continue flags). Stamped at registration because
    /// neither the CLI argv nor the wrapper flags survive into the index
    /// otherwise. Mirrors the TS `permissions`. See agent_permissions.rs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<AgentPermissions>,
    /// Set while the agent waits out an account quota cap (quota_wait.rs):
    /// `ay ls` shows it as `quota-wait` with the expected recovery time.
    /// Cleared on recovery and on exit. Mirrors the TS `quota_wait`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_wait: Option<QuotaWaitRecord>,
}

/// The published state of a quota wait. Times are unix ms.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuotaWaitRecord {
    /// When the quota is expected back.
    pub until: i64,
    /// When the interrupted input is next resent.
    pub next_at: i64,
    /// Failed resends so far.
    pub attempt: u32,
}

/// The agent id for this process: adopt a caller-injected `AGENT_YES_AGENT_ID`
/// (so `ay serve`'s /api/spawn can hand back an id that addresses this exact
/// agent; pty_spawner strips it from the wrapped CLI's env so subagents don't
/// inherit and collide), else mint a short low-collision id (12 hex from a v4
/// UUID). Short enough to type/reference; `matchKeyword` allows prefix lookups.
fn new_agent_id() -> String {
    if let Ok(id) = std::env::var("AGENT_YES_AGENT_ID") {
        let id = id.trim();
        if (6..=32).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return id.to_ascii_lowercase();
        }
    }
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// serde `skip_serializing_if` predicate — keeps `unresponsive: false` (the
/// common case) out of the JSON so records stay compact and diff-friendly.
fn is_false(b: &bool) -> bool {
    !*b
}

pub struct PidStore {
    profile: Option<String>,
    path: PathBuf,
}

impl PidStore {
    pub fn new() -> Self {
        Self {
            path: store_path(),
            profile: None,
        }
    }

    #[cfg(test)]
    fn with_path(path: PathBuf) -> Self {
        Self {
            path,
            profile: None,
        }
    }

    pub fn with_profile(mut self, profile: Option<String>) -> Self {
        self.profile = profile;
        self
    }

    /// Pre-FIFO API kept so embedders that don't allocate a FIFO can still
    /// register a pid record. Production agents call `register_with_fifo`.
    #[allow(dead_code)]
    pub fn register(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
    ) {
        self.register_with_fifo(pid, cli, prompt, cwd, log_file, None);
    }

    pub fn register_with_fifo(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
        fifo_file: Option<&str>,
    ) {
        self.register_full(pid, cli, prompt, cwd, log_file, fifo_file, None);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_full(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
        fifo_file: Option<&str>,
        permissions: Option<AgentPermissions>,
    ) {
        self.register_with_agent_id(
            pid,
            cli,
            prompt,
            cwd,
            log_file,
            fifo_file,
            permissions,
            None,
        );
    }

    /// `register_full`, but re-using `agent_id` when given instead of minting
    /// one. The wrapper's respawn loop re-registers the same pid on every
    /// iteration; passing the first iteration's id keeps the agent addressable
    /// by the same stable id across an in-place restart.
    #[allow(clippy::too_many_arguments)]
    pub fn register_with_agent_id(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
        fifo_file: Option<&str>,
        permissions: Option<AgentPermissions>,
        agent_id: Option<String>,
    ) {
        let record = PidRecord {
            mode: None,
            pid,
            cli: cli.to_string(),
            prompt: prompt.map(|s| s.to_string()),
            cwd: cwd.to_string(),
            log_file: log_file.map(|s| s.to_string()),
            fifo_file: fifo_file.map(|s| s.to_string()),
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: chrono::Utc::now().timestamp_millis(),
            // We are the wrapper; record our own pid and the parent agent's
            // wrapper pid we inherited via AGENT_YES_PID (None at the tree root).
            wrapper_pid: Some(std::process::id()),
            parent_pid: std::env::var("AGENT_YES_PID")
                .ok()
                .and_then(|s| s.parse::<u32>().ok()),
            agent_id: Some(agent_id.unwrap_or_else(new_agent_id)),
            title: None,
            permissions,
            codex_profile: self.profile.clone(),
            quota_wait: None,
        };
        // Hold the cross-runtime lock across the append so a concurrent rewrite
        // (another wrapper's clean_stale / a status update) can't clobber it.
        let _lock = acquire_lock(&self.path);
        if let Err(e) = self.append(&record) {
            warn!("PidStore: failed to register: {}", e);
        }
    }

    /// Register a native Rust NDJSON stream session (`mode: Some("stream")`).
    #[allow(clippy::too_many_arguments)]
    pub fn register_stream(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
        fifo_file: Option<&str>,
        permissions: Option<AgentPermissions>,
    ) {
        let record = PidRecord {
            mode: Some("stream".to_string()),
            pid,
            cli: cli.to_string(),
            prompt: prompt.map(|s| s.to_string()),
            cwd: cwd.to_string(),
            log_file: log_file.map(|s| s.to_string()),
            fifo_file: fifo_file.map(|s| s.to_string()),
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: chrono::Utc::now().timestamp_millis(),
            wrapper_pid: Some(std::process::id()),
            parent_pid: std::env::var("AGENT_YES_PID")
                .ok()
                .and_then(|s| s.parse::<u32>().ok()),
            agent_id: Some(new_agent_id()),
            title: None,
            permissions,
            codex_profile: self.profile.clone(),
            quota_wait: None,
        };
        let _lock = acquire_lock(&self.path);
        if let Err(e) = self.append(&record) {
            warn!("PidStore: failed to register stream session: {}", e);
        }
    }

    /// Promote an existing live session's transport mode (e.g. when runtime
    /// first-line NDJSON auto-sniffing detects JSON lines on a PTY agent).
    pub fn set_mode(&self, pid: u32, mode: &str) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            for r in &mut records {
                if r.pid == pid {
                    r.mode = Some(mode.to_string());
                }
            }
            self.write_all(&records)
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to set mode: {}", e);
        }
    }

    /// Update status for a stream session while preserving/restoring `mode: "stream"`
    /// even if a legacy registry writer dropped the field.
    pub fn update_stream_status(
        &self,
        pid: u32,
        status: &str,
        exit_code: Option<i32>,
        exit_reason: Option<&str>,
        log_file: Option<&str>,
    ) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            for r in &mut records {
                if r.pid == pid {
                    r.mode = Some("stream".to_string());
                    r.status = status.to_string();
                    r.exit_code = exit_code;
                    r.exit_reason = exit_reason.map(|s| s.to_string());
                    if status == "exited" {
                        r.unresponsive = false;
                        r.quota_wait = None;
                    }
                    if let Some(lf) = log_file {
                        r.log_file = Some(lf.to_string());
                    }
                }
            }
            self.write_all(&records)
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to update stream status: {}", e);
        }
    }

    /// Resolve the agent record for `pid`, preferring a `wrapper_pid` match (the
    /// AGENT_YES_PID a child inherits IS the parent's `wrapper_pid`) and falling
    /// back to the raw pid. Mirrors `resolveSender` in ts/subcommands.ts.
    pub fn find_agent(&self, pid: u32) -> Option<PidRecord> {
        let records = self.read_all().ok()?;
        records
            .iter()
            .rev()
            .find(|r| r.status != "exited" && r.wrapper_pid == Some(pid))
            .or_else(|| records.iter().rev().find(|r| r.pid == pid))
            .cloned()
    }

    pub fn update_status(
        &self,
        pid: u32,
        status: &str,
        exit_code: Option<i32>,
        exit_reason: Option<&str>,
        log_file: Option<&str>,
    ) {
        // Lock spans the whole read-modify-write so the rewrite is computed from,
        // and committed against, a snapshot no other writer can race with.
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            for r in &mut records {
                if r.pid == pid {
                    r.status = status.to_string();
                    r.exit_code = exit_code;
                    r.exit_reason = exit_reason.map(|s| s.to_string());
                    // A terminal status makes liveness moot — never leave a dead
                    // record flagged unresponsive.
                    if status == "exited" {
                        r.unresponsive = false;
                        r.quota_wait = None;
                    }
                    // Only repoint the log when given one (raw -> rendered on
                    // clean exit); otherwise keep the raw path recorded at start.
                    if let Some(lf) = log_file {
                        r.log_file = Some(lf.to_string());
                    }
                }
            }
            self.write_all(&records)
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to update status: {}", e);
        }
    }

    /// Update an adopted agent's record in place after a hot-upgrade `execve()`,
    /// preserving `agent_id`, `started_at`, `wrapper_pid`, and `parent_pid`
    /// without ever transitioning the row to `exited`.
    #[allow(clippy::too_many_arguments)]
    pub fn update_adopted(
        &self,
        pid: u32,
        cli: &str,
        prompt: Option<&str>,
        cwd: &str,
        log_file: Option<&str>,
        fifo_file: Option<&str>,
        agent_id: Option<String>,
        started_at: i64,
        parent_pid: Option<u32>,
    ) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            if let Some(existing) = records
                .iter_mut()
                .rev()
                .find(|r| r.status != "exited" && (r.wrapper_pid == Some(pid) || r.pid == pid))
            {
                existing.pid = pid;
                existing.wrapper_pid = Some(pid);
                existing.cli = cli.to_string();
                existing.cwd = cwd.to_string();
                if let Some(p) = prompt {
                    existing.prompt = Some(p.to_string());
                }
                if let Some(lf) = log_file {
                    existing.log_file = Some(lf.to_string());
                }
                if let Some(ff) = fifo_file {
                    existing.fifo_file = Some(ff.to_string());
                }
                if existing.agent_id.is_none() {
                    existing.agent_id = agent_id;
                }
                if existing.parent_pid.is_none() {
                    existing.parent_pid = parent_pid;
                }
                existing.started_at = started_at;
                existing.status = "active".to_string();
                existing.exit_code = None;
                existing.exit_reason = None;
                self.write_all(&records)
            } else {
                let record = PidRecord {
                    mode: None,
                    pid,
                    cli: cli.to_string(),
                    prompt: prompt.map(|s| s.to_string()),
                    cwd: cwd.to_string(),
                    log_file: log_file.map(|s| s.to_string()),
                    fifo_file: fifo_file.map(|s| s.to_string()),
                    status: "active".to_string(),
                    unresponsive: false,
                    exit_code: None,
                    exit_reason: None,
                    started_at,
                    wrapper_pid: Some(pid),
                    parent_pid,
                    agent_id: Some(agent_id.unwrap_or_else(new_agent_id)),
                    title: None,
                    permissions: None,
                    codex_profile: None,
                    quota_wait: None,
                };
                self.append(&record)
            }
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to update adopted record: {}", e);
        }
    }

    /// Update only an exact log reference; PID reuse must not repoint a newer run.
    pub fn repoint_log(&self, raw: &Path, rendered: &Path) {
        let Some(_lock) = acquire_lock(&self.path) else {
            return;
        };
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            let mut changed = false;
            for record in &mut records {
                if record.log_file.as_deref().map(Path::new) == Some(raw) {
                    record.log_file = Some(rendered.to_string_lossy().into_owned());
                    changed = true;
                }
            }
            if changed {
                self.write_all(&records)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            warn!("Could not repoint archived log: {}", e);
        }
    }

    pub fn update_profile(&self, pid: u32, alias: &str) {
        let _lock = acquire_lock(&self.path);
        if let Ok(mut records) = self.read_all() {
            if let Some(record) = records.iter_mut().find(|r| r.pid == pid) {
                record.codex_profile = Some(alias.to_owned());
                if let Err(e) = self.write_all(&records) {
                    warn!("Cannot update profile: {e}");
                }
            }
        }
    }

    /// Record the child CLI's latest terminal title. Callers (context.rs's
    /// maybe_flush_title) are change-gated and rate-limited, so this can take
    /// the full lock + rewrite without hurting the steady state. Skips the
    /// rewrite when the stored value already matches (a restart replays the
    /// same title).
    pub fn update_title(&self, pid: u32, title: &str) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            let mut changed = false;
            for r in &mut records {
                if r.pid == pid && r.title.as_deref() != Some(title) {
                    r.title = Some(title.to_string());
                    changed = true;
                }
            }
            if changed {
                self.write_all(&records)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to update title: {}", e);
        }
    }

    /// Set (or clear) the `unresponsive` flag for an agent. Edge-triggered by
    /// the supervisor — only called on a true transition — and it rewrites the
    /// registry only when the value actually changes, so the steady state costs
    /// no disk writes. Leaves `status` untouched.
    pub fn set_unresponsive(&self, pid: u32, unresponsive: bool) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            let mut changed = false;
            for r in &mut records {
                if r.pid == pid && r.unresponsive != unresponsive {
                    r.unresponsive = unresponsive;
                    changed = true;
                }
            }
            if changed {
                self.write_all(&records)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to set unresponsive: {}", e);
        }
    }

    /// Publish (Some) or clear (None) this agent's quota wait. Rewrites the
    /// registry only on a change. Leaves `status` untouched.
    pub fn set_quota_wait(&self, pid: u32, wait: Option<QuotaWaitRecord>) {
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let mut records = self.read_all()?;
            let mut changed = false;
            for r in &mut records {
                if r.pid == pid && r.quota_wait != wait {
                    r.quota_wait = wait.clone();
                    changed = true;
                }
            }
            if changed {
                self.write_all(&records)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to set quota wait: {}", e);
        }
    }

    /// Re-register agents that are RUNNING but have no registry record.
    ///
    /// `clean_stale` used to evict live agents on a bad `kill(pid, 0)` reading
    /// (see `keep_record`), and nothing re-registers after spawn — so those
    /// agents kept running and logging for days while absent from `ay ls`,
    /// unreachable by `ay send`, and invisible to the reaper. Fixing the
    /// eviction stops NEW losses; it cannot recover the ones already dropped.
    ///
    /// This recovers them. A `<pid>.raw.log` under a project's `.agent-yes/`
    /// whose pid is still alive, with no record in the registry, can only be an
    /// agent whose record was lost: the log is created by the wrapper at spawn,
    /// so its existence means the agent WAS registered once.
    ///
    /// Deliberately conservative — it only adds, never removes, and reconstructs
    /// just the fields the log path itself proves (pid, cwd, log_file). The
    /// prompt and cli are unknown at this point; `cli` is recorded as "unknown"
    /// rather than guessed, so a recovered row is visibly distinct from a
    /// natively registered one instead of silently wrong.
    pub fn recover_orphans(&self, dirs: &[PathBuf]) -> usize {
        let _lock = acquire_lock(&self.path);
        let known: std::collections::HashSet<u32> = match self.read_all() {
            Ok(rs) => rs.iter().map(|r| r.pid).collect(),
            Err(_) => return 0,
        };
        let mut found: Vec<PidRecord> = Vec::new();
        for dir in dirs {
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(pid) = crate::log_files::log_owner(&path) else {
                    continue;
                };
                if known.contains(&pid) || !is_process_alive(pid) {
                    continue;
                }
                // The log lives at <cwd>/.agent-yes/<pid>.raw.log, so the cwd is
                // its grandparent.
                let cwd = path
                    .parent()
                    .and_then(|p| p.parent())
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                if cwd.is_empty() {
                    continue;
                }
                let started_at = fs::metadata(&path)
                    .ok()
                    .and_then(|m| m.created().or_else(|_| m.modified()).ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
                // Built inline rather than through register_full: that stamps
                // OUR pid as wrapper_pid and OUR env as parent_pid, which would
                // be a lie about someone else's agent. Only what the log path
                // itself proves is filled in.
                found.push(PidRecord {
                    mode: None,
                    pid,
                    // Not guessable from the log path. "unknown" keeps a
                    // recovered row visibly distinct instead of silently wrong;
                    // the console renders it as the CLI name, so a wrong guess
                    // would be worse than an honest gap.
                    cli: "unknown".to_string(),
                    prompt: None,
                    cwd,
                    log_file: Some(path.to_string_lossy().to_string()),
                    fifo_file: None,
                    // Liveness was just proven by is_process_alive above; the
                    // usual active/idle refresh takes over from here.
                    status: "active".to_string(),
                    unresponsive: false,
                    exit_code: None,
                    exit_reason: None,
                    started_at,
                    // The real wrapper is whatever ppid this pid has; we are not
                    // it, and claiming otherwise would corrupt the agent tree.
                    wrapper_pid: None,
                    parent_pid: None,
                    agent_id: Some(new_agent_id()),
                    title: None,
                    permissions: None,
                    codex_profile: None,
                    quota_wait: None,
                });
            }
        }
        if found.is_empty() {
            return 0;
        }
        let n = found.len();
        let result = (|| -> Result<()> {
            let mut all = self.read_all()?;
            all.extend(found);
            self.write_all(&all)
        })();
        match result {
            Ok(()) => n,
            Err(e) => {
                warn!("PidStore: failed to recover orphans: {}", e);
                0
            }
        }
    }

    pub fn clean_stale(&self) {
        // Lock spans read..write_all: a truncating rewrite must not race an
        // append, or a freshly registered (still-running) agent gets dropped.
        let _lock = acquire_lock(&self.path);
        let result = (|| -> Result<()> {
            let records = self.read_all()?;
            // Match the global TypeScript index's 500-line compaction threshold.
            let original_len = records.len();
            let compact_history = original_len > 500;
            let mut seen = std::collections::HashSet::new();
            let mut retained: Vec<_> = records
                .into_iter()
                .rev()
                .filter(|r| seen.insert(r.pid))
                .filter(|r| {
                    if r.status == "exited" {
                        !compact_history || is_process_alive(r.pid)
                    } else {
                        keep_record(r)
                    }
                })
                .collect();
            if retained.len() == original_len {
                return Ok(());
            }
            retained.reverse();
            self.write_all(&retained)
        })();
        if let Err(e) = result {
            warn!("PidStore: failed to clean stale: {}", e);
        }
    }

    pub fn prune_old_logs(&self) {
        let result = (|| -> Result<usize> {
            let records = self.read_all()?;
            let now = chrono::Utc::now().timestamp_millis();
            let max_age_ms = log_retention_ms();
            let mut removed = 0;
            for r in records {
                let dead = r.status == "exited" || !is_process_alive(r.pid);
                let old = now.saturating_sub(r.started_at) > max_age_ms;
                if !dead || !old {
                    continue;
                }
                for path in log_siblings(r.log_file.as_deref()) {
                    match fs::remove_file(&path) {
                        Ok(()) => removed += 1,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => warn!("PidStore: failed to prune log {:?}: {}", path, e),
                    }
                }
            }
            Ok(removed)
        })();
        match result {
            Ok(removed) if removed > 0 => {
                tracing::debug!("PidStore: pruned {} stale log file(s)", removed);
            }
            Ok(_) => {}
            Err(e) => warn!("PidStore: failed to prune old logs: {}", e),
        }
    }

    fn append(&self, record: &PidRecord) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let line = serde_json::to_string(record)? + "\n";
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        file.write_all(line.as_bytes())?;
        Ok(())
    }

    /// Every known record, last-line-per-pid merged. `pub(crate)` so the
    /// init-msg wrapper can resolve "who spawned me" without a second reader.
    pub fn read_all(&self) -> Result<Vec<PidRecord>> {
        if !self.path.exists() {
            return Ok(vec![]);
        }
        let reader = std::io::BufReader::new(fs::File::open(&self.path)?);
        let mut records = vec![];
        for line in reader.lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<PidRecord>(&line) {
                Ok(r) => records.push(r),
                Err(e) => warn!(
                    "PidStore: skipping corrupt record ({}): {:?}",
                    e,
                    &line[..line.len().min(80)]
                ),
            }
        }
        Ok(records)
    }

    // Callers hold the registry lock across read_all..write_all. Writes go to a
    // temp file then rename (atomic) so a concurrent reader — notably the TS
    // `readGlobalPids`, which reads without taking the lock — never observes a
    // half-written file.
    fn write_all(&self, records: &[PidRecord]) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut content = String::new();
        for r in records {
            content.push_str(&serde_json::to_string(r)?);
            content.push('\n');
        }
        let tmp = with_suffix(&self.path, ".rs.tmp");
        fs::write(&tmp, content)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

/// As long as this is there, a signal that ends the program waits: a lock that is
/// left behind stops whoever writes next for ten seconds or more.
pub struct Undisturbed {
    #[cfg(unix)]
    before: libc::sigset_t,
}

#[cfg(unix)]
const ENDS: [i32; 3] = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP];

impl Undisturbed {
    pub fn now() -> Self {
        // SAFETY: both sets are of this function, and an empty one is all zeros.
        #[cfg(unix)]
        unsafe {
            let mut ends: libc::sigset_t = std::mem::zeroed();
            let mut before = std::mem::zeroed();
            for signal in ENDS {
                libc::sigaddset(&mut ends, signal);
            }
            libc::pthread_sigmask(libc::SIG_BLOCK, &ends, &mut before);
            Undisturbed { before }
        }
        #[cfg(not(unix))]
        Undisturbed {}
    }

    /// Whether one waits already, so that it is time to come to an end.
    pub fn is_overdue() -> bool {
        // SAFETY: the set is of this function, and an empty one is all zeros.
        #[cfg(unix)]
        unsafe {
            let mut waiting: libc::sigset_t = std::mem::zeroed();
            libc::sigpending(&mut waiting);
            let waits = |signal| libc::sigismember(&waiting, signal) == 1;
            ENDS.into_iter().any(waits)
        }
        #[cfg(not(unix))]
        false
    }
}

impl Drop for Undisturbed {
    fn drop(&mut self) {
        // SAFETY: what `now` got.
        #[cfg(unix)]
        unsafe {
            libc::pthread_sigmask(libc::SIG_SETMASK, &self.before, std::ptr::null_mut());
        }
    }
}

/// RAII guard for the registry lock. Releases (`rmdir`) on drop so every exit
/// path — including `?` early returns and panics — frees the lock.
pub struct RegistryLock {
    dir: PathBuf,
}

impl Drop for RegistryLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.dir);
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

fn lock_is_stale(dir: &Path) -> bool {
    let Ok(meta) = fs::metadata(dir) else {
        return false; // vanished — let the next mkdir decide
    };
    let Ok(mtime) = meta.modified() else {
        return false;
    };
    // A future mtime (clock skew) reads as a fresh, held lock — don't steal it.
    matches!(
        SystemTime::now().duration_since(mtime),
        Ok(age) if age > Duration::from_millis(LOCK_STALE_MS)
    )
}

/// Acquire the cross-runtime registry lock. Retries with capped backoff and
/// takes over a lock dir older than `LOCK_STALE_MS` (a crashed holder). Returns
/// `None` if it can't be acquired in time, or an abandoned one cannot be removed;
/// callers then proceed best-effort (matching the pre-lock behavior) rather than
/// dropping the write entirely.
pub fn acquire_lock(path: &Path) -> Option<RegistryLock> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let waits = (0..=LOCK_RETRIES).scan(LOCK_RETRY_MIN_MS, |next, _| {
        let wait = *next;
        *next = (wait * 2).min(LOCK_RETRY_MAX_MS);
        Some(wait)
    });
    let dir = with_suffix(path, ".lock");
    for wait in waits {
        match try_lock(&dir) {
            Ok(lock) => return Some(lock),
            Err(e) if is_taken(&e) => sleep(Duration::from_millis(wait)),
            Err(_) => return None,
        }
    }
    None
}

/// Whether `try_lock` failed because somebody else has the lock.
pub fn is_taken(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::AlreadyExists
}

/// Makes a directory that is a lock, as `proper-lockfile` does, also in the place
/// of an abandoned one.
pub fn try_lock(dir: &Path) -> std::io::Result<RegistryLock> {
    let make = || {
        let dir = dir.to_path_buf();
        fs::create_dir(&dir).map(|()| RegistryLock { dir })
    };
    let made = make();
    if !made.as_ref().is_err_and(is_taken) || !lock_is_stale(dir) {
        return made;
    }
    // Of two that both saw the abandoned lock, the later one would remove the new
    // lock of the other.
    #[cfg(unix)]
    let abandoned = fs::File::open(dir);
    #[cfg(unix)]
    if abandoned.as_ref().is_ok_and(|it| !is_first(it, dir)) {
        return made;
    }
    if lock_is_stale(dir) {
        let removed = fs::remove_dir(dir);
        // Unless somebody else was faster.
        if lock_is_stale(dir) {
            removed?;
        }
    }
    make()
}

/// Whether nobody else is about to replace the abandoned lock `dir`, or has done so.
/// So it is for as long as `opened` stays open.
#[cfg(unix)]
fn is_first(opened: &fs::File, dir: &Path) -> bool {
    use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
    let lock = libc::LOCK_EX | libc::LOCK_NB;
    // SAFETY: a descriptor that is open here. Where this kind of lock does not
    // work, it goes on without.
    let is_busy = unsafe { libc::flock(opened.as_raw_fd(), lock) } != 0
        && std::io::Error::last_os_error().kind() == std::io::ErrorKind::WouldBlock;
    // No other directory gets the number of one that is open.
    let id = |it: std::io::Result<fs::Metadata>| it.ok().map(|it| (it.dev(), it.ino()));
    !is_busy && id(opened.metadata()) == id(fs::metadata(dir))
}

fn store_path() -> PathBuf {
    crate::log_files::global_dir()
        .unwrap_or_else(|| PathBuf::from(".agent-yes"))
        .join("pids.jsonl")
}

/// CLIs that are interactive shells, never AI agents. Mirrors `SHELL_CLIS` in
/// ts/attributableAgent.ts.
pub const SHELL_CLIS: [&str; 7] = ["bash", "sh", "zsh", "fish", "cmd", "powershell", "pwsh"];

/// Whether a registry row with this `cli` can stand for the agent that sent a
/// message or spawned a child. A row recovered from a log file (`"unknown"`)
/// proves only that some pid is alive, and a shell lane is a person typing, so
/// neither is an agent to attribute to or to reply to: text from them is
/// delivered plain, as user input. Mirrors `isAttributableAgentCli` in
/// ts/attributableAgent.ts.
pub fn is_attributable_agent_cli(cli: &str) -> bool {
    let name = cli.trim();
    !name.is_empty() && name != "unknown" && !SHELL_CLIS.contains(&name)
}

/// True when `body` is a slash command (`/foo`). Such a body must stay on line 1
/// to be recognized by the CLI, so it is never wrapped. Mirrors `isSlashCommand`
/// in ts/ayMsg.ts.
fn is_slash_command(body: &str) -> bool {
    let mut chars = body.chars();
    chars.next() == Some('/') && matches!(chars.next(), Some(c) if c.is_ascii_alphabetic())
}

/// Render the `<ay-msg …>` envelope around `body` for a parent identified by
/// (`cli`, `identity`, `reply_target`, `at`). Byte-for-byte the shape `buildEnvelope`
/// in ts/subcommands.ts produces for a plain local send (no attribution
/// suffix, no `via remote`), so a receiver sees ONE envelope grammar whichever
/// runtime spawned it or sent to it. Pure, so the layout is unit-testable.
pub fn render_spawn_envelope(
    nonce: &str,
    cli: &str,
    identity: &str,
    reply_target: &str,
    at: &str,
    body: &str,
) -> String {
    let from = xml_attribute(&format!("{cli} {identity}"));
    let at = xml_attribute(at);
    let reply = xml_attribute(&format!("ay send {reply_target} \"...\"")).replace("&quot;", "\"");
    let body = xml_text(body);
    assert!(
        nonce.len() == 8 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid envelope id"
    );
    format!(
        "<ay-msg-{nonce} from=\"{from}\" t=\"{at}\" reply='{reply}'>\n{body}\n</ay-msg-{nonce}>"
    )
}

/// An attribute value for the given quote character, the way TS `xmlAttribute`
/// (ts/envelopeXml.ts) writes it: only the quote that delimits the attribute is
/// escaped, so `from="…"` keeps a `'` and `remark='…'` keeps a `"` as written.
fn xml_attribute_quoted(value: &str, quote: char) -> String {
    xml_text(value)
        .replace(quote, if quote == '"' { "&quot;" } else { "&apos;" })
        .replace('\r', "&#13;")
        .replace('\n', "&#10;")
        .replace('\t', "&#9;")
}

/// The `<ay-msg …>` envelope around text that was piped into `ay`: sender
/// `shell <identity>`, UTC timestamp `t`, no reply route (`reply=''`: there is
/// nobody to answer), and a `remark` saying where the text came from.
/// Byte-identical to what TS `buildEnvelope` produces for that sender (golden
/// cases in tests/fixtures/pipe-input/envelope.json): a body without a line
/// break is written inline, any other body sits on its own lines. The nonce is
/// the caller's, minted after the body is final so the body cannot contain it.
pub fn render_stdin_envelope(
    nonce: &str,
    identity: &str,
    at: &str,
    remark: &str,
    body: &str,
) -> String {
    assert!(
        nonce.len() == 8 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid envelope id"
    );
    let from = xml_attribute_quoted(&format!("shell {identity}"), '"');
    let at = xml_attribute_quoted(at, '"');
    let remark = xml_attribute_quoted(remark, '\'');
    let nl = if body.contains(['\r', '\n']) {
        "\n"
    } else {
        ""
    };
    let body = xml_text(body);
    format!(
        "<ay-msg-{nonce} from=\"{from}\" t=\"{at}\" reply='' remark='{remark}'>{nl}{body}{nl}</ay-msg-{nonce}>"
    )
}

pub fn xml_text(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if (c < '\u{20}' && !matches!(c, '\t' | '\n' | '\r'))
                || matches!(c, '\u{fffe}' | '\u{ffff}')
            {
                '\u{fffd}'
            } else {
                c
            }
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn xml_attribute(value: &str) -> String {
    xml_text(value)
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
        .replace('\r', "&#13;")
        .replace('\n', "&#10;")
        .replace('\t', "&#9;")
}

/// Wrap `body` in the nonce-tagged `<ay-msg …>` provenance envelope used for
/// trusted agent-to-agent messages, when this process was spawned BY another
/// agent (AGENT_YES_PID points at the parent's `wrapper_pid`). Mirrors the wrap
/// `ay send` applies (ts/subcommands.ts cmdSend), so a child's *bootstrap
/// prompt* gets the same forgery-proof attribution a follow-up `ay send` would —
/// the recipient LLM can trust the block's boundaries because the nonce is
/// minted here, after the body was authored, so text inside the body can't
/// forge a matching open/close marker. The spawn path previously handed the raw
/// prompt over unmarked, leaving the one message a child most needs to
/// authenticate (it bootstraps the child's entire threat model for the parent)
/// with no provenance at all.
///
/// Returns `body` unchanged when there is no parent agent (a human-launched,
/// top-level agent has no AGENT_YES_PID; a stale one names no live record; one
/// naming a row that is no agent, see [`is_attributable_agent_cli`]) or when
/// `body` is a slash command.
pub fn wrap_spawn_prompt(body: &str) -> String {
    if is_slash_command(body) {
        return body.to_string();
    }
    let Some(env_pid) = std::env::var("AGENT_YES_PID")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
    else {
        return body.to_string();
    };
    // Only a real agent gets the envelope: a recovered `unknown` row or a shell
    // lane under AGENT_YES_PID is a human terminal, whose prompt must reach the
    // agent as plain user input with no reply route.
    let Some(parent) = PidStore::new()
        .find_agent(env_pid)
        .filter(|p| is_attributable_agent_cli(&p.cli))
    else {
        return body.to_string();
    };
    let nonce = {
        use rand::RngCore;
        let mut b = [0u8; 4];
        rand::thread_rng().fill_bytes(&mut b);
        hex::encode(b)
    };
    // The same standardized identity `ay send` puts in its header
    // (<user>@<host>:<cwd>:<branch>#<pid>), so the two are indistinguishable to
    // the receiver. The reply target is the parent's stable agent id when it has
    // one (survives its restarts), else its pid.
    let identity = crate::identity::format_identity(&crate::identity::IdentityParts {
        cwd: &parent.cwd,
        pid: parent.pid,
        ..Default::default()
    });
    let reply_target = parent
        .agent_id
        .clone()
        .unwrap_or_else(|| parent.pid.to_string());
    let at = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    render_spawn_envelope(&nonce, &parent.cli, &identity, &reply_target, &at, body)
}

fn log_retention_ms() -> i64 {
    let days = std::env::var("AGENT_YES_LOG_RETENTION_DAYS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|d| *d > 0)
        .unwrap_or(DEFAULT_LOG_RETENTION_DAYS);
    days * 24 * 60 * 60 * 1000
}

fn log_siblings(log_file: Option<&str>) -> Vec<PathBuf> {
    let Some(log_file) = log_file else {
        return vec![];
    };
    let path = Path::new(log_file);
    let s = path.to_string_lossy();
    let base = s
        .strip_suffix(".raw.log")
        .or_else(|| s.strip_suffix(".log"))
        .unwrap_or(&s);
    vec![
        PathBuf::from(format!("{base}.raw.log")),
        PathBuf::from(format!("{base}.raw.log.gz")),
        PathBuf::from(format!("{base}.log")),
        PathBuf::from(format!("{base}.lines.log")),
        PathBuf::from(format!("{base}.debug.log")),
    ]
}

/// How recently a raw log must have been written for its agent to count as
/// alive regardless of the pid probe. Comfortably longer than any single CLI's
/// quiet period between renders, and far shorter than the days-long survival
/// this guard is meant to prevent.
const LOG_ACTIVITY_GRACE_MS: i64 = 5 * 60 * 1000;

/// Is this record's raw log still being written?
///
/// A file that grew within the grace window proves SOMETHING holds the writing
/// end, which is stronger evidence of life than `kill(pid, 0)` returning an
/// error — see `keep_record`. Absent/unreadable log: no opinion (false), so the
/// pid probe decides alone and behaviour is unchanged for records without logs.
fn log_recently_written(r: &PidRecord, now_ms: i64) -> bool {
    let Some(path) = r.log_file.as_deref() else {
        return false;
    };
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(mtime) = meta.modified() else {
        return false;
    };
    let Ok(age) = mtime.duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    let mtime_ms = age.as_millis() as i64;
    // A future mtime (clock skew) must read as "recent", never as "ancient".
    now_ms.saturating_sub(mtime_ms) < LOG_ACTIVITY_GRACE_MS
}

/// Should `clean_stale` keep this record?
///
/// The eviction test used to be `status != "exited" && is_process_alive(pid)`,
/// and it runs as a TRUNCATING rewrite of the shared registry on every agent
/// startup — so one starting agent adjudicates every other agent's existence.
///
/// `is_process_alive` treats `EPERM` as alive (the process exists even if we
/// lack permission to signal it), but a transient probe failure or unreadable
/// handle on a loaded box can still report "dead". One such reading used to
/// permanently unregister a LIVE agent, because nothing re-registers after
/// spawn — observed as agents that kept running and logging for days while
/// absent from `ay ls`, unreachable by `ay send`, and invisible to the reaper.
///
/// A still-growing raw log vetoes eviction of a non-exited record. Explicit exit
/// history is handled separately during compaction.
fn keep_record(r: &PidRecord) -> bool {
    if is_process_alive(r.pid) {
        return true;
    }
    log_recently_written(r, chrono::Utc::now().timestamp_millis())
}

/// Interpret a POSIX `kill(pid, 0)` return value and `errno`.
///
/// `0` means the process exists and can be signaled; `-1` with `EPERM` means
/// the process exists but the caller lacks permission to signal it (e.g. inside
/// a macOS Seatbelt sandbox or across user boundaries); `ESRCH` and any other
/// error mean the process is gone or unconfirmed.
#[cfg(unix)]
fn kill_zero_is_alive(rc: libc::c_int, errno: Option<i32>) -> bool {
    rc == 0 || errno == Some(libc::EPERM)
}

const WIN_ERROR_ACCESS_DENIED: u32 = 5;

/// Interpret a Windows `OpenProcess` failure code: `ERROR_ACCESS_DENIED` means
/// the process exists but cannot be opened by this token; `ERROR_INVALID_PARAMETER`
/// (87) means no such process.
#[cfg_attr(not(windows), allow(dead_code))]
fn open_process_failure_is_alive(last_error: u32) -> bool {
    last_error == WIN_ERROR_ACCESS_DENIED
}

pub fn is_process_alive(pid: u32) -> bool {
    // pid 0 is no single process (on Unix `kill(0, 0)` asks about our own
    // group, which always "exists"); a u32 above i32::MAX would wrap negative.
    #[cfg(unix)]
    {
        let Some(pid) = libc::pid_t::try_from(pid).ok().filter(|p| *p > 0) else {
            return false;
        };
        // SAFETY: signal 0 probes existence without delivering a signal;
        // `pid > 0` names a single process, never our process group or all pids.
        let rc = unsafe { libc::kill(pid, 0) };
        let errno = if rc == 0 {
            None
        } else {
            std::io::Error::last_os_error().raw_os_error()
        };
        kill_zero_is_alive(rc, errno)
    }
    #[cfg(windows)]
    unsafe {
        if pid == 0 {
            return false;
        }
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, FALSE, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // `PROCESS_QUERY_LIMITED_INFORMATION` is the smallest access right
        // that lets `GetExitCodeProcess` succeed and works against processes
        // we don't own (anything in `pids.jsonl` may have been spawned by
        // any account on the box). If `OpenProcess` fails with
        // `ERROR_ACCESS_DENIED`, the process exists; `ERROR_INVALID_PARAMETER`
        // means no such process.
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if h.is_null() {
            return open_process_failure_is_alive(GetLastError());
        }
        // The pid handle may belong to a process that already exited but is
        // still in the kernel table; STILL_ACTIVE distinguishes the two.
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut exit_code);
        CloseHandle(h);
        ok != FALSE && exit_code == STILL_ACTIVE as u32
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        true // conservative: assume alive on unsupported platforms
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pid_that_names_no_single_process_is_not_alive() {
        assert!(!is_process_alive(0));
        assert!(!is_process_alive(u32::MAX));
        #[cfg(unix)]
        assert!(!is_process_alive(1 << 31));
        assert!(is_process_alive(std::process::id()));
    }

    #[cfg(unix)]
    #[test]
    fn kill_zero_treats_ok_and_eperm_as_alive_and_esrch_as_dead() {
        assert!(kill_zero_is_alive(0, None));
        assert!(kill_zero_is_alive(0, Some(libc::ESRCH)));
        assert!(kill_zero_is_alive(-1, Some(libc::EPERM)));
        assert!(!kill_zero_is_alive(-1, Some(libc::ESRCH)));
        assert!(!kill_zero_is_alive(-1, Some(libc::EINVAL)));
        assert!(!kill_zero_is_alive(-1, None));
    }

    #[test]
    fn windows_open_process_failure_treats_access_denied_as_alive() {
        assert!(open_process_failure_is_alive(WIN_ERROR_ACCESS_DENIED));
        assert!(!open_process_failure_is_alive(87)); // ERROR_INVALID_PARAMETER
        assert!(!open_process_failure_is_alive(0));
    }

    #[test]
    fn test_new_agent_id_adopts_injected_env() {
        // A valid AGENT_YES_AGENT_ID (6..=32 hex) is adopted verbatim (lowercased);
        // anything else falls back to a freshly-minted 12-hex id. Env is process-
        // global, so set/clear tightly around the calls.
        std::env::set_var("AGENT_YES_AGENT_ID", "DEADBEEF0001");
        assert_eq!(new_agent_id(), "deadbeef0001");
        std::env::set_var("AGENT_YES_AGENT_ID", "not-hex!!");
        let minted = new_agent_id();
        assert_eq!(minted.len(), 12);
        assert!(minted.bytes().all(|b| b.is_ascii_hexdigit()));
        std::env::remove_var("AGENT_YES_AGENT_ID");
        let fresh = new_agent_id();
        assert_eq!(fresh.len(), 12);
        assert!(fresh.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn test_register_and_read_all() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(1234, "claude", Some("hello"), "/tmp", Some("/tmp/log"));
        let records = store.read_all().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].pid, 1234);
        assert_eq!(records[0].cli, "claude");
        assert_eq!(records[0].prompt, Some("hello".into()));
        assert_eq!(records[0].cwd, "/tmp");
        assert_eq!(records[0].status, "active");
    }

    #[test]
    fn test_register_mints_agent_id() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(1234, "claude", None, "/tmp", None);
        store.register(5678, "codex", None, "/tmp", None);
        let records = store.read_all().unwrap();
        let id0 = records[0].agent_id.as_deref().unwrap();
        let id1 = records[1].agent_id.as_deref().unwrap();
        // 12 hex chars, and distinct per registration.
        assert_eq!(id0.len(), 12);
        assert!(id0.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(id0, id1);
    }

    #[test]
    fn test_register_with_agent_id_keeps_the_given_id() {
        // The respawn loop re-registers the same wrapper pid; an in-place
        // restart must come back under the same stable id.
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register_with_agent_id(
            1111,
            "claude",
            None,
            "/repo/alpha",
            None,
            None,
            None,
            Some("abc123def456".to_string()),
        );
        let records = store.read_all().unwrap();
        assert_eq!(records[0].agent_id.as_deref(), Some("abc123def456"));
    }

    #[test]
    fn test_register_multiple() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(100, "claude", None, "/a", None);
        store.register(200, "codex", Some("test"), "/b", None);
        let records = store.read_all().unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].pid, 100);
        assert_eq!(records[1].pid, 200);
    }

    #[test]
    fn test_update_status() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(42, "claude", None, "/tmp", None);
        store.update_status(42, "exited", Some(0), Some("done"), None);
        let records = store.read_all().unwrap();
        assert_eq!(records[0].status, "exited");
        assert_eq!(records[0].exit_code, Some(0));
        assert_eq!(records[0].exit_reason, Some("done".into()));
    }

    /// The regression this guard exists for: a LIVE agent whose pid probe says
    /// "dead" (EPERM, or a transient failure on a loaded box) used to be
    /// evicted permanently, because nothing re-registers an agent after spawn.
    /// A raw log that is still being written vetoes that.
    #[test]
    fn test_clean_stale_keeps_an_unprobeable_pid_whose_log_is_live() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("999999.raw.log");
        std::fs::write(&log, b"still rendering").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(
            999999, // not a live pid — stands in for an unprobeable one
            "claude",
            None,
            "/repo/alpha",
            Some(log.to_str().unwrap()),
        );
        // Sweep repeatedly: every agent startup runs one, and a single bad
        // reading used to be enough to unregister the agent forever.
        for _ in 0..25 {
            store.clean_stale();
        }
        let records = store.read_all().unwrap();
        assert_eq!(records.len(), 1, "a live log must veto eviction");
        assert_eq!(records[0].pid, 999999);
    }

    #[test]
    fn test_clean_stale_still_evicts_when_the_log_went_quiet() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("999999.raw.log");
        std::fs::write(&log, b"old output").unwrap();
        // Backdate well past the grace window: a dead pid AND a cold log is the
        // case the sweep is actually for.
        let old = std::time::SystemTime::now()
            - std::time::Duration::from_millis(LOG_ACTIVITY_GRACE_MS as u64 * 2);
        std::fs::File::options()
            .write(true)
            .open(&log)
            .unwrap()
            .set_modified(old)
            .unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(
            999999,
            "claude",
            None,
            "/repo/alpha",
            Some(log.to_str().unwrap()),
        );
        store.clean_stale();
        assert!(store.read_all().unwrap().is_empty());
    }

    #[test]
    fn test_clean_stale_retains_exit_history() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("1.raw.log");
        std::fs::write(&log, b"fresh").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(
            std::process::id(),
            "claude",
            None,
            "/repo/alpha",
            Some(log.to_str().unwrap()),
        );
        store.update_status(std::process::id(), "exited", Some(0), Some("done"), None);
        store.clean_stale();
        let history = store.read_all().unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].status, "exited");
        assert_eq!(history[0].exit_code, Some(0));
    }

    #[test]
    fn registry_compaction_uses_the_latest_row_for_each_pid() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(999999, "example", None, "/repo", None);
        let mut rows = store.read_all().unwrap();
        let mut exited = rows[0].clone();
        exited.status = "exited".into();
        exited.exit_code = Some(7);
        rows.push(exited);
        store.write_all(&rows).unwrap();
        store.clean_stale();
        let kept = store.read_all().unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].exit_code, Some(7));
        store.write_all(&vec![kept[0].clone(); 501]).unwrap();
        store.clean_stale();
        assert!(store.read_all().unwrap().is_empty());
    }

    #[test]
    fn test_clean_stale_missing_log_falls_back_to_the_pid_probe() {
        // No log path, or a path that does not exist: no opinion, so the probe
        // decides alone and prior behaviour is unchanged.
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(999999, "claude", None, "/repo/alpha", None);
        store.register(
            999998,
            "claude",
            None,
            "/repo/alpha",
            Some(dir.path().join("nope.raw.log").to_str().unwrap()),
        );
        store.register(std::process::id(), "claude", None, "/repo/alpha", None);
        store.clean_stale();
        let records = store.read_all().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].pid, std::process::id());
    }

    #[test]
    fn test_recover_orphans_readopts_a_running_agent_with_no_record() {
        // The exact field shape: a live pid, a <pid>.raw.log under a project's
        // .agent-yes/, and nothing in the registry.
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("repo-alpha").join(".agent-yes");
        std::fs::create_dir_all(&proj).unwrap();
        let me = std::process::id();
        std::fs::write(proj.join(format!("{me}.raw.log")), b"live output").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        assert_eq!(store.recover_orphans(&[proj.clone()]), 1);
        let recs = store.read_all().unwrap();
        assert_eq!(recs.len(), 1);
        assert_eq!(recs[0].pid, me);
        // cwd is the log's GRANDparent, not the .agent-yes dir itself.
        assert!(recs[0].cwd.ends_with("repo-alpha"), "{}", recs[0].cwd);
        assert_eq!(recs[0].cli, "unknown");
        // Never claim to be the wrapper of someone else's agent.
        assert_eq!(recs[0].wrapper_pid, None);
        assert_eq!(recs[0].parent_pid, None);
    }

    #[test]
    fn test_recover_orphans_ignores_dead_pids_and_known_records() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("repo-alpha").join(".agent-yes");
        std::fs::create_dir_all(&proj).unwrap();
        let me = std::process::id();
        // Dead pid: its log is leftover, not an orphaned record.
        std::fs::write(proj.join("999999.raw.log"), b"old").unwrap();
        // Live pid that IS already registered: must not be duplicated.
        std::fs::write(proj.join(format!("{me}.raw.log")), b"live").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(me, "claude", None, "/repo/alpha", None);
        assert_eq!(store.recover_orphans(&[proj]), 0);
        assert_eq!(store.read_all().unwrap().len(), 1);
    }

    #[test]
    fn test_recover_orphans_is_idempotent_and_only_adds() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("repo-alpha").join(".agent-yes");
        std::fs::create_dir_all(&proj).unwrap();
        let me = std::process::id();
        std::fs::write(proj.join(format!("{me}.raw.log")), b"live").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        // A pre-existing UNRELATED record must survive the recovery write.
        store.register(4242, "codex", None, "/repo/beta", None);
        assert_eq!(store.recover_orphans(&[proj.clone()]), 1);
        // Second sweep finds nothing new — the pid is now known.
        assert_eq!(store.recover_orphans(&[proj]), 0);
        let recs = store.read_all().unwrap();
        assert_eq!(recs.len(), 2);
        assert!(recs.iter().any(|r| r.pid == 4242), "existing record kept");
    }

    #[test]
    fn test_recover_orphans_skips_junk_filenames_and_missing_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let proj = dir.path().join("repo-alpha").join(".agent-yes");
        std::fs::create_dir_all(&proj).unwrap();
        std::fs::write(proj.join("notes.jsonl"), b"x").unwrap();
        std::fs::write(proj.join("not-a-pid.raw.log"), b"x").unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        let missing = dir.path().join("gone");
        assert_eq!(store.recover_orphans(&[proj, missing]), 0);
        assert!(store.read_all().unwrap().is_empty());
    }

    #[test]
    fn test_clean_stale_removes_dead() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        // PID 999999 almost certainly doesn't exist
        store.register(999999, "claude", None, "/tmp", None);
        store.clean_stale();
        let records = store.read_all().unwrap();
        assert!(records.is_empty());
    }

    #[test]
    fn test_read_all_empty_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        let records = store.read_all().unwrap();
        assert!(records.is_empty());
    }

    #[test]
    fn test_read_all_skips_corrupt_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pids.jsonl");
        std::fs::write(&path, "not json\n").unwrap();
        let store = PidStore::with_path(path);
        let records = store.read_all().unwrap();
        assert!(records.is_empty());
    }

    #[test]
    fn test_is_process_alive_self() {
        assert!(is_process_alive(std::process::id()));
    }

    #[test]
    fn test_is_process_alive_dead() {
        assert!(!is_process_alive(999999));
    }

    #[test]
    fn test_new_default_path() {
        let store = PidStore::new();
        assert!(store.path.ends_with("pids.jsonl"));
    }

    #[test]
    fn test_write_all_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        let records = vec![PidRecord {
            mode: None,
            pid: 1,
            cli: "claude".into(),
            prompt: None,
            cwd: "/tmp".into(),
            log_file: None,
            fifo_file: None,
            status: "active".into(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: 0,
            wrapper_pid: None,
            parent_pid: None,
            agent_id: None,
            title: None,
            permissions: None,
            codex_profile: None,
            quota_wait: None,
        }];
        store.write_all(&records).unwrap();
        let loaded = store.read_all().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].pid, 1);
    }

    #[test]
    fn test_prune_old_logs_removes_dead_old_log_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        let base = dir.path().join("1234");
        let raw = PathBuf::from(format!("{}.raw.log", base.display()));
        let rendered = PathBuf::from(format!("{}.log", base.display()));
        let lines = PathBuf::from(format!("{}.lines.log", base.display()));
        std::fs::write(&raw, "raw").unwrap();
        std::fs::write(&rendered, "rendered").unwrap();
        std::fs::write(&lines, "lines").unwrap();

        let old_started_at = chrono::Utc::now().timestamp_millis()
            - (DEFAULT_LOG_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000;
        store
            .write_all(&[PidRecord {
                mode: None,
                pid: 999999,
                cli: "claude".into(),
                prompt: None,
                cwd: "/tmp".into(),
                log_file: Some(raw.to_string_lossy().to_string()),
                fifo_file: None,
                status: "exited".into(),
                unresponsive: false,
                exit_code: Some(0),
                exit_reason: Some("completed".into()),
                started_at: old_started_at,
                wrapper_pid: None,
                parent_pid: None,
                agent_id: None,
                title: None,
                permissions: None,
                codex_profile: None,
                quota_wait: None,
            }])
            .unwrap();

        store.prune_old_logs();

        assert!(!raw.exists());
        assert!(!rendered.exists());
        assert!(!lines.exists());
    }

    #[test]
    fn test_lock_acquire_releases_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pids.jsonl");
        let lock_dir = with_suffix(&path, ".lock");
        {
            let g = acquire_lock(&path);
            assert!(g.is_some(), "lock should be acquired");
            assert!(lock_dir.exists(), "lock dir present while held");
        }
        assert!(!lock_dir.exists(), "lock dir removed on guard drop");
        // Re-acquirable after release.
        assert!(acquire_lock(&path).is_some());
    }

    #[test]
    fn test_clean_stale_keeps_live_record() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        // Our own pid is alive; a bogus one is not. Only the dead one is evicted.
        store.register(std::process::id(), "claude", None, "/tmp", None);
        store.register(999999, "claude", None, "/tmp", None);
        store.clean_stale();
        let records = store.read_all().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].pid, std::process::id());
    }

    #[test]
    fn test_write_all_leaves_no_tmp() {
        let dir = tempfile::tempdir().unwrap();
        let store = PidStore::with_path(dir.path().join("pids.jsonl"));
        store.register(7, "claude", None, "/tmp", None);
        store.update_status(7, "idle", None, None, None);
        assert!(
            !with_suffix(&store.path, ".rs.tmp").exists(),
            "atomic rename must not leave the temp file behind"
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_lock_stale_takeover() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pids.jsonl");
        let lock_dir = with_suffix(&path, ".lock");
        // Simulate a crashed holder: a leftover lock dir backdated past the stale
        // window. acquire_lock must steal it rather than spin until it gives up.
        std::fs::create_dir_all(&lock_dir).unwrap();
        let secs = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            - (LOCK_STALE_MS / 1000 + 5);
        let tv = libc::timeval {
            tv_sec: secs as libc::time_t,
            tv_usec: 0,
        };
        let times = [tv, tv];
        let c = CString::new(lock_dir.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c` is NUL-terminated and `times` holds 2 initialized timevals.
        unsafe {
            libc::utimes(c.as_ptr(), times.as_ptr());
        }
        assert!(
            lock_is_stale(&lock_dir),
            "backdated lock should read as stale"
        );
        assert!(
            acquire_lock(&path).is_some(),
            "stale lock must be taken over"
        );
    }

    #[cfg(unix)]
    fn abandoned(lock: &Path) {
        fs::create_dir(lock).unwrap();
        make_old(lock);
    }

    #[cfg(unix)]
    fn make_old(lock: &Path) {
        let long_ago = SystemTime::now() - Duration::from_secs(3600);
        let opened = fs::File::open(lock).unwrap();
        opened.set_modified(long_ago).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn another_abandoned_lock_in_its_place_is_not_the_same() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.lock");
        abandoned(&path);
        let opened = fs::File::open(&path).unwrap();
        assert!(is_first(&opened, &path));
        fs::remove_dir(&path).unwrap();
        assert!(!is_first(&opened, &path));
        abandoned(&path);
        assert!(!is_first(&opened, &path));
    }

    #[cfg(unix)]
    #[test]
    fn an_abandoned_lock_is_taken_over_though_a_script_has_locked_the_directory() {
        use std::os::fd::AsRawFd;
        // `flock .agent-yes ay todo ...`
        let dir = tempfile::tempdir().unwrap();
        let script = fs::File::open(dir.path()).unwrap();
        // SAFETY: a descriptor that is open here.
        assert_eq!(unsafe { libc::flock(script.as_raw_fd(), libc::LOCK_EX) }, 0);
        let path = dir.path().join("a.lock");
        abandoned(&path);
        let (send, taken) = std::sync::mpsc::channel();
        std::thread::spawn(move || send.send(try_lock(&path).is_ok()));
        assert_eq!(taken.recv_timeout(Duration::from_secs(10)), Ok(true));
    }

    #[cfg(unix)]
    #[test]
    fn an_abandoned_lock_that_cannot_be_removed_is_not_waited_for() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pids.jsonl");
        let lock = with_suffix(&path, ".lock");
        fs::create_dir(&lock).unwrap();
        fs::write(lock.join("a file"), "").unwrap();
        make_old(&lock);
        let start = std::time::Instant::now();
        assert!(acquire_lock(&path).is_none());
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[cfg(unix)]
    #[test]
    fn only_one_takes_over_an_abandoned_lock() {
        let dir = tempfile::tempdir().unwrap();
        for round in 0..100 {
            let path = dir.path().join(format!("{round}.lock"));
            abandoned(&path);

            let start = std::sync::Barrier::new(6);
            let take = || {
                start.wait();
                try_lock(&path).ok()
            };
            let locks: Vec<_> = std::thread::scope(|scope| {
                let all: Vec<_> = (0..6).map(|_| scope.spawn(take)).collect();
                all.into_iter().map(|one| one.join().unwrap()).collect()
            });
            assert_eq!(locks.iter().flatten().count(), 1, "in round {round}");
        }
    }

    #[test]
    fn slash_commands_are_never_wrapped() {
        assert!(is_slash_command("/compact"));
        assert!(is_slash_command("/exit now"));
        assert!(!is_slash_command("/ not a command"));
        assert!(!is_slash_command("//comment"));
        assert!(!is_slash_command("fix the build"));
    }

    #[test]
    fn spawn_envelope_matches_the_ay_send_shape() {
        let out = render_spawn_envelope(
            "0a1b2c3d",
            "claude",
            "alice@box:~/repo/alpha:main#1111",
            "ab12cd34ef56",
            "2026-01-02T03:04:05Z",
            "build the thing",
        );
        assert_eq!(
            out,
            "<ay-msg-0a1b2c3d from=\"claude alice@box:~/repo/alpha:main#1111\" t=\"2026-01-02T03:04:05Z\" reply='ay send ab12cd34ef56 \"...\"'>\n\
             build the thing\n\
             </ay-msg-0a1b2c3d>"
        );
    }

    #[test]
    fn spawn_envelope_escapes_timestamp_attribute() {
        let out = render_spawn_envelope(
            "0a1b2c3d",
            "claude",
            "alice@box:~/repo/alpha:main#1111",
            "ab12cd34ef56",
            "a&\"b",
            "hi",
        );
        assert!(out.contains(" t=\"a&amp;&quot;b\" "));
    }

    #[test]
    fn a_top_level_agent_gets_its_prompt_back_untouched() {
        // No AGENT_YES_PID in the environment → no parent → no envelope. Serialized
        // with the other env-touching tests via the shared lock.
        let _g = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var_os("AGENT_YES_PID");
        std::env::remove_var("AGENT_YES_PID");
        let out = wrap_spawn_prompt("hello");
        if let Some(v) = prev {
            std::env::set_var("AGENT_YES_PID", v);
        }
        assert_eq!(out, "hello");
    }
    #[test]
    fn attributable_agent_cli_excludes_unknown_and_shells() {
        for cli in ["claude", "codex", "gemini"] {
            assert!(is_attributable_agent_cli(cli), "{cli}");
        }
        for cli in ["unknown", " unknown ", "", "bash", "zsh", "pwsh"] {
            assert!(!is_attributable_agent_cli(cli), "{cli:?}");
        }
    }

    /// A launch whose AGENT_YES_PID names a row recovered from a log file
    /// (cli "unknown") or a shell lane is a human's launch: its prompt must reach
    /// the agent as plain user input, not as an `<ay-msg …>` with a reply route.
    /// A real agent parent still gets the envelope.
    #[test]
    fn spawn_prompt_is_wrapped_only_for_a_real_agent_parent() {
        let _g = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev_home = std::env::var_os("AGENT_YES_HOME");
        let prev_pid = std::env::var_os("AGENT_YES_PID");
        std::env::set_var("AGENT_YES_HOME", dir.path());
        let line = |pid: u32, cli: &str| {
            format!(
                "{{\"pid\":{pid},\"cli\":\"{cli}\",\"prompt\":null,\"cwd\":\"/repo/alpha\",\"log_file\":null,\"status\":\"active\",\"exit_code\":null,\"exit_reason\":null,\"started_at\":1,\"agent_id\":\"ab12cd34ef56\"}}\n"
            )
        };
        fs::write(
            dir.path().join("pids.jsonl"),
            line(1111, "unknown") + &line(2222, "bash") + &line(3333, "claude"),
        )
        .unwrap();
        let wrap = |pid: &str| {
            std::env::set_var("AGENT_YES_PID", pid);
            wrap_spawn_prompt("Remember the code word ZEBRA42.")
        };
        let unknown = wrap("1111");
        let shell = wrap("2222");
        let agent = wrap("3333");
        match prev_home {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
        match prev_pid {
            Some(v) => std::env::set_var("AGENT_YES_PID", v),
            None => std::env::remove_var("AGENT_YES_PID"),
        }
        assert_eq!(unknown, "Remember the code word ZEBRA42.");
        assert_eq!(shell, "Remember the code word ZEBRA42.");
        assert!(agent.starts_with("<ay-msg-"), "{agent}");
        assert!(agent.contains("reply='ay send ab12cd34ef56"), "{agent}");
    }

    #[test]
    fn stream_mode_survives_registry_rewrite() {
        let record: PidRecord = serde_json::from_value(serde_json::json!({
            "pid": 1111, "cli": "claude", "prompt": null, "cwd": "/repo/alpha",
            "log_file": null, "status": "active", "exit_code": null,
            "exit_reason": null, "started_at": 0, "mode": "stream"
        }))
        .unwrap();
        assert_eq!(record.mode.as_deref(), Some("stream"));
        assert_eq!(serde_json::to_value(record).unwrap()["mode"], "stream");
    }
}
