//! Native Tier 1 read-only local subcommands:
//! `ls`/`list`, `ps`, `status`, `cat`/`read`/`tail`/`head`, `result`, `note`.
//!
//! Executes local invocations directly in Rust (zero Bun startup) while cleanly
//! returning [`CliOutcome::HandBack`] whenever a remote flag, remote alias,
//! streaming/wait mode, or interactive TTY picker is needed.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{IsTerminal, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::pid_store::{is_process_alive, PidRecord};
use crate::serve::host_stats;
use crate::serve::meta::{
    classify_needs_input, cli_patterns, match_badges, parse_porcelain_v2, parse_task_counts,
    GitInfo, TYPING_BADGE,
};
use crate::serve::nego::read_ptysize;
use crate::serve::procstats::{build_child_index, descendants_of, snapshot_procs, ProcSample};
use crate::vterm;

/// Outcome of a native subcommand attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliOutcome {
    /// Command completed natively with this process exit code.
    Exit(i32),
    /// Command declined (remote target, unported flag, or interactive picker);
    /// caller should hand back to the JS CLI.
    HandBack,
}

/// Read mode for `cat` / `read` / `tail` / `head`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadMode {
    Cat,
    Tail,
    Head,
}

const IDLE_THRESHOLD_MS: i64 = 60_000;
const TYPING_WINDOW_MS: i64 = 3_000;
const READ_PAGE_DEFAULT: usize = 96;
const TAIL_DEFAULT_LINES: usize = 16;
const TAIL_CONTEXT_ABOVE_COMPOSER: usize = 10;
const TAIL_BOXED_SEARCH_ROWS: usize = 40;
const TAIL_PROMPT_SEARCH_ROWS: usize = 20;
const MAX_RENDER_BYTES: u64 = 64 * 1024 * 1024;
const SCREEN_TAIL_BYTES: u64 = 32_768;
const SCREEN_TAIL_ROWS: usize = 40;
const TASKS_TAIL_BYTES: u64 = 256 * 1024;

// ---------------------------------------------------------------------------
// Dispatch entry point
// ---------------------------------------------------------------------------

/// Dispatch a Tier 1 subcommand (`argv` starts with the subcommand name).
/// Returns `None` if `argv[0]` is not one of the Tier 1 subcommands.
pub fn dispatch(argv: &[String]) -> Option<CliOutcome> {
    let sub = argv.first()?.as_str();
    let rest = &argv[1..];
    match sub {
        "ls" | "list" => Some(run_ls(rest)),
        "ps" => Some(run_ps(rest)),
        "status" => Some(run_status(rest)),
        "cat" | "read" => Some(run_read(ReadMode::Cat, rest)),
        "tail" => Some(run_read(ReadMode::Tail, rest)),
        "head" => Some(run_read(ReadMode::Head, rest)),
        "result" => Some(run_result(rest)),
        "note" => Some(run_note(rest)),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Paths, time, and remote detection
// ---------------------------------------------------------------------------

pub(crate) fn global_dir() -> PathBuf {
    if let Some(h) = std::env::var_os("AGENT_YES_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(h);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agent-yes")
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_mtime_ms(path: &str) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

pub(crate) fn shorten_path(p: &str) -> String {
    if let Some(home) = dirs::home_dir() {
        let home_str = home.to_string_lossy();
        if !home_str.is_empty() && p.starts_with(home_str.as_ref()) {
            return format!("~{}", &p[home_str.len()..]);
        }
    }
    p.to_string()
}

pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    if max_chars <= 1 {
        return "…".to_string();
    }
    let mut out: String = s.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

fn humanize_age(ms: i64) -> String {
    let secs = (ms.max(0)) / 1000;
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else if secs < 86_400 {
        format!("{}h", secs / 3600)
    } else {
        format!("{}d", secs / 86_400)
    }
}

/// Read configured remote alias names from `$AGENT_YES_HOME/remotes.yaml` (or
/// `remotes.json` if present). Returns an empty vec when no remotes are set.
pub fn configured_remote_aliases() -> Vec<String> {
    let dir = global_dir();
    let mut aliases = Vec::new();

    let yaml_path = dir.join("remotes.yaml");
    if let Ok(raw) = fs::read_to_string(&yaml_path) {
        if let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
            if let Some(map) = doc.get("remotes").and_then(|v| v.as_mapping()) {
                for (k, v) in map {
                    let has_url = v.get("url").and_then(|u| u.as_str()).is_some();
                    let has_tok = v.get("token").and_then(|t| t.as_str()).is_some();
                    if has_url && has_tok {
                        if let Some(name) = k.as_str() {
                            aliases.push(name.to_string());
                        }
                    }
                }
            }
        }
    }

    let json_path = dir.join("remotes.json");
    if let Ok(raw) = fs::read_to_string(&json_path) {
        if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
            let map_opt = doc
                .get("remotes")
                .and_then(|v| v.as_object())
                .or_else(|| doc.as_object());
            if let Some(map) = map_opt {
                for (k, v) in map {
                    if v.is_object() && !aliases.iter().any(|a| a == k) {
                        aliases.push(k.clone());
                    }
                }
            }
        }
    }

    aliases
}

/// True when `kw` looks like a remote spec (URL, `token@host`, `alias:kw`, or
/// an exact configured remote alias).
pub fn is_remote_keyword(kw: &str, aliases: &[String]) -> bool {
    let trimmed = kw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("webrtc://")
        || trimmed.contains('@')
    {
        return true;
    }
    if aliases.iter().any(|a| a == trimmed) {
        return true;
    }
    if let Some((prefix, _)) = trimmed.split_once(':') {
        if !prefix.is_empty() && aliases.iter().any(|a| a == prefix) {
            return true;
        }
    }
    false
}

pub(crate) fn write_stdout(text: &str) {
    let mut out = std::io::stdout();
    let _ = out.write_all(text.as_bytes());
    let _ = out.flush();
}

pub(crate) fn write_stderr(text: &str) {
    let mut err = std::io::stderr();
    let _ = err.write_all(text.as_bytes());
    let _ = err.flush();
}

// ---------------------------------------------------------------------------
// Path normalization & workdir resolution
// ---------------------------------------------------------------------------

pub(crate) fn lexical_resolve(base: &Path, p: &Path) -> PathBuf {
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(crate) fn is_within(child: &str, parent: &str) -> bool {
    let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let c = lexical_resolve(&base, Path::new(child));
    let p = lexical_resolve(&base, Path::new(parent));
    c == p || c.starts_with(&p)
}

#[derive(Debug, Clone)]
pub struct EnrichedRecord {
    pub record: PidRecord,
    pub workdir: String,
    pub workdir_source: &'static str,
    pub workdir_at: Option<i64>,
}

impl EnrichedRecord {
    pub fn from_record(record: PidRecord) -> Self {
        let workdir = record.cwd.clone();
        Self {
            record,
            workdir,
            workdir_source: "spawn",
            workdir_at: None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct WorkdirSampleFile {
    workdir: String,
    at: i64,
    agent_id: Option<String>,
}

fn resolve_workdir(record: &PidRecord) -> (String, &'static str, Option<i64>) {
    if record.status == "exited" {
        return (record.cwd.clone(), "spawn", None);
    }
    let Some(ref rec_id) = record.agent_id else {
        return (record.cwd.clone(), "spawn", None);
    };
    let sample_path = global_dir()
        .join("workdir")
        .join(format!("{}.json", record.pid));
    let Ok(raw) = fs::read_to_string(&sample_path) else {
        return (record.cwd.clone(), "spawn", None);
    };
    let Ok(sample) = serde_json::from_str::<WorkdirSampleFile>(&raw) else {
        return (record.cwd.clone(), "spawn", None);
    };
    if sample.agent_id.as_deref() != Some(rec_id.as_str()) {
        return (record.cwd.clone(), "spawn", None);
    }
    if sample.workdir.is_empty() || is_within(&record.cwd, &sample.workdir) {
        return (record.cwd.clone(), "spawn", None);
    }
    if !Path::new(&sample.workdir).is_dir() {
        return (record.cwd.clone(), "spawn", None);
    }
    (sample.workdir, "observed", Some(sample.at))
}

fn cwd_label(r: &EnrichedRecord) -> String {
    if r.workdir_source != "spawn" {
        format!("↪ {}", shorten_path(&r.workdir))
    } else {
        shorten_path(&r.record.cwd)
    }
}

// ---------------------------------------------------------------------------
// Registry reading & merging
// ---------------------------------------------------------------------------

fn read_jsonl_records(path: &Path) -> Vec<PidRecord> {
    let Ok(content) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(rec) = serde_json::from_str::<PidRecord>(trimmed) {
            out.push(rec);
        }
    }
    out
}

fn merge_records(groups: Vec<Vec<PidRecord>>) -> Vec<PidRecord> {
    let mut by_pid: HashMap<u32, PidRecord> = HashMap::new();
    let mut order: Vec<u32> = Vec::new();
    for group in groups {
        for rec in group {
            if !by_pid.contains_key(&rec.pid) {
                order.push(rec.pid);
            }
            by_pid.insert(rec.pid, rec);
        }
    }
    order
        .into_iter()
        .filter_map(|pid| by_pid.remove(&pid))
        .collect()
}

// ---------------------------------------------------------------------------
// Agent query resolver (match_keyword, suggest_agents, resolve_one)
// ---------------------------------------------------------------------------

/// Looks like an agent_id (12–32 hex chars) rather than a word.
pub fn is_agent_id_shaped(keyword: &str) -> bool {
    let len = keyword.len();
    (12..=32).contains(&len) && keyword.bytes().all(|b| b.is_ascii_hexdigit())
}

fn match_single_token(rec: &EnrichedRecord, token: &str, current_dir: Option<&Path>) -> bool {
    if token.is_empty() {
        return true;
    }
    let kw = token.to_ascii_lowercase();

    // 1. Purely numeric: exact pid or agent_id prefix.
    if token.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(pid) = token.parse::<u32>() {
            if rec.record.pid == pid {
                return true;
            }
        }
        return rec
            .record
            .agent_id
            .as_deref()
            .is_some_and(|id| id.to_ascii_lowercase().starts_with(&kw));
    }

    // 1a. 12–32 hex chars: identity selector (agent_id prefix only).
    if is_agent_id_shaped(token) {
        return rec
            .record
            .agent_id
            .as_deref()
            .is_some_and(|id| id.to_ascii_lowercase().starts_with(&kw));
    }

    // 1b. `.` / `./`: exact match on current working directory.
    if kw == "." || kw == "./" {
        let Some(here) = current_dir else {
            return false;
        };
        let here_norm = lexical_resolve(here, here);
        let cwd_norm = lexical_resolve(here, Path::new(&rec.record.cwd));
        let wd_norm = lexical_resolve(here, Path::new(&rec.workdir));
        return cwd_norm == here_norm || wd_norm == here_norm;
    }

    // 2. cwd or effective workdir contains token
    if rec.record.cwd.to_ascii_lowercase().contains(&kw) {
        return true;
    }
    if rec.workdir.to_ascii_lowercase().contains(&kw) {
        return true;
    }

    // 3. cli exact match (case-insensitive)
    if rec.record.cli.to_ascii_lowercase() == kw {
        return true;
    }

    // 4. prompt substring
    if rec
        .record
        .prompt
        .as_deref()
        .is_some_and(|p| p.to_ascii_lowercase().contains(&kw))
    {
        return true;
    }

    // 5. agent_id prefix
    if rec
        .record
        .agent_id
        .as_deref()
        .is_some_and(|id| id.to_ascii_lowercase().starts_with(&kw))
    {
        return true;
    }

    false
}

/// Match an agent record against a single-token OR multi-token query.
///
/// Matches if the full trimmed phrase matches directly, OR if the query splits
/// into multiple whitespace-separated tokens and EVERY token matches at least
/// one field (pid, agent_id, `.`, cwd, workdir, cli, prompt).
pub fn match_keyword(rec: &EnrichedRecord, keyword: &str, current_dir: Option<&Path>) -> bool {
    let trimmed = keyword.trim();
    if trimmed.is_empty() {
        return true;
    }
    if match_single_token(rec, trimmed, current_dir) {
        return true;
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    if tokens.len() >= 2 {
        return tokens
            .iter()
            .all(|tok| match_single_token(rec, tok, current_dir));
    }
    false
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let mut d: Vec<usize> = (0..=b_chars.len()).collect();
    for (i, &ac) in a_chars.iter().enumerate() {
        let mut prev = d[0];
        d[0] = i + 1;
        for (j, &bc) in b_chars.iter().enumerate() {
            let tmp = d[j + 1];
            let cost = if ac == bc { 0 } else { 1 };
            d[j + 1] = (d[j + 1] + 1).min(d[j] + 1).min(prev + cost);
            prev = tmp;
        }
    }
    d[b_chars.len()]
}

/// Closest live agents to a keyword that matched nothing (best first, up to `max`).
/// Scores across `cwd`, `workdir`, `cli`, and `title` tokens.
pub fn suggest_agents<'a>(
    records: &'a [EnrichedRecord],
    keyword: &str,
    max: usize,
) -> Vec<&'a EnrichedRecord> {
    let trimmed = keyword.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Vec::new();
    }
    let query_tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let mut scored: Vec<(&EnrichedRecord, f64)> = records
        .iter()
        .filter(|r| r.record.status != "exited")
        .filter_map(|r| {
            let hay = format!(
                "{} {} {} {}",
                r.record.cwd,
                r.workdir,
                r.record.cli,
                r.record.title.as_deref().unwrap_or("")
            )
            .to_ascii_lowercase();
            let tokens: Vec<&str> = hay
                .split(|c: char| {
                    c.is_whitespace()
                        || matches!(c, '/' | '\\' | '.' | '_' | ':' | '@' | '[' | ']' | '-')
                })
                .filter(|t| t.len() >= 2)
                .collect();
            if tokens.is_empty() {
                return None;
            }
            let best_for = |q: &str| -> f64 {
                tokens
                    .iter()
                    .map(|t| {
                        if t.contains(q) {
                            0.0
                        } else {
                            let denom = q.chars().count().max(t.chars().count()).max(1) as f64;
                            edit_distance(q, t) as f64 / denom
                        }
                    })
                    .fold(f64::INFINITY, f64::min)
            };
            let score = if query_tokens.len() <= 1 {
                best_for(&trimmed)
            } else {
                query_tokens.iter().map(|q| best_for(q)).sum::<f64>() / query_tokens.len() as f64
            };
            if score < 0.5 {
                Some((r, score))
            } else {
                None
            }
        })
        .collect();
    scored.sort_by(|a, b| {
        a.1.partial_cmp(&b.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.0.record.started_at.cmp(&a.0.record.started_at))
    });
    scored.into_iter().take(max).map(|(r, _)| r).collect()
}

/// Format a `closest live agents:` suggestion block, always including `cli`.
pub fn format_suggestions(near: &[&EnrichedRecord]) -> String {
    if near.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = near
        .iter()
        .map(|r| {
            format!(
                "  {}  {}  {}  {}",
                r.record.pid,
                r.record.cli,
                r.record.agent_id.as_deref().unwrap_or(""),
                shorten_path(&r.record.cwd)
            )
        })
        .collect();
    format!(" — closest live agents:\n{}", lines.join("\n"))
}

#[derive(Debug, Clone, Default)]
pub struct ListOpts {
    pub all: bool,
    pub active: bool,
    pub latest: bool,
    pub cwd_scope: Option<String>,
}

pub fn list_records(keyword: Option<&str>, opts: &ListOpts) -> Vec<EnrichedRecord> {
    let cwd = std::env::current_dir().ok();
    let mut groups = Vec::new();
    if let Some(ref c) = cwd {
        groups.push(read_jsonl_records(
            &c.join(".agent-yes").join("pid-records.jsonl"),
        ));
    }
    if let Some(ref scope) = opts.cwd_scope {
        groups.push(read_jsonl_records(
            &Path::new(scope)
                .join(".agent-yes")
                .join("pid-records.jsonl"),
        ));
    }
    groups.push(read_jsonl_records(&global_dir().join("pids.jsonl")));

    let mut records = merge_records(groups);
    if !opts.all {
        records.retain(|r| r.status != "exited");
    }
    if opts.active {
        records.retain(|r| is_process_alive(r.pid));
    }

    let mut enriched: Vec<EnrichedRecord> = records
        .into_iter()
        .map(|record| {
            let (workdir, workdir_source, workdir_at) = resolve_workdir(&record);
            EnrichedRecord {
                record,
                workdir,
                workdir_source,
                workdir_at,
            }
        })
        .collect();

    if let Some(ref scope) = opts.cwd_scope {
        enriched.retain(|r| is_within(&r.record.cwd, scope) || is_within(&r.workdir, scope));
    }

    if let Some(kw) = keyword {
        enriched.retain(|r| match_keyword(r, kw, cwd.as_deref()));
    }

    enriched.sort_by(|a, b| b.record.started_at.cmp(&a.record.started_at));
    enriched
}

pub(crate) enum ResolveError {
    HandBack,
    Message(String),
}

pub(crate) fn resolve_one(
    keyword: Option<&str>,
    opts: &ListOpts,
) -> Result<EnrichedRecord, ResolveError> {
    let Some(kw) = keyword.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(ResolveError::Message(
            "keyword required (pid, cwd substring, cli name, or prompt substring)".to_string(),
        ));
    };

    let matches = list_records(Some(kw), opts);
    if matches.is_empty() {
        if is_agent_id_shaped(kw) {
            let gone = if opts.all {
                Vec::new()
            } else {
                let mut all_opts = opts.clone();
                all_opts.all = true;
                list_records(Some(kw), &all_opts)
            };
            let suffix = gone
                .first()
                .map(|r| format!(" (pid {} exited)", r.record.pid))
                .unwrap_or_default();
            return Err(ResolveError::Message(format!(
                "no live agent has id \"{kw}\"{suffix} — it is unknown or stale: an agent whose wrapper restarted gets a new id. Find the current one with `ay ls`; nothing was sent."
            )));
        }
        let all_candidates = list_records(None, opts);
        let near = suggest_agents(&all_candidates, kw, 3);
        return Err(ResolveError::Message(format!(
            "no agent matched \"{kw}\"{}",
            format_suggestions(&near)
        )));
    }

    // Exact identity beats fuzzy.
    if kw.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(pid) = kw.parse::<u32>() {
            let by_pid: Vec<&EnrichedRecord> =
                matches.iter().filter(|r| r.record.pid == pid).collect();
            if by_pid.len() == 1 {
                return Ok(by_pid[0].clone());
            }
        }
    }
    let kw_lower = kw.to_ascii_lowercase();
    let by_id: Vec<&EnrichedRecord> = matches
        .iter()
        .filter(|r| {
            r.record
                .agent_id
                .as_deref()
                .is_some_and(|id| id.to_ascii_lowercase() == kw_lower)
        })
        .collect();
    if by_id.len() == 1 {
        return Ok(by_id[0].clone());
    }

    if matches.len() == 1 || opts.latest {
        return Ok(matches[0].clone());
    }

    // On an interactive terminal, hand back to JS for the arrow-key picker.
    if std::io::stderr().is_terminal() && (!cfg!(windows) || std::io::stdin().is_terminal()) {
        return Err(ResolveError::HandBack);
    }

    let lines: Vec<String> = matches
        .iter()
        .take(10)
        .map(|r| format!("  {}  {}  {}", r.record.pid, r.record.cli, r.record.cwd))
        .collect();
    Err(ResolveError::Message(format!(
        "keyword \"{kw}\" matched {} agents — disambiguate by pid or pass --latest:\n{}",
        matches.len(),
        lines.join("\n")
    )))
}

