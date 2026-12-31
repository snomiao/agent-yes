//! Native `ay whoami [--json]` CLI command handler.
//!
//! Mirrors `cmdWhoami` in `ts/subcommands.ts`: resolves the calling agent's
//! canonical registration from `AGENT_YES_PID` (falling back to `AGENT_YES_ID`
//! and process-tree ancestry via `ps`), derives live state, and prints either
//! human-readable identity lines or machine-readable JSON.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};

use crate::identity::{format_identity, IdentityParts};
use crate::pid_store::{is_process_alive, xml_attribute, PidRecord, PidStore};

const ACTIVE_WINDOW_MS: i64 = 60_000;

const HELP_TEXT: &str = "\
Usage: ay whoami [--json]
Show the calling agent's canonical registration from the registry.

Options:
      --json      Machine-readable output
  -h, --help      Show help
";

#[derive(Debug, Default, PartialEq, Eq)]
struct WhoamiArgs {
    help: bool,
    json: bool,
}

fn parse_whoami_args(args: &[String]) -> Result<WhoamiArgs, String> {
    let mut out = WhoamiArgs::default();
    for arg in args {
        match arg.as_str() {
            "-h" | "--help" => out.help = true,
            "--json" => out.json = true,
            _ if arg.starts_with('-') => return Err(format!("Unknown argument: {arg}")),
            _ => return Err(format!("Unexpected argument: {arg}")),
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy)]
struct ProcRow {
    ppid: u32,
    age_secs: Option<u64>,
}

/// Parse POSIX `ps -o etime=` (`[[dd-]hh:]mm:ss`) into seconds.
#[cfg(any(unix, test))]
fn parse_etime(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<u64>().ok()?, r),
        None => (0, s),
    };
    let parts: Vec<u64> = rest
        .split(':')
        .map(|p| p.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    let secs = match parts.as_slice() {
        [m, s] => m * 60 + s,
        [h, m, s] => h * 3600 + m * 60 + s,
        _ => return None,
    };
    Some(days * 86_400 + secs)
}

#[cfg(unix)]
fn read_process_table() -> Option<HashMap<u32, ProcRow>> {
    let out = crate::own_env::own_env(&mut std::process::Command::new("ps"))
        .args(["-eo", "pid=,ppid=,etime="])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut table = HashMap::new();
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let Some(pid) = fields.next().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        let Some(ppid) = fields.next().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        let age_secs = fields.next().and_then(parse_etime);
        table.insert(pid, ProcRow { ppid, age_secs });
    }
    Some(table)
}

#[cfg(not(unix))]
fn read_process_table() -> Option<HashMap<u32, ProcRow>> {
    None
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Guard against PID reuse: require the process to be at least as old as the
/// registration (with a 5s clock/sampling slack, matching `ts/senderAncestry.ts`).
fn age_matches_registration(age_secs: Option<u64>, started_at_ms: i64, now_ms: i64) -> bool {
    let Some(age) = age_secs else {
        return false;
    };
    let expected_secs = ((now_ms - started_at_ms).max(0) / 1_000) as u64;
    age + 5 >= expected_secs
}

fn find_by_pid<'a>(recs: &'a [PidRecord], pid: u32) -> Option<&'a PidRecord> {
    recs.iter()
        .find(|r| r.wrapper_pid == Some(pid))
        .or_else(|| recs.iter().find(|r| r.pid == pid))
}