// ---------------------------------------------------------------------------
// Notes & read-recency stores
// ---------------------------------------------------------------------------

fn notes_path() -> PathBuf {
    global_dir().join("notes.jsonl")
}

#[derive(Deserialize)]
struct NoteEntry {
    pid: u32,
    note: Option<String>,
}

pub fn read_notes() -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let Ok(raw) = fs::read_to_string(notes_path()) else {
        return map;
    };
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(entry) = serde_json::from_str::<NoteEntry>(t) {
            match entry.note {
                Some(n) if !n.is_empty() => {
                    map.insert(entry.pid, n);
                }
                _ => {
                    map.remove(&entry.pid);
                }
            }
        }
    }
    map
}

pub fn write_note(pid: u32, note: &str) -> std::io::Result<()> {
    let p = notes_path();
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut f = OpenOptions::new().create(true).append(true).open(&p)?;
    let line = json!({
        "pid": pid,
        "note": note,
        "updated_at": now_ms(),
    });
    writeln!(f, "{line}")
}

pub fn compact_notes() -> std::io::Result<()> {
    let map = read_notes();
    let p = notes_path();
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent)?;
    }
    let now = now_ms();
    let mut entries: Vec<(u32, String)> = map.into_iter().collect();
    entries.sort_by_key(|(pid, _)| *pid);
    let mut out = String::new();
    for (pid, note) in entries {
        out.push_str(
            &json!({
                "pid": pid,
                "note": note,
                "updated_at": now,
            })
            .to_string(),
        );
        out.push('\n');
    }
    fs::write(&p, out)
}

fn record_read(target_pid: u32) {
    let by = match std::env::var("AGENT_YES_PID")
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&p| p > 0)
    {
        Some(p) => format!("agent:{p}"),
        None => "human".to_string(),
    };
    let p = global_dir().join("reads.jsonl");
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&p) {
        let _ = writeln!(
            f,
            "{}",
            json!({
                "by": by,
                "target": target_pid,
                "at": now_ms(),
            })
        );
    }
}

fn last_stdin_at(pid: u32) -> Option<i64> {
    let p = global_dir().join("activity").join(format!("{pid}.stdin"));
    fs::read_to_string(p)
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&ms| ms > 0)
}

/// Last AUTOMATED delivered input (`activity/<pid>.input`): idle clock only.
fn last_input_at(pid: u32) -> Option<i64> {
    let p = global_dir().join("activity").join(format!("{pid}.input"));
    fs::read_to_string(p)
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&ms| ms > 0)
}

fn is_user_typing(pid: u32) -> bool {
    last_stdin_at(pid).is_some_and(|t| now_ms() - t < TYPING_WINDOW_MS)
}

/// Latest of the known activity timestamps, falling back to `started_at`.
/// Mirrors `pickLastActive` in `ts/lsIdle.ts`.
pub fn pick_last_active(started_at: i64, times: &[Option<i64>]) -> i64 {
    let mut best = started_at;
    for &t in times {
        if let Some(v) = t {
            if v > best {
                best = v;
            }
        }
    }
    best
}

/// Output log (or stream events file) mtime combined with the last terminal
/// keystroke, falling back to `started_at`. Mirrors `deriveLastActiveAt` in
/// `ts/subcommands.ts`.
pub fn derive_last_active_at(rec: &PidRecord) -> i64 {
    let output_at = if crate::stream::state::is_stream_record(rec) {
        let events_path =
            crate::stream::state::event_file_for(rec.log_file.as_deref(), &rec.cwd, rec.pid);
        events_path
            .to_str()
            .and_then(file_mtime_ms)
            .or_else(|| rec.log_file.as_deref().and_then(file_mtime_ms))
    } else {
        rec.log_file.as_deref().and_then(file_mtime_ms)
    };
    let stdin_at = last_stdin_at(rec.pid);
    pick_last_active(
        rec.started_at,
        &[output_at, stdin_at, last_input_at(rec.pid)],
    )
}

/// `last_active` (ISO UTC ms) and `idle_for_s` (whole non-negative seconds)
/// added to each `ay ls --json` row. Mirrors `idleFields` in `ts/lsIdle.ts`.
pub fn idle_fields(last_active_at: Option<i64>, now_ms_val: i64) -> (Option<String>, Option<i64>) {
    let Some(at) = last_active_at else {
        return (None, None);
    };
    let Some(dt) = chrono::DateTime::from_timestamp_millis(at) else {
        return (None, None);
    };
    let iso = dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let idle_for_s = (now_ms_val - at).max(0) / 1000;
    (Some(iso), Some(idle_for_s))
}

/// Parse an `--idle-over` value (`"90s"`, `"30m"`, `"3h"`, `"7d"`; a bare
/// number is seconds) into milliseconds. Returns `None` for non-positive or
/// malformed input. Mirrors `parseIdleOver` in `ts/lsIdle.ts`.
pub fn parse_idle_over(value: &str) -> Option<i64> {
    let s = value.trim();
    if s.is_empty() {
        return None;
    }
    // Bare positive number = seconds.
    if s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && s.bytes().any(|b| b.is_ascii_digit())
        && s.bytes().filter(|&b| b == b'.').count() <= 1
    {
        let secs: f64 = s.parse().ok()?;
        let ms = secs * 1000.0;
        return if ms.is_finite() && ms.round() >= 1.0 && ms <= (i64::MAX as f64) {
            Some(ms.round() as i64)
        } else {
            None
        };
    }

    // `<number>[whitespace]<unit>` matching npm `ms`.
    let unit_start = s.find(|c: char| !c.is_ascii_digit() && c != '.' && c != '+' && c != '-')?;
    let num_str = s[..unit_start].trim();
    let unit = s[unit_start..].trim().to_ascii_lowercase();
    if num_str.is_empty() || unit.is_empty() {
        return None;
    }
    let n: f64 = num_str.parse().ok()?;
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    let mult: f64 = match unit.as_str() {
        "ms" | "msec" | "msecs" | "millisecond" | "milliseconds" => 1.0,
        "s" | "sec" | "secs" | "second" | "seconds" => 1_000.0,
        "m" | "min" | "mins" | "minute" | "minutes" => 60_000.0,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3_600_000.0,
        "d" | "day" | "days" => 86_400_000.0,
        "w" | "week" | "weeks" => 604_800_000.0,
        "y" | "yr" | "yrs" | "year" | "years" => 31_557_600_000.0,
        _ => return None,
    };
    let ms = n * mult;
    if ms.is_finite() && ms.round() >= 1.0 && ms <= (i64::MAX as f64) {
        Some(ms.round() as i64)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Screen rendering & live state derivation
// ---------------------------------------------------------------------------

fn read_file_tail(path: &str, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    let mut f = fs::File::open(path)?;
    let size = f.metadata()?.len();
    if size > max_bytes {
        f.seek(SeekFrom::Start(size - max_bytes))?;
    }
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    Ok(buf)
}

fn render_tail_lines(log_file: &str, max_bytes: u64, tail_rows: usize) -> Option<Vec<String>> {
    let buf = read_file_tail(log_file, max_bytes).ok()?;
    if buf.is_empty() {
        return None;
    }
    let mut lines = vterm::render_text(&buf, 50, 200);
    if tail_rows > 0 && lines.len() > tail_rows {
        lines.drain(..lines.len() - tail_rows);
    }
    Some(lines)
}

fn strip_control(s: &str) -> String {
    s.chars()
        .filter(|c| {
            let n = *c as u32;
            !(n < 0x20 || (0x7f..=0x9f).contains(&n))
        })
        .collect()
}

fn parse_status_text(lines: &[String]) -> Option<String> {
    const SPINNERS: &str = "✶✻✢✳✽✦✧✩✷✸✹✺✼·•●◐◓◒◑";
    const KEY_HINTS: [&str; 6] = ["esc", "ctrl", "enter", "return", "shift", "tab"];
    for raw in lines.iter().rev() {
        let line = strip_control(raw);
        let line = line.trim();
        if line.len() < 3 {
            continue;
        }
        let mut chars = line.chars();
        let first = chars.next()?;
        let is_spinner = ('\u{2800}'..='\u{28ff}').contains(&first) || SPINNERS.contains(first);
        if !is_spinner || !chars.next().is_some_and(char::is_whitespace) {
            continue;
        }
        let mut probe = line;
        if let Some(stripped) = probe.strip_prefix(['•', '·']) {
            probe = stripped.trim_start();
        }
        let lower = probe.to_ascii_lowercase();
        let is_hint = KEY_HINTS.iter().any(|k| {
            lower
                .strip_prefix(k)
                .is_some_and(|rest| rest.chars().next().is_none_or(|c| !c.is_alphanumeric()))
        });
        if is_hint {
            continue;
        }
        let capped: String = line.chars().take(220).collect();
        return Some(capped.trim().to_string());
    }
    None
}

#[derive(Debug, Clone)]
struct LiveStateInfo {
    state: &'static str,
    question: Option<String>,
    activity: Option<String>,
    log_mtime_ms: Option<i64>,
    screen_lines: Option<Vec<String>>,
    cost_usd: Option<f64>,
    pending_req: Option<crate::stream::types::PendingRequest>,
}

fn derive_live_state(rec: &EnrichedRecord) -> LiveStateInfo {
    let alive = rec.record.status != "exited" && is_process_alive(rec.record.pid);
    if !alive {
        let cost_usd = if crate::stream::state::is_stream_record(&rec.record) {
            crate::stream::state::read_stream_snapshot(&rec.record).cost_usd
        } else {
            None
        };
        return LiveStateInfo {
            state: "stopped",
            question: None,
            activity: None,
            log_mtime_ms: rec.record.log_file.as_deref().and_then(file_mtime_ms),
            screen_lines: None,
            cost_usd,
            pending_req: None,
        };
    }

    if crate::stream::state::is_stream_record(&rec.record) {
        let snap = crate::stream::state::read_stream_snapshot(&rec.record);
        let events_path = crate::stream::state::event_file_for(
            rec.record.log_file.as_deref(),
            &rec.record.cwd,
            rec.record.pid,
        );
        let events_mtime = events_path
            .to_str()
            .and_then(file_mtime_ms)
            .or_else(|| rec.record.log_file.as_deref().and_then(file_mtime_ms));
        let state: &'static str = match snap.state.as_str() {
            "idle" => "idle",
            "needs_input" => "needs_input",
            "stuck" => "stuck",
            _ => "active",
        };
        return LiveStateInfo {
            state,
            question: snap.question,
            activity: snap.model.map(|m| format!("stream · {m}")),
            log_mtime_ms: events_mtime,
            screen_lines: None,
            cost_usd: snap.cost_usd,
            pending_req: snap.pending_req,
        };
    }

    let log_mtime_ms = rec.record.log_file.as_deref().and_then(file_mtime_ms);
    let base: &'static str = match log_mtime_ms {
        Some(m) if now_ms() - m > IDLE_THRESHOLD_MS => "idle",
        _ => "active",
    };

    let screen_lines = if rec.record.mode.as_deref() != Some("stream") {
        rec.record
            .log_file
            .as_deref()
            .and_then(|lf| render_tail_lines(lf, SCREEN_TAIL_BYTES, SCREEN_TAIL_ROWS))
    } else {
        None
    };

    let activity = screen_lines.as_deref().and_then(parse_status_text);

    if rec.record.quota_wait.is_some() {
        return LiveStateInfo {
            state: "quota-wait",
            question: None,
            activity,
            log_mtime_ms,
            screen_lines,
            cost_usd: None,
            pending_req: None,
        };
    }

    if rec.record.unresponsive {
        return LiveStateInfo {
            state: "stuck",
            question: None,
            activity,
            log_mtime_ms,
            screen_lines,
            cost_usd: None,
            pending_req: None,
        };
    }

    if let Some(ref lines) = screen_lines {
        if let Some((ni_pats, work_pats)) = cli_patterns(&rec.record.cli) {
            if let Some(q) = classify_needs_input(lines, &ni_pats, &work_pats) {
                return LiveStateInfo {
                    state: "needs_input",
                    question: Some(q),
                    activity,
                    log_mtime_ms,
                    screen_lines,
                    cost_usd: None,
                    pending_req: None,
                };
            }
        }
    }

    LiveStateInfo {
        state: base,
        question: None,
        activity,
        log_mtime_ms,
        screen_lines,
        cost_usd: None,
        pending_req: None,
    }
}

// ---------------------------------------------------------------------------
// Agent forest (port of ts/agentTree.ts)
// ---------------------------------------------------------------------------

struct FlatRow<'a> {
    record: &'a EnrichedRecord,
    prefix: String,
    depth: usize,
}

fn flatten_forest<'a>(records: &'a [EnrichedRecord]) -> Vec<FlatRow<'a>> {
    let n = records.len();
    let mut by_wrapper: HashMap<u32, usize> = HashMap::new();
    for (idx, r) in records.iter().enumerate() {
        if let Some(w) = r.record.wrapper_pid.filter(|&w| w > 0) {
            by_wrapper.insert(w, idx);
        }
    }

    let mut children: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut roots: Vec<usize> = Vec::new();
    for (idx, r) in records.iter().enumerate() {
        if let Some(p) = r.record.parent_pid.filter(|&p| p > 0) {
            if let Some(&parent_idx) = by_wrapper.get(&p) {
                if parent_idx != idx {
                    children[parent_idx].push(idx);
                    continue;
                }
            }
        }
        roots.push(idx);
    }

    // Cycle safety: append unreached nodes as roots.
    let mut seen = vec![false; n];
    fn mark(idx: usize, children: &[Vec<usize>], seen: &mut [bool]) {
        if seen[idx] {
            return;
        }
        seen[idx] = true;
        for &c in &children[idx] {
            mark(c, children, seen);
        }
    }
    for &r in &roots {
        mark(r, &children, &mut seen);
    }
    for idx in 0..n {
        if !seen[idx] {
            roots.push(idx);
            mark(idx, &children, &mut seen);
        }
    }

    let mut rows = Vec::with_capacity(n);
    let mut visited = vec![false; n];
    fn walk<'a>(
        idx: usize,
        ancestors_last: &[bool],
        records: &'a [EnrichedRecord],
        children: &[Vec<usize>],
        visited: &mut [bool],
        rows: &mut Vec<FlatRow<'a>>,
    ) {
        if visited[idx] {
            return;
        }
        visited[idx] = true;
        let depth = ancestors_last.len();
        let mut prefix = String::new();
        for &is_last in ancestors_last.iter().take(depth.saturating_sub(1)) {
            prefix.push_str(if is_last { "   " } else { "│  " });
        }
        if depth > 0 {
            prefix.push_str(if ancestors_last[depth - 1] {
                "└─ "
            } else {
                "├─ "
            });
        }
        rows.push(FlatRow {
            record: &records[idx],
            prefix,
            depth,
        });
        let kids = &children[idx];
        for (i, &c) in kids.iter().enumerate() {
            let mut next = ancestors_last.to_vec();
            next.push(i + 1 == kids.len());
            walk(c, &next, records, children, visited, rows);
        }
    }
    for r in roots {
        walk(r, &[], records, &children, &mut visited, &mut rows);
    }
    rows
}

// ---------------------------------------------------------------------------
// Git & badge helpers for `ay ls`
// ---------------------------------------------------------------------------

fn git_status_once(
    cwd: &str,
    root_cache: &mut HashMap<String, Option<String>>,
    info_cache: &mut HashMap<String, Option<GitInfo>>,
) -> Option<GitInfo> {
    let root = if let Some(cached) = root_cache.get(cwd) {
        cached.clone()
    } else {
        let r = std::process::Command::new("git")
            .args(["rev-parse", "--show-toplevel"])
            .current_dir(cwd)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty());
        root_cache.insert(cwd.to_string(), r.clone());
        r
    }?;
    if let Some(cached) = info_cache.get(&root) {
        return cached.clone();
    }
    let info = std::process::Command::new("git")
        .args(["status", "--porcelain=v2", "--branch"])
        .current_dir(&root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_porcelain_v2(&String::from_utf8_lossy(&o.stdout)));
    info_cache.insert(root, info.clone());
    info
}

fn badge_label(id: &str) -> String {
    if let Some((_, cap)) = id.split_once(':') {
        return cap.to_string();
    }
    match id {
        "goal-active" => "goal".to_string(),
        "session-limit" => "limit".to_string(),
        "retrying" => "retry".to_string(),
        "typing" => "typing".to_string(),
        other => other.to_string(),
    }
}

fn git_label(g: Option<&GitInfo>) -> String {
    let Some(g) = g else {
        return String::new();
    };
    let mut parts = Vec::new();
    if g.changed > 0 {
        parts.push(format!("±{}", g.changed));
    }
    if g.pins > 0 {
        parts.push(format!("⑂{}", g.pins));
    }
    if g.sub_dirty > 0 {
        parts.push(format!("⊙{}", g.sub_dirty));
    }
    if g.ahead > 0 {
        parts.push(format!("↑{}", g.ahead));
    }
    if g.behind > 0 {
        parts.push(format!("↓{}", g.behind));
    }
    parts.join(" ")
}

fn local_hhmm(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%H:%M").to_string(),
        None => "??:??".to_string(),
    }
}

fn pad_end(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(width - len))
    }
}

fn pad_start(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width {
        s.to_string()
    } else {
        format!("{}{s}", " ".repeat(width - len))
    }
}

// ---------------------------------------------------------------------------
// 1. `ay ls` / `ay list`
// ---------------------------------------------------------------------------

const LS_HELP: &str = "\
Usage: ay ls [keyword] [options]
       ay list [keyword] [options]

List running agents. Optionally filter by keyword (pid, cwd substring, or prompt substring).
For per-agent CPU/memory usage, see `ay ps`.

Options:
      --all                Show all agents including exited ones
      --active             Only show agents with an alive process
      --json               Output as JSON array
      --idle-over <dur>    Only agents idle for at least this long (e.g. 90m, 3h, 7d; bare number is seconds)
      --latest             Show only the most recent agent
      --cwd <dir>          Restrict to agents whose cwd starts with dir
      --local              Only this machine's agents — skip configured remotes
  -h, --help               Show this help
";

fn build_ls_json_row(
    r: &EnrichedRecord,
    live: &LiveStateInfo,
    last_active_at: Option<i64>,
    now: i64,
) -> Value {
    let (last_active, idle_for_s) = idle_fields(last_active_at, now);
    let mut val = serde_json::to_value(&r.record).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("workdir".into(), json!(r.workdir));
        obj.insert("workdir_source".into(), json!(r.workdir_source));
        obj.insert("workdir_at".into(), json!(r.workdir_at));
        obj.insert("state".into(), json!(live.state));
        obj.insert("question".into(), json!(live.question));
        obj.insert("last_active".into(), json!(last_active));
        obj.insert("idle_for_s".into(), json!(idle_for_s));
        if let Some(c) = live.cost_usd {
            obj.insert("cost_usd".into(), json!(c));
        }
        if let Some(ref pr) = live.pending_req {
            obj.insert("pending_req".into(), json!(pr));
        }
    }
    val
}

fn filter_idle_over_records(
    records: Vec<EnrichedRecord>,
    last_active: &HashMap<u32, i64>,
    min_ms: i64,
    now: i64,
) -> Vec<EnrichedRecord> {
    records
        .into_iter()
        .filter(|r| {
            let alive = r.record.status != "exited" && is_process_alive(r.record.pid);
            if !alive {
                return false;
            }
            last_active
                .get(&r.record.pid)
                .is_some_and(|&at| now - at >= min_ms)
        })
        .collect()
}