fn resolve_sender_from(
    recs: &[PidRecord],
    env_pid: Option<&str>,
    env_id: Option<&str>,
    self_pid: u32,
    proc_table: Option<&HashMap<u32, ProcRow>>,
    now: i64,
) -> Option<PidRecord> {
    if let Some(pid) = env_pid.and_then(|s| s.trim().parse::<u32>().ok()) {
        if let Some(rec) = find_by_pid(recs, pid) {
            return Some(rec.clone());
        }
    }
    if let Some(id) = env_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(rec) = recs.iter().find(|r| r.agent_id.as_deref() == Some(id)) {
            return Some(rec.clone());
        }
    }
    if let Some(table) = proc_table {
        let mut seen = HashSet::new();
        seen.insert(self_pid);
        let mut cur = self_pid;
        for _ in 0..32 {
            let Some(row) = table.get(&cur) else {
                break;
            };
            let parent = row.ppid;
            if parent <= 1 || !seen.insert(parent) {
                break;
            }
            if let Some(rec) = find_by_pid(recs, parent) {
                let parent_age = table.get(&parent).and_then(|r| r.age_secs);
                if age_matches_registration(parent_age, rec.started_at, now) {
                    return Some(rec.clone());
                }
            }
            cur = parent;
        }
    }
    None
}

fn file_mtime_ms(path: &str) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i64)
}

fn derive_live_state(rec: &PidRecord, now: i64) -> (&'static str, Option<String>) {
    let alive = is_process_alive(rec.pid);
    if rec.status == "exited" || !alive {
        return ("stopped", None);
    }
    if rec.quota_wait.is_some() {
        return ("quota-wait", None);
    }
    if rec.unresponsive {
        return ("stuck", None);
    }
    if let Some(log_path) = rec.log_file.as_deref() {
        if let Some(q) = detect_needs_input(log_path, &rec.cli) {
            return ("needs_input", Some(q));
        }
        if let Some(mtime) = file_mtime_ms(log_path) {
            if now - mtime < ACTIVE_WINDOW_MS {
                return ("active", None);
            }
        }
    }
    ("idle", None)
}

fn detect_needs_input(log_path: &str, cli: &str) -> Option<String> {
    let (ni, working) = crate::serve::meta::cli_patterns(cli)?;
    if ni.is_empty() {
        return None;
    }
    let data = std::fs::read(log_path).ok()?;
    let tail = if data.len() > 64 * 1024 {
        &data[data.len() - 64 * 1024..]
    } else {
        &data[..]
    };
    let screen = crate::terminal::render(tail, 60, 120);
    crate::serve::meta::classify_needs_input(&screen, &ni, &working)
}

fn format_iso_millis(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| ms.to_string())
}

fn format_envelope_time(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true))
        .unwrap_or_else(|| ms.to_string())
}

fn build_preview_envelope(cli: &str, identity: &str, reply_kw: &str, now: i64) -> String {
    let from = format!("{cli} {identity}");
    let t = format_envelope_time(now);
    let reply = format!("ay send {reply_kw} \"...\"");
    let prefix = format!(
        "<ay-msg-00000000 from=\"{}\" t=\"{}\" reply='{}'>\n",
        xml_attribute(&from),
        xml_attribute(&t),
        xml_attribute(&reply),
    );
    let suffix = "\n</ay-msg-00000000>";
    format!("{prefix}…{suffix}")
}