pub fn run_ls(args: &[String]) -> CliOutcome {
    let mut all = false;
    let mut active = false;
    let mut json_out = false;
    let mut latest = false;
    let mut local = false;
    let mut cwd_scope: Option<String> = None;
    let mut idle_over_raw: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--all" => all = true,
            "--active" => active = true,
            "--json" => json_out = true,
            "--latest" => latest = true,
            "--local" => local = true,
            "--idle-over" => {
                if let Some(val) = args.get(i + 1) {
                    idle_over_raw = Some(val.clone());
                    i += 1;
                } else {
                    idle_over_raw = Some(String::new());
                }
            }
            _ if a.starts_with("--idle-over=") => {
                idle_over_raw = Some(a["--idle-over=".len()..].to_string());
            }
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay ls: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            // Remote / streaming / unported flags → clean JS hand-back.
            "-w" | "--watch" | "--hosts" | "--all-remotes" | "--all-hosts" | "--waitFor"
            | "--wait-for" | "--remote" | "--versions" | "--interval" | "--timeout" | "--grace" => {
                return CliOutcome::HandBack;
            }
            _ if a.starts_with("--waitFor=")
                || a.starts_with("--wait-for=")
                || a.starts_with("--remote=")
                || a.starts_with("--interval=")
                || a.starts_with("--timeout=")
                || a.starts_with("--grace=") =>
            {
                return CliOutcome::HandBack;
            }
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(LS_HELP);
        return CliOutcome::Exit(0);
    }

    let idle_over_ms = match idle_over_raw {
        None => None,
        Some(raw) => match parse_idle_over(&raw) {
            Some(ms) => Some(ms),
            None => {
                write_stderr(&format!(
                    "ay ls: --idle-over wants a duration like 90m, 3h or 7d, got \"{raw}\"\n"
                ));
                return CliOutcome::Exit(2);
            }
        },
    };

    let keyword = if positionals.is_empty() {
        None
    } else {
        Some(positionals.join(" "))
    };

    let aliases = configured_remote_aliases();
    if let Some(ref kw) = keyword {
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    }
    if !local && !latest && !json_out && !aliases.is_empty() {
        return CliOutcome::HandBack;
    }

    let now = now_ms();
    let mut records = list_records(
        keyword.as_deref(),
        &ListOpts {
            all,
            active,
            latest,
            cwd_scope,
        },
    );
    let last_active_map: HashMap<u32, i64> = records
        .iter()
        .map(|r| (r.record.pid, derive_last_active_at(&r.record)))
        .collect();
    if let Some(min_ms) = idle_over_ms {
        records = filter_idle_over_records(records, &last_active_map, min_ms, now);
    }
    if latest && records.len() > 1 {
        records.truncate(1);
    }

    if json_out {
        let mut out_arr = Vec::with_capacity(records.len());
        for r in &records {
            let live = derive_live_state(r);
            out_arr.push(build_ls_json_row(
                r,
                &live,
                last_active_map.get(&r.record.pid).copied(),
                now,
            ));
        }
        let body = serde_json::to_string_pretty(&out_arr).unwrap_or_else(|_| "[]".to_string());
        write_stdout(&format!("{body}\n"));
        return CliOutcome::Exit(0);
    }

    if records.is_empty() {
        if let Some(min_ms) = idle_over_ms {
            write_stderr(&format!(
                "no running agents idle for {} or more\n",
                humanize_age(min_ms)
            ));
        } else {
            match keyword {
                Some(kw) => write_stderr(&format!("no running agents matched \"{kw}\"\n")),
                None => write_stderr("no running agents\n"),
            }
        }
        return CliOutcome::Exit(0);
    }

    let notes = read_notes();
    let forest = flatten_forest(&records);
    let mut git_root_cache = HashMap::new();
    let mut git_info_cache = HashMap::new();

    struct LsRow {
        pid: String,
        cli: String,
        status: String,
        age: String,
        cost: String,
        cwd: String,
        label: String,
        alive: bool,
    }

    let mut rows: Vec<LsRow> = Vec::with_capacity(forest.len());
    let mut w_pid = 3usize;
    let mut w_cli = 3usize;
    let mut w_status = 6usize;
    let mut w_age = 4usize;
    let mut w_cost = 4usize;
    let mut w_cwd = 3usize;

    for f in &forest {
        let r = f.record;
        let live = derive_live_state(r);
        let alive = live.state != "stopped";
        let last_active = last_active_map
            .get(&r.record.pid)
            .copied()
            .unwrap_or(r.record.started_at);
        let age = humanize_age(now - last_active);
        let cwd_str = cwd_label(r);
        let pid_str = r.record.pid.to_string();

        let cost_str = live
            .cost_usd
            .map(|c| format!("${c:.4}"))
            .unwrap_or_else(|| "-".to_string());

        w_pid = w_pid.max(pid_str.len());
        w_cli = w_cli.max(r.record.cli.len());
        w_status = w_status.max(live.state.len());
        w_age = w_age.max(age.len());
        w_cost = w_cost.max(cost_str.len());
        w_cwd = w_cwd.max(cwd_str.chars().count());

        let (tasks, badges, git, typing) = if alive {
            let tasks = r
                .record
                .log_file
                .as_deref()
                .and_then(|lf| render_tail_lines(lf, TASKS_TAIL_BYTES, 0))
                .and_then(|lines| parse_task_counts(&lines));
            let mut badges = live
                .screen_lines
                .as_deref()
                .map(match_badges)
                .unwrap_or_default();
            let typing = is_user_typing(r.record.pid);
            if typing {
                badges.push(TYPING_BADGE.to_string());
            }
            let git = git_status_once(&r.workdir, &mut git_root_cache, &mut git_info_cache);
            (tasks, badges, git, typing)
        } else {
            (None, Vec::new(), None, false)
        };
        let _ = typing;

        let mut deco = String::new();
        if let Some(t) = tasks {
            deco.push_str(&format!("{}/{} ", t.done, t.total));
        }
        if !badges.is_empty() {
            let joined: Vec<String> = badges.iter().map(|b| badge_label(b)).collect();
            deco.push_str(&joined.join(" "));
            deco.push(' ');
        }
        if let Some(ref g) = git {
            if let Some(ref br) = g.branch {
                deco.push_str(&format!("⎇{br} "));
            }
            let gl = git_label(Some(g));
            if !gl.is_empty() {
                deco.push_str(&gl);
                deco.push(' ');
            }
        }

        let note = notes.get(&r.record.pid);
        let has_note = note.is_some();
        let raw_text = if let Some(n) = note {
            n.clone()
        } else if live.state == "quota-wait" {
            if let Some(ref qw) = r.record.quota_wait {
                let tries = if qw.attempt > 0 {
                    format!(", {} failed", qw.attempt)
                } else {
                    String::new()
                };
                format!(
                    "⏳ quota cap, back ~{} (next resend {}{})",
                    local_hhmm(qw.until),
                    local_hhmm(qw.next_at),
                    tries
                )
            } else {
                String::new()
            }
        } else if let Some(act) = live.activity {
            act
        } else if let Some(ref p) = r.record.prompt {
            format!("→ {p}")
        } else {
            String::new()
        };

        let budget = 40usize
            .saturating_sub(f.prefix.chars().count() + deco.chars().count())
            .max(16);
        let text = truncate_chars(&raw_text, budget);
        let label = format!(
            "{}{}{}{}",
            f.prefix,
            if has_note { "* " } else { "" },
            deco,
            text
        );

        rows.push(LsRow {
            pid: pid_str,
            cli: r.record.cli.clone(),
            status: live.state.to_string(),
            age,
            cost: cost_str,
            cwd: cwd_str,
            label,
            alive,
        });
    }

    let mut out = String::new();
    out.push_str(&format!(
        "{}  {}  {}  {}  {}  {}  NOTE/PROMPT\n",
        pad_end("PID", w_pid),
        pad_end("CLI", w_cli),
        pad_end("STATUS", w_status),
        pad_end("IDLE", w_age),
        pad_end("COST", w_cost),
        pad_end("CWD", w_cwd),
    ));
    for r in &rows {
        out.push_str(&format!(
            "{}  {}  {}  {}  {}  {}  {}\n",
            pad_end(&r.pid, w_pid),
            pad_end(&r.cli, w_cli),
            pad_end(&r.status, w_status),
            pad_end(&r.age, w_age),
            pad_end(&r.cost, w_cost),
            pad_end(&r.cwd, w_cwd),
            r.label,
        ));
    }
    write_stdout(&out);

    let first_alive = rows.iter().find(|r| r.alive);
    let first_stopped = rows.iter().find(|r| !r.alive);
    let mut hints = String::from("\n");
    if let Some(a) = first_alive {
        hints.push_str(&format!(
            "  ay status {}                # JSON status snapshot (+ question)\n\
             \x20 ay tail {}                  # view latest output\n\
             \x20 ay tail -f {}               # follow live output\n\
             \x20 ay send {} \"next: ...\"      # send a prompt (keyword: pid, cwd, or prompt substring)\n\
             \x20 ay note {} \"what it's doing\" # set a note\n\
             \x20 ay ls --json                           # machine-readable list for scripts/agents\n",
            a.pid, a.pid, a.pid, a.pid, a.pid
        ));
    }
    if let Some(s) = first_stopped {
        hints.push_str(&format!(
            "  ay restart {}             # restart stopped agent\n",
            s.pid
        ));
    }
    write_stderr(&hints);

    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// 2. `ay ps`
// ---------------------------------------------------------------------------

const PS_HELP: &str = "\
Usage: ay ps [keyword] [options]

Per-agent resource usage, rolled up across each agent's whole process tree
(wrapper + CLI + pty hosts + subagents). Local-only; use `ay ls` for the
fleet view and per-agent prompts.

Options:
      --all               Include exited agents
      --json              Output as JSON
      --sort <key>        Sort rows: rss | cpu | procs | pid (default: rss)
      --tree              Forest order with ├─ rails and Σ subtree columns
      --interval <sec>    CPU sampling window in seconds (default: 1)
      --cwd <dir>         Restrict to agents whose cwd starts with dir
  -h, --help              Show this help
";

fn human_bytes(bytes: Option<u64>) -> String {
    let Some(b) = bytes else {
        return "-".to_string();
    };
    const KIB: f64 = 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    let bf = b as f64;
    if bf >= GIB {
        format!("{:.1}Gi", bf / GIB)
    } else if bf >= MIB {
        format!("{:.1}Mi", bf / MIB)
    } else if bf >= KIB {
        format!("{:.0}Ki", bf / KIB)
    } else {
        format!("{b}B")
    }
}

fn repo_label(cwd: &str) -> String {
    let parts: Vec<&str> = cwd.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    if let Some(pos) = parts.iter().rposition(|&p| p == "tree") {
        if pos > 0 {
            return parts[pos - 1].to_string();
        }
    }
    parts
        .last()
        .map(|s| (*s).to_string())
        .unwrap_or_else(|| shorten_path(cwd))
}

#[derive(Debug, Clone, Default)]
struct RolledTree {
    rss: u64,
    cpu_percent: f64,
    procs: usize,
}

fn rollup_members(
    members: &HashSet<u32>,
    first: &HashMap<u32, ProcSample>,
    second: &HashMap<u32, ProcSample>,
    elapsed_secs: f64,
) -> RolledTree {
    let mut rss = 0u64;
    let mut cpu_delta = 0.0f64;
    let mut count = 0usize;
    for &pid in members {
        let Some(now) = second.get(&pid) else {
            continue;
        };
        count += 1;
        rss = rss.saturating_add(now.rss);
        let Some(before) = first.get(&pid) else {
            continue;
        };
        let reused = !before.start_token.is_empty()
            && !now.start_token.is_empty()
            && before.start_token != now.start_token;
        if !reused {
            cpu_delta += (now.cpu_seconds - before.cpu_seconds).max(0.0);
        }
    }
    let cpu_percent = if elapsed_secs > 0.0 {
        (cpu_delta / elapsed_secs) * 100.0
    } else {
        0.0
    };
    RolledTree {
        rss,
        cpu_percent,
        procs: count,
    }
}

#[derive(Debug, Clone, Serialize)]
struct SystemSnapshot {
    ncpu: usize,
    load: Option<[f64; 3]>,
    #[serde(rename = "memTotalBytes")]
    mem_total_bytes: Option<u64>,
    #[serde(rename = "memAvailableBytes")]
    mem_available_bytes: Option<u64>,
    #[serde(rename = "swapTotalBytes")]
    swap_total_bytes: Option<u64>,
    #[serde(rename = "swapFreeBytes")]
    swap_free_bytes: Option<u64>,
    zombies: usize,
}

fn read_loadavg() -> Option<[f64; 3]> {
    #[cfg(unix)]
    {
        let mut avg = [0.0f64; 3];
        // SAFETY: getloadavg writes at most 3 doubles into avg.
        let n = unsafe { libc::getloadavg(avg.as_mut_ptr(), 3) };
        if n == 3 {
            return Some(avg);
        }
        None
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn collect_system_snapshot() -> SystemSnapshot {
    let ncpu = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let mem = host_stats::mem_stats();
    SystemSnapshot {
        ncpu,
        load: read_loadavg(),
        mem_total_bytes: (mem.total > 0).then_some(mem.total),
        mem_available_bytes: (mem.available > 0).then_some(mem.available),
        swap_total_bytes: None,
        swap_free_bytes: None,
        zombies: 0,
    }
}

fn format_system_line(sys: &SystemSnapshot) -> String {
    let mut bits = Vec::new();
    if let Some([one, five, fifteen]) = sys.load {
        let ratio = one / (sys.ncpu.max(1) as f64);
        bits.push(format!(
            "load {:.2} {:.2} {:.2} ({} cpu, {:.1}x)",
            one, five, fifteen, sys.ncpu, ratio
        ));
    }
    if let Some(total) = sys.mem_total_bytes {
        let used = sys.mem_available_bytes.map(|a| total.saturating_sub(a));
        bits.push(format!(
            "mem {}/{}",
            human_bytes(used),
            human_bytes(Some(total))
        ));
    }
    bits.join("   ")
}

pub fn run_ps(args: &[String]) -> CliOutcome {
    let mut all = false;
    let mut json_out = false;
    let mut tree = false;
    let mut sort_key = "rss".to_string();
    let mut interval_secs = 1.0f64;
    let mut cwd_scope: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--all" => all = true,
            "--json" => json_out = true,
            "--tree" => tree = true,
            "--sort" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay ps: --sort requires a value (rss|cpu|procs|pid)\n");
                    return CliOutcome::Exit(1);
                };
                sort_key = v.clone();
                i += 1;
            }
            _ if a.starts_with("--sort=") => {
                sort_key = a["--sort=".len()..].to_string();
            }
            "--interval" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay ps: --interval requires a number\n");
                    return CliOutcome::Exit(1);
                };
                if let Ok(n) = v.parse::<f64>() {
                    if n.is_finite() {
                        interval_secs = n;
                    }
                }
                i += 1;
            }
            _ if a.starts_with("--interval=") => {
                if let Ok(n) = a["--interval=".len()..].parse::<f64>() {
                    if n.is_finite() {
                        interval_secs = n;
                    }
                }
            }
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay ps: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--procs" | "--remote" => return CliOutcome::HandBack,
            _ if a.starts_with("--remote=") => return CliOutcome::HandBack,
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(PS_HELP);
        return CliOutcome::Exit(0);
    }

    let keyword = if positionals.is_empty() {
        None
    } else {
        Some(positionals.join(" "))
    };

    let records = list_records(
        keyword.as_deref(),
        &ListOpts {
            all,
            active: false,
            latest: false,
            cwd_scope,
        },
    );

    if records.is_empty() {
        if json_out {
            let sys = collect_system_snapshot();
            let payload = json!({
                "system": sys,
                "agents": [],
                "unattributed": { "rssBytes": 0, "cpuPercent": 0.0, "procs": 0 },
            });
            write_stdout(&format!(
                "{}\n",
                serde_json::to_string_pretty(&payload).unwrap_or_default()
            ));
            return CliOutcome::Exit(0);
        }
        match keyword {
            Some(kw) => write_stderr(&format!("no agents matched \"{kw}\"\n")),
            None => write_stderr("no running agents\n"),
        }
        return CliOutcome::Exit(0);
    }

    let flat = flatten_forest(&records);
    let window_ms = (interval_secs * 1000.0).max(100.0) as u64;

    let t0 = Instant::now();
    let first = snapshot_procs();
    std::thread::sleep(Duration::from_millis(window_ms));
    let second = snapshot_procs();
    let elapsed = t0.elapsed().as_secs_f64();

    let kids = build_child_index(&second);
    let mut claimed: HashSet<u32> = HashSet::new();
    let mut tree_map: HashMap<u32, RolledTree> = HashMap::new();

    // Claim deepest-first so a parent does not swallow a nested subagent.
    for f in flat.iter().rev() {
        let pid = f.record.record.pid;
        if second.contains_key(&pid) {
            let members = descendants_of(pid, &kids, &claimed);
            let rolled = rollup_members(&members, &first, &second, elapsed);
            claimed.extend(members);
            tree_map.insert(pid, rolled);
        }
    }

    let unattributed_pids: HashSet<u32> = second
        .keys()
        .copied()
        .filter(|p| !claimed.contains(p))
        .collect();
    let unattributed = rollup_members(&unattributed_pids, &first, &second, elapsed);

    struct PsRow {
        pid: u32,
        cli: String,
        status: String,
        cwd: String,
        repo: String,
        stats: RolledTree,
        prefix: String,
        depth: usize,
        subtree: Option<RolledTree>,
    }

    let mut rows: Vec<PsRow> = flat
        .iter()
        .map(|f| {
            let r = f.record;
            let live = derive_live_state(r);
            PsRow {
                pid: r.record.pid,
                cli: r.record.cli.clone(),
                status: live.state.to_string(),
                cwd: r.record.cwd.clone(),
                repo: repo_label(&r.record.cwd),
                stats: tree_map.get(&r.record.pid).cloned().unwrap_or_default(),
                prefix: f.prefix.clone(),
                depth: f.depth,
                subtree: None,
            }
        })
        .collect();

    if tree {
        for i in 0..rows.len() {
            let depth = rows[i].depth;
            let mut rss = rows[i].stats.rss;
            let mut cpu = rows[i].stats.cpu_percent;
            let mut procs = rows[i].stats.procs;
            let mut found = false;
            for r in rows.iter().skip(i + 1) {
                if r.depth <= depth {
                    break;
                }
                found = true;
                rss = rss.saturating_add(r.stats.rss);
                cpu += r.stats.cpu_percent;
                procs += r.stats.procs;
            }
            if found {
                rows[i].subtree = Some(RolledTree {
                    rss,
                    cpu_percent: cpu,
                    procs,
                });
            }
        }
    } else {
        match sort_key.as_str() {
            "cpu" => rows.sort_by(|a, b| {
                b.stats
                    .cpu_percent
                    .partial_cmp(&a.stats.cpu_percent)
                    .unwrap_or(std::cmp::Ordering::Equal)
            }),
            "procs" => rows.sort_by(|a, b| b.stats.procs.cmp(&a.stats.procs)),
            "pid" => rows.sort_by(|a, b| a.pid.cmp(&b.pid)),
            _ => rows.sort_by(|a, b| b.stats.rss.cmp(&a.stats.rss)),
        }
    }

    let sys = collect_system_snapshot();

    if json_out {
        let round2 = |v: f64| (v * 100.0).round() / 100.0;
        let agents: Vec<Value> = rows
            .iter()
            .map(|r| {
                json!({
                    "pid": r.pid,
                    "cli": r.cli,
                    "status": r.status,
                    "cwd": r.cwd,
                    "rssBytes": r.stats.rss,
                    "cpuPercent": round2(r.stats.cpu_percent),
                    "procs": r.stats.procs,
                    "self": false,
                })
            })
            .collect();
        let payload = json!({
            "system": sys,
            "agents": agents,
            "unattributed": {
                "rssBytes": unattributed.rss,
                "cpuPercent": round2(unattributed.cpu_percent),
                "procs": unattributed.procs,
            },
        });
        write_stdout(&format!(
            "{}\n",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        ));
        return CliOutcome::Exit(0);
    }

    let header = format_system_line(&sys);
    let mut out = String::new();
    if !header.is_empty() {
        out.push_str(&format!(" {header}\n\n"));
    }

    struct Cell {
        pid: String,
        cli: String,
        status: String,
        cpu: String,
        rss: String,
        procs: String,
        scpu: String,
        srss: String,
        sprocs: String,
        repo: String,
        cwd: String,
    }

    let mut cells: Vec<Cell> = rows
        .iter()
        .map(|r| Cell {
            pid: format!("{}{}", if tree { r.prefix.as_str() } else { "" }, r.pid),
            cli: r.cli.clone(),
            status: r.status.clone(),
            cpu: format!("{:.1}", r.stats.cpu_percent),
            rss: human_bytes(Some(r.stats.rss)),
            procs: r.stats.procs.to_string(),
            scpu: r
                .subtree
                .as_ref()
                .map(|s| format!("{:.1}", s.cpu_percent))
                .unwrap_or_default(),
            srss: r
                .subtree
                .as_ref()
                .map(|s| human_bytes(Some(s.rss)))
                .unwrap_or_default(),
            sprocs: r
                .subtree
                .as_ref()
                .map(|s| s.procs.to_string())
                .unwrap_or_default(),
            repo: r.repo.clone(),
            cwd: shorten_path(&r.cwd),
        })
        .collect();

    if unattributed.procs > 0 {
        cells.push(Cell {
            pid: "-".into(),
            cli: "unmanaged".into(),
            status: "-".into(),
            cpu: format!("{:.1}", unattributed.cpu_percent),
            rss: human_bytes(Some(unattributed.rss)),
            procs: unattributed.procs.to_string(),
            scpu: String::new(),
            srss: String::new(),
            sprocs: String::new(),
            repo: "-".into(),
            cwd: "-".into(),
        });
    }

    let w_pid = cells
        .iter()
        .map(|c| c.pid.chars().count())
        .max()
        .unwrap_or(0)
        .max(3);
    let w_cli = cells.iter().map(|c| c.cli.len()).max().unwrap_or(0).max(3);
    let w_status = cells
        .iter()
        .map(|c| c.status.len())
        .max()
        .unwrap_or(0)
        .max(6);
    let w_cpu = cells.iter().map(|c| c.cpu.len()).max().unwrap_or(0).max(5);
    let w_rss = cells.iter().map(|c| c.rss.len()).max().unwrap_or(0).max(5);
    let w_procs = cells
        .iter()
        .map(|c| c.procs.len())
        .max()
        .unwrap_or(0)
        .max(5);
    let w_scpu = cells.iter().map(|c| c.scpu.len()).max().unwrap_or(0).max(5);
    let w_srss = cells.iter().map(|c| c.srss.len()).max().unwrap_or(0).max(5);
    let w_sprocs = cells
        .iter()
        .map(|c| c.sprocs.len())
        .max()
        .unwrap_or(0)
        .max(6);
    let w_repo = cells.iter().map(|c| c.repo.len()).max().unwrap_or(0).max(4);

    let fmt_line = |c: &Cell| -> String {
        if tree {
            format!(
                "{}  {}  {}  {}  {}  {}  {}  {}  {}  {}  {}\n",
                pad_end(&c.pid, w_pid),
                pad_end(&c.cli, w_cli),
                pad_end(&c.status, w_status),
                pad_start(&c.cpu, w_cpu),
                pad_start(&c.rss, w_rss),
                pad_start(&c.procs, w_procs),
                pad_start(&c.scpu, w_scpu),
                pad_start(&c.srss, w_srss),
                pad_start(&c.sprocs, w_sprocs),
                pad_end(&c.repo, w_repo),
                c.cwd
            )
        } else {
            format!(
                "{}  {}  {}  {}  {}  {}  {}  {}\n",
                pad_end(&c.pid, w_pid),
                pad_end(&c.cli, w_cli),
                pad_end(&c.status, w_status),
                pad_start(&c.cpu, w_cpu),
                pad_start(&c.rss, w_rss),
                pad_start(&c.procs, w_procs),
                pad_end(&c.repo, w_repo),
                c.cwd
            )
        }
    };

    out.push_str(&fmt_line(&Cell {
        pid: "PID".into(),
        cli: "CLI".into(),
        status: "STATUS".into(),
        cpu: "CPU%".into(),
        rss: "RSS".into(),
        procs: "PROCS".into(),
        scpu: "ΣCPU%".into(),
        srss: "ΣRSS".into(),
        sprocs: "ΣPROCS".into(),
        repo: "REPO".into(),
        cwd: "CWD".into(),
    }));
    for c in &cells {
        out.push_str(&fmt_line(c));
    }
    write_stdout(&out);
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// 3. `ay status <kw...>`
// ---------------------------------------------------------------------------

const STATUS_HELP: &str = "\
Usage: ay status <keyword...> [options]

Emit a JSON status snapshot for a matched agent (state, activity, pending question, note).

Options:
      --json         Output as JSON (default)
      --all          Include exited agents (default: true)
      --latest       Use most recent match
      --cwd <dir>    Restrict to agents under this dir
  -w, --watch        Stream changes as JSON
      --wait         Block until agent needs attention (needs_input | idle | stopped)
      --wait-idle    Block until state == idle
  -h, --help         Show this help
";

fn build_status_snapshot(rec: &EnrichedRecord) -> Value {
    let live = derive_live_state(rec);
    let notes = read_notes();
    let note = notes.get(&rec.record.pid).cloned();
    let mut snap = json!({
        "pid": rec.record.pid,
        "cli": rec.record.cli,
        "mode": rec.record.mode,
        "cwd": rec.record.cwd,
        "workdir": rec.workdir,
        "workdir_source": rec.workdir_source,
        "state": live.state,
        "activity": live.activity,
        "question": live.question,
        "note": note,
        "log_mtime_ms": live.log_mtime_ms,
        "started_at": rec.record.started_at,
        "age_ms": now_ms().saturating_sub(rec.record.started_at),
        "exit_code": rec.record.exit_code,
        "exit_reason": rec.record.exit_reason,
        "log_file": rec.record.log_file,
    });
    if let Some(obj) = snap.as_object_mut() {
        if let Some(c) = live.cost_usd {
            obj.insert("cost_usd".into(), json!(c));
        }
        if let Some(pr) = live.pending_req {
            obj.insert("pending_req".into(), json!(pr));
        }
    }
    snap
}

pub fn run_status(args: &[String]) -> CliOutcome {
    let mut latest = false;
    let mut all = true;
    let mut cwd_scope: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--json" => {}
            "--all" => all = true,
            "--latest" => latest = true,
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay status: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "-w" | "--watch" | "--wait" | "--wait-idle" | "--timeout" | "--interval"
            | "--remote" => return CliOutcome::HandBack,
            _ if a.starts_with("--timeout=")
                || a.starts_with("--interval=")
                || a.starts_with("--remote=") =>
            {
                return CliOutcome::HandBack;
            }
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(STATUS_HELP);
        return CliOutcome::Exit(0);
    }

    let keyword = if positionals.is_empty() {
        None
    } else {
        Some(positionals.join(" "))
    };

    if let Some(ref kw) = keyword {
        let aliases = configured_remote_aliases();
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    } else {
        write_stderr("usage: ay status <keyword> [--watch | --wait | --wait-idle] [--timeout=Ns] [--cwd=DIR] [--latest]\n");
        return CliOutcome::Exit(1);
    }

    let record = match resolve_one(
        keyword.as_deref(),
        &ListOpts {
            all,
            active: false,
            latest,
            cwd_scope,
        },
    ) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("{msg}\n"));
            return CliOutcome::Exit(1);
        }
    };

    let snap = build_status_snapshot(&record);
    write_stdout(&format!("{snap}\n"));
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// 4. `ay cat` / `ay read` / `ay tail` / `ay head`
// ---------------------------------------------------------------------------

const READ_HELP: &str = "\
Usage: ay read/cat/tail/head <keyword...> [options]