/// Execute `ay whoami [--json]` with injectable environment and writers (for tests).
pub fn run_whoami_with_env(
    args: &[String],
    env_pid: Option<&str>,
    env_id: Option<&str>,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    let parsed = match parse_whoami_args(args) {
        Ok(p) => p,
        Err(msg) => {
            let _ = writeln!(err, "ay whoami: {msg}");
            return 1;
        }
    };
    if parsed.help {
        let _ = write!(out, "{HELP_TEXT}");
        return 0;
    }

    let mut recs = PidStore::new().read_all().unwrap_or_default();
    // A shell, or a process that only a log names, is a person's.
    recs.retain(|r| crate::pid_store::is_attributable_agent_cli(&r.cli));
    let now = now_ms();
    let table = read_process_table();
    let self_rec = resolve_sender_from(
        &recs,
        env_pid,
        env_id,
        std::process::id(),
        table.as_ref(),
        now,
    );

    let Some(rec) = self_rec else {
        let env_pid_nonempty = env_pid.filter(|s| !s.is_empty());
        let reason = if env_pid_nonempty.is_some() {
            "unregistered"
        } else {
            "no-agent-context"
        };
        if parsed.json {
            let _ = writeln!(out, "{}", json!({ "agent": Value::Null, "reason": reason }));
        } else if let Some(val) = env_pid_nonempty {
            let _ = writeln!(
                err,
                "ay whoami: AGENT_YES_PID={val} is set but matches no record in the registry (stale env, or the record aged out)"
            );
        } else {
            let _ = writeln!(
                err,
                "ay whoami: not inside an agent-yes session — AGENT_YES_PID is unset (human shell)"
            );
        }
        return 1;
    };

    let (state, question) = derive_live_state(&rec, now);
    let reply_kw = rec.agent_id.clone().unwrap_or_else(|| rec.pid.to_string());
    let reply = format!("ay send {reply_kw}");

    if parsed.json {
        let mut v = serde_json::to_value(&rec).unwrap_or_else(|_| json!({}));
        if let Some(obj) = v.as_object_mut() {
            obj.insert("state".into(), json!(state));
            obj.insert("question".into(), json!(question));
            obj.insert("reply".into(), json!(reply));
        }
        if let Ok(text) = serde_json::to_string_pretty(&v) {
            let _ = writeln!(out, "{text}");
        }
        return 0;
    }

    let age_min = ((now - rec.started_at).max(0) + 30_000) / 60_000;
    let id_str = format_identity(&IdentityParts {
        cwd: &rec.cwd,
        pid: rec.pid,
        ..Default::default()
    });
    let envelope = build_preview_envelope(&rec.cli, &id_str, &reply_kw, now);

    let agent_id_suffix = rec
        .agent_id
        .as_deref()
        .map(|id| format!("  (agent_id {id})"))
        .unwrap_or_default();
    let question_suffix = question
        .as_deref()
        .map(|q| format!(" — {q}"))
        .unwrap_or_default();
    let wrapper_str = rec
        .wrapper_pid
        .map(|p| p.to_string())
        .unwrap_or_else(|| "-".to_string());
    let parent_str = rec
        .parent_pid
        .map(|p| p.to_string())
        .unwrap_or_else(|| "- (top-level)".to_string());

    let lines = [
        format!("agent     {} #{}{}", rec.cli, rec.pid, agent_id_suffix),
        format!("identity  {id_str}"),
        format!("title     {}", rec.title.as_deref().unwrap_or("-")),
        format!("state     {state}{question_suffix}"),
        format!("cwd       {}", rec.cwd),
        format!(
            "started   {}  ({age_min}m ago)",
            format_iso_millis(rec.started_at)
        ),
        format!("wrapper   {wrapper_str}    parent {parent_str}"),
        format!("log       {}", rec.log_file.as_deref().unwrap_or("-")),
        format!("fifo      {}", rec.fifo_file.as_deref().unwrap_or("-")),
        format!("reply     {reply} \"...\""),
        format!("envelope  {envelope}"),
    ];
    for line in lines {
        let _ = writeln!(out, "{line}");
    }
    0
}