Pagination (static read; render the log once, window the rendered lines):
  -n N                        number of lines (tail default: 16, or 10 above input box; head default: 96)
  --last N | --head N         last / first N lines
  --range A:B                 lines A..B (1-indexed, inclusive)
  --before-line L [--limit N] the page of N lines ending just above line L

Options:
      --plain        Line-buffered plain text for pipes/scripts
      --all          Include exited agents
      --latest       Use most recent match when multiple match
      --cwd <dir>    Restrict to agents under this dir
  -f, --follow       Follow log output (Ctrl-C to stop)
      --until TEXT   Follow until TEXT appears in output
  -h, --help         Show this help
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadWindow {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Default)]
pub struct WindowOpts<'a> {
    pub total: usize,
    pub lines: Option<&'a [String]>,
    pub mode: Option<ReadMode>,
    pub n: Option<usize>,
    pub last: Option<usize>,
    pub head: Option<usize>,
    pub range: Option<&'a str>,
    pub before_line: Option<usize>,
    pub limit: Option<usize>,
}

fn is_composer_top_rule(line: &str) -> bool {
    let trimmed = line.trim_start();
    let rest = trimmed
        .strip_prefix('╭')
        .or_else(|| trimmed.strip_prefix('┌'))
        .unwrap_or(trimmed);
    rest.chars()
        .take(3)
        .filter(|&c| c == '─' || c == '━')
        .count()
        == 3
}

fn is_subagent_bullet(c: char) -> bool {
    matches!(
        c,
        '●' | '○'
            | '◉'
            | '◎'
            | '✓'
            | '✔'
            | '✗'
            | '✘'
            | '✕'
            | '✖'
            | '◐'
            | '◑'
            | '◒'
            | '◓'
            | '◆'
            | '◇'
            | '▪'
            | '▫'
            | '\u{2800}'..='\u{28FF}'
    )
}

fn is_composer_prompt_row(line: &str) -> bool {
    let mut s = line.trim_start();
    if let Some(after_border) = s.strip_prefix('│') {
        s = after_border.trim_start();
    }
    let Some(first) = s.chars().next() else {
        return false;
    };
    if !matches!(first, '>' | '❯' | '›') {
        return false;
    }
    let rest = &s[first.len_utf8()..];
    if let Some(next) = rest.chars().next() {
        if !next.is_whitespace() {
            return false;
        }
    }
    let after = rest.trim_start();
    if let Some(ch) = after.chars().next() {
        if is_subagent_bullet(ch) {
            return false;
        }
    }
    true
}

fn find_input_box_top(lines: &[String]) -> Option<usize> {
    let mut bottom = lines.len();
    while bottom > 0 && lines[bottom - 1].trim().is_empty() {
        bottom -= 1;
    }
    if bottom == 0 {
        return None;
    }

    // 1. Boxed composer (agy / claude / gemini): last top-border rule directly
    //    above a prompt row (`>` / `❯` / `›`, excluding subagent rows like `> ● ...`).
    if bottom >= 2 {
        let search_start = bottom.saturating_sub(TAIL_BOXED_SEARCH_ROWS);
        for i in (search_start..bottom - 1).rev() {
            if is_composer_top_rule(&lines[i]) && is_composer_prompt_row(&lines[i + 1]) {
                return Some(i);
            }
        }
    }

    // 2. Standalone unboxed prompt row (e.g. codex `›` or plain `❯`/`>`)
    //    in the bottom region.
    let search_start = bottom.saturating_sub(TAIL_PROMPT_SEARCH_ROWS);
    for i in (search_start..bottom).rev() {
        if is_composer_prompt_row(&lines[i]) {
            return Some(i);
        }
    }

    None
}

/// Compute the smart default slice for `ay tail` when no explicit window flag
/// (`-n` / `--last` / `--head` / `--range` / `--before-line`) is provided:
/// - If an input box / composer is detected near the bottom, start 10 lines
///   above its top row through the very last line (preserving all subagent and
///   footer rows below the composer).
/// - Otherwise, return the last 16 lines.
pub fn default_tail_slice(lines: &[String]) -> (usize, &[String]) {
    let start = match find_input_box_top(lines) {
        Some(top) => top.saturating_sub(TAIL_CONTEXT_ABOVE_COMPOSER),
        None => lines.len().saturating_sub(TAIL_DEFAULT_LINES),
    };
    (start, &lines[start..])
}

/// Resolve `[start, end)` (0-indexed half-open) into rendered lines.
/// Mirrors `resolveReadWindow` in `ts/subcommands.ts`.
pub fn resolve_read_window(opts: &WindowOpts<'_>) -> ReadWindow {
    let total = opts.total;
    let clamp = |v: usize| v.min(total);
    let pos = |v: Option<usize>| v.filter(|&x| x > 0);

    if let Some(range) = opts.range.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((a_s, b_s)) = range.split_once(':') {
            if let (Ok(a), Ok(b)) = (a_s.parse::<usize>(), b_s.parse::<usize>()) {
                let lo = a.min(b);
                let hi = a.max(b);
                return ReadWindow {
                    start: clamp(lo.saturating_sub(1)),
                    end: clamp(hi),
                };
            }
        }
    }

    if let Some(before) = opts.before_line {
        let limit = pos(opts.limit).unwrap_or(READ_PAGE_DEFAULT);
        let end = clamp(before.saturating_sub(1));
        return ReadWindow {
            start: clamp(end.saturating_sub(limit)),
            end,
        };
    }

    if let Some(head) = pos(opts.head) {
        return ReadWindow {
            start: 0,
            end: clamp(head),
        };
    }
    if let Some(last) = pos(opts.last) {
        return ReadWindow {
            start: clamp(total.saturating_sub(last)),
            end: total,
        };
    }

    let n = pos(opts.n);
    match opts.mode.unwrap_or(ReadMode::Cat) {
        ReadMode::Head => ReadWindow {
            start: 0,
            end: clamp(n.unwrap_or(READ_PAGE_DEFAULT)),
        },
        ReadMode::Tail => match n {
            Some(count) => ReadWindow {
                start: clamp(total.saturating_sub(count)),
                end: total,
            },
            None => {
                let start = match opts.lines {
                    Some(lines) => default_tail_slice(lines).0,
                    None => clamp(total.saturating_sub(TAIL_DEFAULT_LINES)),
                };
                ReadWindow {
                    start: clamp(start),
                    end: total,
                }
            }
        },
        ReadMode::Cat => ReadWindow {
            start: 0,
            end: total,
        },
    }
}

pub fn run_read(mode: ReadMode, args: &[String]) -> CliOutcome {
    let mut n: Option<usize> = None;
    let mut last: Option<usize> = None;
    let mut head: Option<usize> = None;
    let mut range: Option<String> = None;
    let mut before_line: Option<usize> = None;
    let mut limit: Option<usize> = None;
    let mut all = false;
    let mut latest = false;
    let mut cwd_scope: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let parse_usize = |s: &str, flag: &str| -> Result<usize, CliOutcome> {
        s.parse::<usize>().map_err(|_| {
            write_stderr(&format!("ay: invalid integer for {flag}: {s}\n"));
            CliOutcome::Exit(1)
        })
    };

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--plain" => {}
            "--all" => all = true,
            "--latest" => latest = true,
            "-n" | "--lines" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: -n requires a number\n");
                    return CliOutcome::Exit(1);
                };
                match parse_usize(v, "-n") {
                    Ok(x) => n = Some(x),
                    Err(o) => return o,
                }
                i += 1;
            }
            _ if a.starts_with("-n=") => match parse_usize(&a[3..], "-n") {
                Ok(x) => n = Some(x),
                Err(o) => return o,
            },
            _ if a.len() > 2
                && a.starts_with("-n")
                && a[2..].bytes().all(|b| b.is_ascii_digit()) =>
            {
                match parse_usize(&a[2..], "-n") {
                    Ok(x) => n = Some(x),
                    Err(o) => return o,
                }
            }
            "--last" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: --last requires a number\n");
                    return CliOutcome::Exit(1);
                };
                match parse_usize(v, "--last") {
                    Ok(x) => last = Some(x),
                    Err(o) => return o,
                }
                i += 1;
            }
            _ if a.starts_with("--last=") => match parse_usize(&a["--last=".len()..], "--last") {
                Ok(x) => last = Some(x),
                Err(o) => return o,
            },
            "--head" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: --head requires a number\n");
                    return CliOutcome::Exit(1);
                };
                match parse_usize(v, "--head") {
                    Ok(x) => head = Some(x),
                    Err(o) => return o,
                }
                i += 1;
            }
            _ if a.starts_with("--head=") => match parse_usize(&a["--head=".len()..], "--head") {
                Ok(x) => head = Some(x),
                Err(o) => return o,
            },
            "--range" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: --range requires A:B\n");
                    return CliOutcome::Exit(1);
                };
                range = Some(v.clone());
                i += 1;
            }
            _ if a.starts_with("--range=") => {
                range = Some(a["--range=".len()..].to_string());
            }
            "--before-line" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: --before-line requires a line number\n");
                    return CliOutcome::Exit(1);
                };
                match parse_usize(v, "--before-line") {
                    Ok(x) => before_line = Some(x),
                    Err(o) => return o,
                }
                i += 1;
            }
            _ if a.starts_with("--before-line=") => {
                match parse_usize(&a["--before-line=".len()..], "--before-line") {
                    Ok(x) => before_line = Some(x),
                    Err(o) => return o,
                }
            }
            "--limit" => {
                let Some(v) = args.get(i + 1) else {
                    write_stderr("ay: --limit requires a number\n");
                    return CliOutcome::Exit(1);
                };
                match parse_usize(v, "--limit") {
                    Ok(x) => limit = Some(x),
                    Err(o) => return o,
                }
                i += 1;
            }
            _ if a.starts_with("--limit=") => {
                match parse_usize(&a["--limit=".len()..], "--limit") {
                    Ok(x) => limit = Some(x),
                    Err(o) => return o,
                }
            }
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            // Follow / until / remote flags → clean JS hand-back.
            "-f"
            | "--follow"
            | "--until"
            | "--fail-on"
            | "--count"
            | "--regex"
            | "-i"
            | "--ignore-case"
            | "--timeout"
            | "--match-backlog"
            | "-q"
            | "--quiet"
            | "--reconnect-timeout"
            | "--remote" => return CliOutcome::HandBack,
            _ if a.starts_with("--until=")
                || a.starts_with("--fail-on=")
                || a.starts_with("--count=")
                || a.starts_with("--timeout=")
                || a.starts_with("--reconnect-timeout=")
                || a.starts_with("--remote=") =>
            {
                return CliOutcome::HandBack;
            }
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(READ_HELP);
        return CliOutcome::Exit(0);
    }

    let keyword = if positionals.is_empty() {
        None
    } else {
        Some(positionals.join(" "))
    };

    if let Some(ref kw) = keyword {
        let aliases = configured_remote_aliases();
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    }

    let record = match resolve_one(
        keyword.as_deref(),
        &ListOpts {
            all,
            active: false,
            latest,
            cwd_scope,
        },
    ) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("{msg}\n"));
            return CliOutcome::Exit(1);
        }
    };

    let Some(ref log_path) = record.record.log_file else {
        write_stderr(&format!(
            "pid {}: no log_file recorded\n",
            record.record.pid
        ));
        return CliOutcome::Exit(1);
    };

    record_read(record.record.pid);

    let meta = match fs::metadata(log_path) {
        Ok(m) => m,
        Err(_) => {
            write_stderr(&format!(
                "pid {}: log file not found at {log_path}\n",
                record.record.pid
            ));
            return CliOutcome::Exit(1);
        }
    };
    if !meta.is_file() {
        write_stderr(&format!(
            "pid {}: log path is not a file: {log_path}\n",
            record.record.pid
        ));
        return CliOutcome::Exit(1);
    }

    let buf = match read_file_tail(log_path, MAX_RENDER_BYTES) {
        Ok(b) => b,
        Err(e) => {
            write_stderr(&format!(
                "pid {}: failed to read log at {log_path}: {e}\n",
                record.record.pid
            ));
            return CliOutcome::Exit(1);
        }
    };

    let (cols, rows) = read_ptysize(record.record.pid)
        .or_else(|| record.record.wrapper_pid.and_then(read_ptysize))
        .unwrap_or((200, 50));
    let cols_u16 = u16::try_from(cols.clamp(1, u16::MAX as u32)).unwrap_or(200);
    let rows_u16 = u16::try_from(rows.clamp(1, u16::MAX as u32)).unwrap_or(50);

    let all_lines: Vec<String> = if record.record.mode.as_deref() == Some("stream") {
        let s = String::from_utf8_lossy(&buf);
        let trimmed = s.trim_end_matches('\n');
        if trimmed.is_empty() {
            Vec::new()
        } else {
            trimmed.split('\n').map(str::to_string).collect()
        }
    } else {
        vterm::render_text(&buf, rows_u16, cols_u16)
    };

    let total = all_lines.len();
    let win = resolve_read_window(&WindowOpts {
        total,
        lines: Some(&all_lines),
        mode: Some(mode),
        n,
        last,
        head,
        range: range.as_deref(),
        before_line,
        limit,
    });

    let notes = read_notes();
    let header = match notes.get(&record.record.pid) {
        Some(note) => format!(
            "[pid {}  {}  * {}]\n",
            record.record.pid,
            shorten_path(&record.record.cwd),
            note
        ),
        None => format!(
            "[pid {}  {}]\n",
            record.record.pid,
            shorten_path(&record.record.cwd)
        ),
    };
    write_stderr(&header);

    let rendered = all_lines[win.start..win.end].join("\n");
    if rendered.ends_with('\n') {
        write_stdout(&rendered);
    } else {
        write_stdout(&format!("{rendered}\n"));
    }

    let first_visible = win.start + 1;
    let shown = win.end.saturating_sub(win.start);
    let mut hints = String::from("\n  ay ls                                 # list all agents\n");
    if win.start > 0 {
        let page_sz = if shown > 0 { shown } else { READ_PAGE_DEFAULT };
        hints.push_str(&format!(
            "  ay read {} --before-line {} --limit {}   # older lines (page up)\n",
            record.record.pid, first_visible, page_sz
        ));
    }
    hints.push_str(&format!(
        "  ay read {} --range A:B            # lines A..B of {}\n\
         \x20 ay tail -f {}              # follow live output\n\
         \x20 ay send {} \"next: ...\"      # send a prompt\n",
        record.record.pid, total, record.record.pid, record.record.pid
    ));
    write_stderr(&hints);

    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// 5. `ay result <kw...>`
// ---------------------------------------------------------------------------

const RESULT_HELP: &str = "\
Usage: ay result <keyword...> [--wait] [--timeout Ns]
       ay result set ['<json>' | -]

Read a sub-agent's deposited structured completion envelope.

Exit codes:
  0  envelope found and emitted
  1  agent stopped without depositing a result
  2  no envelope yet and agent is still alive (or --wait timed out)

Options:
      --json         Output as JSON (default)
      --all          Include exited agents (default: true)
      --latest       Use most recent match
      --cwd <dir>    Restrict to agents under this dir
      --wait         Block until the agent deposits a result or exits
  -h, --help         Show this help
";

#[derive(Deserialize)]
struct StoredResult {
    written_at: Value,
    result: Value,
}

fn load_stored_result(pid: u32) -> Option<StoredResult> {
    let p = global_dir().join("results").join(format!("{pid}.json"));
    let raw = fs::read_to_string(p).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn run_result(args: &[String]) -> CliOutcome {
    if args.first().map(String::as_str) == Some("set") {
        return CliOutcome::HandBack;
    }

    let mut latest = false;
    let mut all = true;
    let mut cwd_scope: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--json" => {}
            "--all" => all = true,
            "--latest" => latest = true,
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay result: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--wait" | "--timeout" | "--interval" | "--remote" => return CliOutcome::HandBack,
            _ if a.starts_with("--timeout=")
                || a.starts_with("--interval=")
                || a.starts_with("--remote=") =>
            {
                return CliOutcome::HandBack;
            }
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(RESULT_HELP);
        return CliOutcome::Exit(0);
    }

    let keyword = if positionals.is_empty() {
        None
    } else {
        Some(positionals.join(" "))
    };
    if keyword.is_none() {
        write_stderr("usage: ay result <keyword> [--wait] | ay result set '<json>'\n");
        return CliOutcome::Exit(1);
    }
    if let Some(ref kw) = keyword {
        let aliases = configured_remote_aliases();
        if is_remote_keyword(kw, &aliases) {
            return CliOutcome::HandBack;
        }
    }

    let record = match resolve_one(
        keyword.as_deref(),
        &ListOpts {
            all,
            active: false,
            latest,
            cwd_scope,
        },
    ) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("{msg}\n"));
            return CliOutcome::Exit(1);
        }
    };

    if let Some(stored) = load_stored_result(record.record.pid) {
        let payload = json!({
            "pid": record.record.pid,
            "cli": record.record.cli,
            "cwd": record.record.cwd,
            "found": true,
            "written_at": stored.written_at,
            "result": stored.result,
        });
        write_stdout(&format!("{payload}\n"));
        return CliOutcome::Exit(0);
    }

    let live = derive_live_state(&record);
    if live.state == "stopped" || live.state == "unreachable" {
        if let Some(stored) = load_stored_result(record.record.pid) {
            let payload = json!({
                "pid": record.record.pid,
                "cli": record.record.cli,
                "cwd": record.record.cwd,
                "found": true,
                "written_at": stored.written_at,
                "result": stored.result,
            });
            write_stdout(&format!("{payload}\n"));
            return CliOutcome::Exit(0);
        }
        let payload = json!({
            "pid": record.record.pid,
            "cli": record.record.cli,
            "cwd": record.record.cwd,
            "found": false,
            "state": live.state,
        });
        write_stdout(&format!("{payload}\n"));
        return CliOutcome::Exit(1);
    }

    let payload = json!({
        "pid": record.record.pid,
        "cli": record.record.cli,
        "cwd": record.record.cwd,
        "found": false,
        "state": live.state,
    });
    write_stdout(&format!("{payload}\n"));
    CliOutcome::Exit(2)
}

// ---------------------------------------------------------------------------
// 6. `ay note <kw> [text...]`
// ---------------------------------------------------------------------------

const NOTE_HELP: &str = "\
Usage: ay note <keyword> [\"note text\"]
       ay note <keyword> --clear

Set or clear a human-readable note on an agent (shown in `ay ls` and `ay status`).
Omit text (or pass --clear) to clear the note.

Options:
      --clear        Clear the note for the matched agent
      --json         Output result as JSON
      --latest       Use most recent match when multiple match
      --cwd <dir>    Restrict to agents under this dir
  -h, --help         Show this help
";