/// Native `ay whoami` CLI entry point.
pub fn run_whoami(args: &[String]) -> i32 {
    let env_pid = std::env::var("AGENT_YES_PID").ok();
    let env_id = std::env::var("AGENT_YES_ID")
        .or_else(|_| std::env::var("AGENT_YES_AGENT_ID"))
        .ok();
    run_whoami_with_env(
        args,
        env_pid.as_deref(),
        env_id.as_deref(),
        &mut crate::cli_read::Out,
        &mut crate::cli_read::ErrOut,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record(pid: u32, wrapper_pid: Option<u32>, agent_id: Option<&str>) -> PidRecord {
        PidRecord {
            mode: None,
            pid,
            cli: "claude".to_string(),
            prompt: Some("test".to_string()),
            cwd: "/tmp/demo".to_string(),
            log_file: None,
            fifo_file: None,
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: now_ms() - 120_000,
            wrapper_pid,
            parent_pid: None,
            agent_id: agent_id.map(str::to_string),
            title: Some("demo task".to_string()),
            permissions: None,
            codex_profile: None,
            quota_wait: None,
        }
    }

    #[test]
    fn test_parse_etime() {
        assert_eq!(parse_etime("05:10"), Some(310));
        assert_eq!(parse_etime("01:02:03"), Some(3723));
        assert_eq!(parse_etime("2-00:00:01"), Some(2 * 86_400 + 1));
        assert_eq!(parse_etime(""), None);
    }

    #[test]
    fn test_whoami_cli_help_and_unknown_flag() {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run_whoami_with_env(&["--help".to_string()], None, None, &mut out, &mut err);
        assert_eq!(code, 0);
        assert!(String::from_utf8_lossy(&out).contains("Usage: ay whoami"));
        assert!(err.is_empty());

        let mut out2 = Vec::new();
        let mut err2 = Vec::new();
        let code2 = run_whoami_with_env(&["--nope".to_string()], None, None, &mut out2, &mut err2);
        assert_eq!(code2, 1);
        assert!(out2.is_empty());
        assert!(String::from_utf8_lossy(&err2).contains("Unknown argument: --nope"));
    }

    #[test]
    fn test_whoami_no_context_and_unregistered() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run_whoami_with_env(&["--json".to_string()], None, None, &mut out, &mut err);
        assert_eq!(code, 1);
        let parsed: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["agent"], Value::Null);
        assert_eq!(parsed["reason"], "no-agent-context");

        let mut out2 = Vec::new();
        let mut err2 = Vec::new();
        let code2 = run_whoami_with_env(&[], Some("999999"), None, &mut out2, &mut err2);
        assert_eq!(code2, 1);
        assert!(out2.is_empty());
        assert!(String::from_utf8_lossy(&err2).contains("AGENT_YES_PID=999999"));

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_whoami_resolves_registered_agent_json_and_text() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let self_pid = std::process::id();
        let rec = sample_record(self_pid, Some(self_pid), Some("abc123def456"));
        let pids_path = dir.path().join("pids.jsonl");
        std::fs::write(
            &pids_path,
            format!("{}\n", serde_json::to_string(&rec).unwrap()),
        )
        .unwrap();

        let pid_str = self_pid.to_string();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run_whoami_with_env(
            &["--json".to_string()],
            Some(&pid_str),
            None,
            &mut out,
            &mut err,
        );
        assert_eq!(code, 0);
        assert!(err.is_empty());
        let parsed: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed["pid"], self_pid);
        assert_eq!(parsed["cli"], "claude");
        assert_eq!(parsed["agent_id"], "abc123def456");
        assert_eq!(parsed["reply"], "ay send abc123def456");
        assert_eq!(parsed["state"], "idle");

        let mut out_txt = Vec::new();
        let mut err_txt = Vec::new();
        let code_txt = run_whoami_with_env(&[], Some(&pid_str), None, &mut out_txt, &mut err_txt);
        assert_eq!(code_txt, 0);
        let text = String::from_utf8_lossy(&out_txt);
        assert!(text.contains(&format!(
            "agent     claude #{self_pid}  (agent_id abc123def456)"
        )));
        assert!(text.contains("reply     ay send abc123def456 \"...\""));
        assert!(text.contains("envelope  <ay-msg-00000000 "));

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn test_resolve_sender_ancestry_fallback() {
        let now = now_ms();
        let mut rec = sample_record(4242, Some(4242), Some("anc123456789"));
        rec.started_at = now - 60_000;
        let mut table = HashMap::new();
        table.insert(
            9000,
            ProcRow {
                ppid: 8000,
                age_secs: Some(5),
            },
        );
        table.insert(
            8000,
            ProcRow {
                ppid: 4242,
                age_secs: Some(30),
            },
        );
        table.insert(
            4242,
            ProcRow {
                ppid: 1,
                age_secs: Some(120),
            },
        );

        let found = resolve_sender_from(&[rec], None, None, 9000, Some(&table), now);
        assert_eq!(found.map(|r| r.pid), Some(4242));
    }
}