pub fn run_note(args: &[String]) -> CliOutcome {
    let mut clear = false;
    let mut json_out = false;
    let mut latest = false;
    let mut cwd_scope: Option<String> = None;
    let mut help = false;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-h" | "--help" => help = true,
            "--clear" => clear = true,
            "--json" => json_out = true,
            "--latest" => latest = true,
            "--cwd" => {
                let Some(val) = args.get(i + 1) else {
                    write_stderr("ay note: --cwd requires a directory\n");
                    return CliOutcome::Exit(1);
                };
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
                i += 1;
            }
            _ if a.starts_with("--cwd=") => {
                let val = &a["--cwd=".len()..];
                let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
                cwd_scope = Some(
                    lexical_resolve(&base, Path::new(val))
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            "--remote" => return CliOutcome::HandBack,
            _ if a.starts_with("--remote=") => return CliOutcome::HandBack,
            "--" => {
                positionals.extend(args[i + 1..].iter().cloned());
                break;
            }
            _ if a.starts_with('-') => return CliOutcome::HandBack,
            _ => positionals.push(a.to_string()),
        }
        i += 1;
    }

    if help {
        write_stdout(NOTE_HELP);
        return CliOutcome::Exit(0);
    }

    let Some(keyword) = positionals.first().cloned() else {
        write_stderr("usage: ay note <keyword> [\"note text\"]  (omit text to clear)\n");
        return CliOutcome::Exit(1);
    };

    let aliases = configured_remote_aliases();
    if is_remote_keyword(&keyword, &aliases) {
        return CliOutcome::HandBack;
    }

    let record = match resolve_one(
        Some(&keyword),
        &ListOpts {
            all: true,
            active: false,
            latest,
            cwd_scope,
        },
    ) {
        Ok(r) => r,
        Err(ResolveError::HandBack) => return CliOutcome::HandBack,
        Err(ResolveError::Message(msg)) => {
            write_stderr(&format!("{msg}\n"));
            return CliOutcome::Exit(1);
        }
    };

    let note_text = if clear {
        String::new()
    } else {
        positionals[1..].join(" ")
    };

    if note_text.is_empty() {
        if let Err(e) = write_note(record.record.pid, "").and_then(|_| compact_notes()) {
            write_stderr(&format!("ay note: failed to clear note: {e}\n"));
            return CliOutcome::Exit(1);
        }
        if json_out {
            write_stdout(&format!(
                "{}\n",
                json!({ "pid": record.record.pid, "note": Value::Null, "cleared": true })
            ));
        } else {
            write_stdout(&format!("cleared note for pid {}\n", record.record.pid));
        }
        return CliOutcome::Exit(0);
    }

    if let Err(e) = write_note(record.record.pid, &note_text) {
        write_stderr(&format!("ay note: failed to write note: {e}\n"));
        return CliOutcome::Exit(1);
    }
    if json_out {
        write_stdout(&format!(
            "{}\n",
            json!({ "pid": record.record.pid, "note": note_text })
        ));
    } else {
        write_stdout(&format!(
            "note set for pid {}: {}\n",
            record.record.pid, note_text
        ));
        write_stderr("\n  ay ls   # see updated note in list\n");
    }
    CliOutcome::Exit(0)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log_files::ENV_LOCK;

    fn sample_record(
        pid: u32,
        cli: &str,
        cwd: &str,
        prompt: Option<&str>,
        agent_id: Option<&str>,
        status: &str,
    ) -> EnrichedRecord {
        EnrichedRecord {
            record: PidRecord {
                mode: None,
                pid,
                cli: cli.to_string(),
                prompt: prompt.map(str::to_string),
                cwd: cwd.to_string(),
                log_file: None,
                fifo_file: None,
                status: status.to_string(),
                unresponsive: false,
                exit_code: if status == "exited" { Some(0) } else { None },
                exit_reason: if status == "exited" {
                    Some("completed".to_string())
                } else {
                    None
                },
                started_at: 1_700_000_000_000 + pid as i64,
                wrapper_pid: Some(pid),
                parent_pid: None,
                agent_id: agent_id.map(str::to_string),
                sender_token_hash: None,
                title: None,
                permissions: None,
                quota_wait: None,
            },
            workdir: cwd.to_string(),
            workdir_source: "spawn",
            workdir_at: None,
        }
    }

    fn with_temp_home<F: FnOnce(&Path)>(f: F) {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());
        f(dir.path());
        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn match_keyword_single_and_multi_token() {
        let r1 = sample_record(
            1001,
            "agy",
            "/tmp/demo/rechrome/tree/main",
            Some("fix extension build"),
            Some("a1b2c3d4e5f6"),
            "active",
        );
        let r2 = sample_record(
            1002,
            "claude",
            "/tmp/demo/rechrome/tree/main",
            Some("review docs"),
            Some("fedcba987654"),
            "active",
        );

        // Single-token matches
        assert!(match_keyword(&r1, "1001", None));
        assert!(!match_keyword(&r2, "1001", None));
        assert!(match_keyword(&r1, "a1b2c3d4e5f6", None));
        assert!(match_keyword(&r1, "a1b2", None));
        assert!(match_keyword(&r1, "rechrome", None));
        assert!(match_keyword(&r1, "agy", None));
        assert!(match_keyword(&r1, "extension", None));
        assert!(match_keyword(
            &r1,
            ".",
            Some(Path::new("/tmp/demo/rechrome/tree/main"))
        ));
        assert!(!match_keyword(&r1, ".", Some(Path::new("/tmp/other"))));

        // Multi-token: both tokens must match across fields
        assert!(match_keyword(&r1, "rechrome agy", None));
        assert!(!match_keyword(&r2, "rechrome agy", None));
        assert!(match_keyword(&r2, "rechrome claude", None));
        assert!(match_keyword(&r1, "agy extension", None));
        assert!(!match_keyword(&r1, "agy nonexistent", None));
        // Full phrase match
        assert!(match_keyword(&r1, "fix extension", None));
    }

    #[test]
    fn suggest_agents_includes_cli_in_scoring_and_output() {
        let records = vec![
            sample_record(
                2001,
                "claude",
                "/tmp/demo/alpha",
                None,
                Some("111111111111"),
                "active",
            ),
            sample_record(
                2002,
                "codex",
                "/tmp/demo/beta",
                None,
                Some("222222222222"),
                "active",
            ),
        ];
        // Typo on cli name ("claud") should suggest the claude agent
        let near = suggest_agents(&records, "claud", 3);
        assert_eq!(near.len(), 1);
        assert_eq!(near[0].record.pid, 2001);

        let formatted = format_suggestions(&near);
        assert!(formatted.contains("closest live agents:"));
        assert!(formatted.contains("2001"));
        assert!(formatted.contains("claude"));
        assert!(formatted.contains("111111111111"));
    }

    #[test]
    fn resolve_read_window_precedence_and_bounds() {
        // Explicit --range A:B (1-indexed inclusive)
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 100,
                mode: Some(ReadMode::Tail),
                range: Some("10:20"),
                ..Default::default()
            }),
            ReadWindow { start: 9, end: 20 }
        );
        // --before-line + --limit
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 200,
                mode: Some(ReadMode::Cat),
                before_line: Some(105),
                limit: Some(20),
                ..Default::default()
            }),
            ReadWindow {
                start: 84,
                end: 104
            }
        );
        // tail default (16 lines when no input box is present)
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 150,
                mode: Some(ReadMode::Tail),
                ..Default::default()
            }),
            ReadWindow {
                start: 134,
                end: 150
            }
        );
        // tail explicit -n 50 still returns last 50 lines
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 150,
                mode: Some(ReadMode::Tail),
                n: Some(50),
                ..Default::default()
            }),
            ReadWindow {
                start: 100,
                end: 150
            }
        );
        // head default still 96 lines
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 150,
                mode: Some(ReadMode::Head),
                ..Default::default()
            }),
            ReadWindow { start: 0, end: 96 }
        );
        // head with -n 10
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 150,
                mode: Some(ReadMode::Head),
                n: Some(10),
                ..Default::default()
            }),
            ReadWindow { start: 0, end: 10 }
        );
        // cat default = all lines
        assert_eq!(
            resolve_read_window(&WindowOpts {
                total: 150,
                mode: Some(ReadMode::Cat),
                ..Default::default()
            }),
            ReadWindow { start: 0, end: 150 }
        );
    }

    #[test]
    fn default_tail_slice_smart_window() {
        // 1. No input box -> last 16 lines
        let plain: Vec<String> = (1..=40).map(|i| format!("log line {i}")).collect();
        let (start, slice) = default_tail_slice(&plain);
        assert_eq!(start, 24);
        assert_eq!(slice.len(), 16);
        assert_eq!(slice.first().map(String::as_str), Some("log line 25"));
        assert_eq!(slice.last().map(String::as_str), Some("log line 40"));

        // 2. Boxed composer with subagent rows below -> starts 10 lines above
        //    the top rule and preserves ALL subagent/footer rows through the end,
        //    never mistaking `> ● Agent(...)` below the composer for the composer top.
        let mut boxed: Vec<String> = (1..=30).map(|i| format!("output {i}")).collect();
        let composer_top = boxed.len(); // index 30
        boxed.push("────────────────────────────────────────".to_string());
        boxed.push("> ".to_string());
        boxed.push("────────────────────────────────────────".to_string());
        boxed.push("> ● Agent(Researcher) running...".to_string());
        boxed.push("  ● Agent(Builder) running...".to_string());
        boxed.push("  ● Agent(Tester) running...".to_string());
        boxed.push("  ● Agent(Reviewer) idle".to_string());
        boxed.push("  Auto mode · 4 agents".to_string());

        let (start, slice) = default_tail_slice(&boxed);
        assert_eq!(start, composer_top - 10);
        assert_eq!(slice.first().map(String::as_str), Some("output 21"));
        assert_eq!(
            slice.last().map(String::as_str),
            Some("  Auto mode · 4 agents")
        );
        assert!(slice.iter().any(|l| l.contains("> ● Agent(Researcher)")));
        assert!(slice.iter().any(|l| l.contains("● Agent(Reviewer)")));

        // resolve_read_window integrates default_tail_slice when no explicit flag is set,
        // and explicit -n 50 bypasses it.
        let win_default = resolve_read_window(&WindowOpts {
            total: boxed.len(),
            lines: Some(&boxed),
            mode: Some(ReadMode::Tail),
            ..Default::default()
        });
        assert_eq!(
            win_default,
            ReadWindow {
                start: composer_top - 10,
                end: boxed.len()
            }
        );
        let win_explicit = resolve_read_window(&WindowOpts {
            total: boxed.len(),
            lines: Some(&boxed),
            mode: Some(ReadMode::Tail),
            n: Some(50),
            ..Default::default()
        });
        assert_eq!(
            win_explicit,
            ReadWindow {
                start: 0,
                end: boxed.len()
            }
        );

        // 3. Standalone unboxed prompt row (e.g. codex `›`) -> starts 10 lines above it
        let mut unboxed: Vec<String> = (1..=30).map(|i| format!("step {i}")).collect();
        let prompt_idx = unboxed.len(); // index 30
        unboxed.push("› next prompt".to_string());
        unboxed.push("  ⏎ send · 80% context left".to_string());
        let (start, slice) = default_tail_slice(&unboxed);
        assert_eq!(start, prompt_idx - 10);
        assert_eq!(slice.first().map(String::as_str), Some("step 21"));
        assert_eq!(
            slice.last().map(String::as_str),
            Some("  ⏎ send · 80% context left")
        );
    }

    #[test]
    fn ls_local_and_handback_flags() {
        with_temp_home(|home| {
            // Empty home, --local --json succeeds natively
            assert_eq!(
                run_ls(&["--local".into(), "--json".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(run_ls(&["--help".into()]), CliOutcome::Exit(0));

            // Remote / streaming flags hand back
            assert_eq!(run_ls(&["--watch".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--hosts".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--all-remotes".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--all-hosts".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--waitFor=all".into()]), CliOutcome::HandBack);
            assert_eq!(
                run_ls(&["--remote".into(), "host-a".into()]),
                CliOutcome::HandBack
            );

            // When remotes.yaml has a configured remote, plain `ay ls` hands back,
            // while `ay ls --local` stays native.
            fs::write(
                home.join("remotes.yaml"),
                "remotes:\n  host-a:\n    url: http://example.com:7432\n    token: secret\n",
            )
            .unwrap();
            assert_eq!(run_ls(&[]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["host-a".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--local".into()]), CliOutcome::Exit(0));
            assert_eq!(run_ls(&["--json".into()]), CliOutcome::Exit(0));
            assert_eq!(
                run_ls(&["--local".into(), "--idle-over".into(), "1h".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                run_ls(&["--idle-over".into(), "soon".into()]),
                CliOutcome::Exit(2)
            );
            assert_eq!(run_ls(&["--idle-over".into()]), CliOutcome::Exit(2));
            assert_eq!(
                run_ls(&["--idle-over".into(), "1h".into(), "--hosts".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(
                run_ls(&["--idle-over".into(), "1h".into(), "--watch".into()]),
                CliOutcome::HandBack
            );
        });
    }

    #[test]
    fn ls_idle_helpers_and_json_fields() {
        const H: i64 = 3_600_000;
        const D: i64 = 24 * H;

        // parse_idle_over matches ts/lsIdle.ts
        assert_eq!(parse_idle_over("7d"), Some(7 * D));
        assert_eq!(parse_idle_over("3h"), Some(3 * H));
        assert_eq!(parse_idle_over("90m"), Some(90 * 60_000));
        assert_eq!(parse_idle_over(" 30s "), Some(30_000));
        assert_eq!(parse_idle_over("120"), Some(120_000));
        assert_eq!(parse_idle_over("1.5h"), Some(5_400_000));
        for bad in ["", "soon", "0", "0s", "-5m", "10x", "0.0001", "0.1ms"] {
            assert_eq!(parse_idle_over(bad), None, "should reject {bad:?}");
        }

        // pick_last_active
        assert_eq!(pick_last_active(100, &[Some(300), Some(200)]), 300);
        assert_eq!(pick_last_active(100, &[None, Some(250)]), 250);
        assert_eq!(pick_last_active(100, &[None, Some(50)]), 100);

        // idle_fields (2030-01-01T00:00:00.000Z = 1_893_456_000_000 ms)
        let at = 1_893_456_000_000i64;
        assert_eq!(
            idle_fields(Some(at), at + 3 * H + 999),
            (Some("2030-01-01T00:00:00.000Z".to_string()), Some(3 * 3600))
        );
        assert_eq!(idle_fields(Some(2000), 1000).1, Some(0));
        assert_eq!(idle_fields(None, 1000), (None, None));

        // build_ls_json_row includes last_active and idle_for_s, and
        // derive_last_active_at honors activity/<pid>.stdin
        with_temp_home(|home| {
            let pid = std::process::id();
            let started = at;
            let stdin_at = at + 2 * H;
            fs::create_dir_all(home.join("activity")).unwrap();
            fs::write(
                home.join("activity").join(format!("{pid}.stdin")),
                stdin_at.to_string(),
            )
            .unwrap();

            let rec = PidRecord {
                mode: None,
                pid,
                cli: "claude".to_string(),
                prompt: Some("idle check".to_string()),
                cwd: "/tmp/demo/idle".to_string(),
                log_file: None,
                fifo_file: None,
                status: "active".to_string(),
                unresponsive: false,
                exit_code: None,
                exit_reason: None,
                started_at: started,
                wrapper_pid: Some(pid),
                parent_pid: None,
                agent_id: Some("abcdef123456".to_string()),
                sender_token_hash: None,
                title: None,
                permissions: None,
                quota_wait: None,
            };
            assert_eq!(derive_last_active_at(&rec), stdin_at);

            // A fresh FIFO file (viewer terminal auto-replies bump its mtime)
            // must not count as activity: the stdin marker alone decides.
            let fifo = home.join("fake.fifo");
            fs::write(&fifo, b"").unwrap();
            let mut with_fifo = rec.clone();
            with_fifo.fifo_file = Some(fifo.to_string_lossy().into_owned());
            assert_eq!(derive_last_active_at(&with_fifo), stdin_at);

            // An automated send stamps `<pid>.input`: it advances the idle clock
            // (max of the two markers) but never reads as human typing.
            // (The fixture's stdin time is in the far future; make it old so
            // the typing window check is meaningful.)
            fs::write(home.join("activity").join(format!("{pid}.stdin")), "1000").unwrap();
            let input_at = at + 5 * H;
            fs::write(
                home.join("activity").join(format!("{pid}.input")),
                input_at.to_string(),
            )
            .unwrap();
            assert_eq!(derive_last_active_at(&rec), input_at);
            assert!(!is_user_typing(pid), ".input must not trip is_user_typing");
            assert_eq!(last_stdin_at(pid), Some(1000), ".stdin stays human-only");
            fs::remove_file(home.join("activity").join(format!("{pid}.input"))).unwrap();
            fs::write(
                home.join("activity").join(format!("{pid}.stdin")),
                stdin_at.to_string(),
            )
            .unwrap();

            let enriched = EnrichedRecord::from_record(rec.clone());
            let live = LiveStateInfo {
                state: "idle",
                question: None,
                activity: None,
                log_mtime_ms: None,
                screen_lines: None,
                cost_usd: None,
                pending_req: None,
            };
            let row = build_ls_json_row(&enriched, &live, Some(stdin_at), stdin_at + 90_500);
            assert_eq!(row["last_active"], "2030-01-01T02:00:00.000Z");
            assert_eq!(row["idle_for_s"], 90);

            // filter_idle_over_records keeps live idle >= threshold and drops exited/recent
            let mut stopped = rec.clone();
            stopped.pid = 999_999;
            stopped.status = "exited".to_string();
            let mut map = HashMap::new();
            map.insert(pid, stdin_at);
            map.insert(stopped.pid, started);
            let filtered = filter_idle_over_records(
                vec![enriched.clone(), EnrichedRecord::from_record(stopped)],
                &map,
                H,
                stdin_at + H,
            );
            assert_eq!(filtered.len(), 1);
            assert_eq!(filtered[0].record.pid, pid);

            let filtered_none = filter_idle_over_records(vec![enriched], &map, H, stdin_at + H - 1);
            assert!(filtered_none.is_empty());
        });
    }

    #[test]
    fn ps_help_json_and_handback() {
        with_temp_home(|_home| {
            assert_eq!(run_ps(&["--help".into()]), CliOutcome::Exit(0));
            assert_eq!(run_ps(&["--json".into()]), CliOutcome::Exit(0));
            assert_eq!(run_ps(&["--procs".into()]), CliOutcome::HandBack);
            assert_eq!(
                run_ps(&["--remote".into(), "host-a".into()]),
                CliOutcome::HandBack
            );
        });
    }

    #[test]
    fn status_result_note_and_read_roundtrip() {
        with_temp_home(|home| {
            let pid = std::process::id();
            let log_path = home.join(format!("{pid}.raw.log"));
            fs::write(&log_path, b"line 1\r\nline 2\r\nline 3\r\n").unwrap();

            let rec = PidRecord {
                mode: None,
                pid,
                cli: "agy".to_string(),
                prompt: Some("test task".to_string()),
                cwd: "/tmp/demo/project-alpha".to_string(),
                log_file: Some(log_path.to_string_lossy().into_owned()),
                fifo_file: None,
                status: "active".to_string(),
                unresponsive: false,
                exit_code: None,
                exit_reason: None,
                started_at: now_ms() - 5_000,
                wrapper_pid: Some(pid),
                parent_pid: None,
                agent_id: Some("abcdef123456".to_string()),
                sender_token_hash: None,
                title: None,
                permissions: None,
                quota_wait: None,
            };
            fs::write(
                home.join("pids.jsonl"),
                format!("{}\n", serde_json::to_string(&rec).unwrap()),
            )
            .unwrap();

            // status works with multi-token query
            assert_eq!(
                run_status(&["project-alpha".into(), "agy".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(run_status(&["--help".into()]), CliOutcome::Exit(0));
            assert_eq!(
                run_status(&[pid.to_string(), "--wait".into()]),
                CliOutcome::HandBack
            );

            // cat/read/tail/head work natively on static reads
            assert_eq!(
                run_read(
                    ReadMode::Tail,
                    &[
                        "project-alpha".into(),
                        "agy".into(),
                        "-n".into(),
                        "2".into()
                    ]
                ),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                run_read(ReadMode::Head, &["--help".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                run_read(ReadMode::Tail, &[pid.to_string(), "-f".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(
                run_read(
                    ReadMode::Tail,
                    &[pid.to_string(), "--until".into(), "done".into()]
                ),
                CliOutcome::HandBack
            );

            // note set and clear
            assert_eq!(
                run_note(&[pid.to_string(), "working".into(), "on".into(), "pr3".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                read_notes().get(&pid).map(String::as_str),
                Some("working on pr3")
            );
            assert_eq!(
                run_note(&[pid.to_string(), "--clear".into(), "--json".into()]),
                CliOutcome::Exit(0)
            );
            assert!(!read_notes().contains_key(&pid));

            // result: alive with no result -> exit 2
            assert_eq!(run_result(&[pid.to_string()]), CliOutcome::Exit(2));
            // deposit result -> exit 0
            fs::create_dir_all(home.join("results")).unwrap();
            fs::write(
                home.join("results").join(format!("{pid}.json")),
                r#"{"pid":1,"written_at":1700000000000,"result":{"status":"done"}}"#,
            )
            .unwrap();
            assert_eq!(run_result(&[pid.to_string()]), CliOutcome::Exit(0));
            assert_eq!(
                run_result(&["set".into(), "ok".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(
                run_result(&[pid.to_string(), "--wait".into()]),
                CliOutcome::HandBack
            );
        });
    }
}
