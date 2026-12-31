// Native Rust port of the minimal ay-serve API surface the browser console
// needs over a WebRTC room: /api/ls, /api/ls/subscribe, /api/whoami,
// /api/version, /api/host, /api/size/:kw, /api/tail/:kw, /api/send.
// Everything else 404s — the console tolerates that and degrades.
//
// Response shapes mirror ts/serve.ts exactly (see that file for the source of
// truth); data comes from the same files the TS daemon uses: pids.jsonl,
// <cwd>/.agent-yes/<pid>.raw.log, and the per-pid stdin FIFOs.
use crate::pid_store::{is_process_alive, PidRecord};
use crate::serve::git_refresh::GIT;
use crate::serve::host_stats;
use crate::serve::log_cache::{LogCache, Version};
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::time::Duration;
use tokio::sync::mpsc;

const TAIL_SNAPSHOT_BYTES: u64 = 65_536;
// Compatibility/recovery path for agents that predate the live-output datagram
// publisher (and for a publisher/socket that disappears mid-session). Datagrams
// remain the low-latency path; this durable-log catch-up prevents a stream from
// freezing forever until the viewer reconnects and receives a fresh snapshot.
const TAIL_FALLBACK_MS: u64 = 50;
const SSE_PING_MS: u64 = 15_000;
// A full tick enriches every agent from its live PTY log. One second saturates
// a core on larger fleets whose logs are all moving, starving the WebRTC data
// channel that carries the snapshot itself. Three seconds matches the console's
// former polling cadence while SSE still avoids sending unchanged records.
const LS_TICK_MS: u64 = 3_000;
// 50ms keeps keystroke echo snappy (the TS daemon uses fs.watch + a 60ms
// unwatched poll; a plain 50ms stat poll costs ~nothing and needs no watcher
// lifecycle — see agent-yes-fswatch-dies-in-daemon for why watchers are risky
// in long-lived daemons).
/// Consider an agent "active" if its log grew within this window, else "idle".
const ACTIVE_WINDOW_MS: i64 = 60_000;

pub enum Body {
    Full(Vec<u8>),
    /// Streaming body (SSE). The channel closing ends the stream.
    Stream(mpsc::Receiver<Vec<u8>>),
}

pub struct ApiResponse {
    pub status: u16,
    pub content_type: String,
    pub body: Body,
}

pub(crate) fn text(status: u16, s: impl Into<String>) -> ApiResponse {
    ApiResponse {
        status,
        content_type: "text/plain".into(),
        body: Body::Full(s.into().into_bytes()),
    }
}

pub(crate) fn json_res(status: u16, v: &Value) -> ApiResponse {
    ApiResponse {
        status,
        content_type: "application/json".into(),
        body: Body::Full(serde_json::to_vec(v).unwrap_or_default()),
    }
}

fn global_dir() -> PathBuf {
    if let Ok(h) = std::env::var("AGENT_YES_HOME") {
        return PathBuf::from(h);
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agent-yes")
}

/// Load or mint the serve API bearer token — same file the TS daemon uses
/// (`~/.agent-yes/.serve-token`), so links/tokens stay interchangeable.
pub fn token_path() -> PathBuf {
    global_dir().join(".serve-token")
}

pub fn load_or_create_token() -> std::io::Result<String> {
    super::token::load_or_create(&token_path())
}

// ---- pids.jsonl -------------------------------------------------------------

pub(crate) fn read_records() -> Vec<PidRecord> {
    let path = global_dir().join("pids.jsonl");
    let Ok(content) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    // merge by pid, last line wins (same as the TS/Rust stores)
    let mut order: Vec<u32> = Vec::new();
    let mut by_pid: std::collections::HashMap<u32, PidRecord> = std::collections::HashMap::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(r) = serde_json::from_str::<PidRecord>(line) {
            if !by_pid.contains_key(&r.pid) {
                order.push(r.pid);
            }
            by_pid.insert(r.pid, r);
        }
    }
    order
        .into_iter()
        .filter_map(|p| by_pid.remove(&p))
        .collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_mtime_ms(path: &str) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let m = meta.modified().ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// Window within which a recorded human keystroke still counts as "typing"
/// (ts/subcommands.ts TYPING_WINDOW_MS) — comfortably longer than the Rust
/// writer's throttle so continuous typing never flickers off.
const TYPING_WINDOW_MS: i64 = 3_000;

fn is_user_typing(pid: u32) -> bool {
    last_stdin_at(pid)
        .map(|t| now_ms() - t < TYPING_WINDOW_MS)
        .unwrap_or(false)
}

fn last_stdin_at(pid: u32) -> Option<i64> {
    let p = global_dir().join("activity").join(format!("{pid}.stdin"));
    std::fs::read_to_string(p).ok()?.trim().parse().ok()
}

/// Last AUTOMATED delivered input (`activity/<pid>.input`) — idle-clock only;
/// never feeds the typing badge.
fn last_input_at(pid: u32) -> Option<i64> {
    let p = global_dir().join("activity").join(format!("{pid}.input"));
    std::fs::read_to_string(p).ok()?.trim().parse().ok()
}

// ---- log-derived metadata (title / status_text), same logic as ts/serve.ts ----

// Every cache below is keyed by log path and holds one (size, mtime) version
// of that log (see serve/log_cache.rs, which also drops the entries of agents
// nobody lists any more).
static TITLE_CACHE: LogCache<Option<String>> = LogCache::new();
static STATUS_CACHE: LogCache<Option<String>> = LogCache::new();

fn read_file_tail(path: &str, max: u64) -> std::io::Result<(u64, i64, Vec<u8>)> {
    let mut f = std::fs::File::open(path)?;
    let meta = f.metadata()?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    f.seek(SeekFrom::Start(size.saturating_sub(max)))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    Ok((size, mtime, buf))
}

fn file_version(path: &str) -> Option<(u64, i64)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((meta.len(), mtime))
}

fn strip_control(s: &str) -> String {
    s.chars()
        .filter(|c| {
            let n = *c as u32;
            !(n < 0x20 || (0x7f..=0x9f).contains(&n))
        })
        .collect()
}

/// Latest OSC 0/2 terminal title in the log tail (ts/serve.ts logTitle):
/// agents retitle their terminal via `\x1b]2;name\x07`; the most recent
/// non-empty one labels the console row. Cached per (size, mtime).
fn log_title(log_file: Option<&str>) -> Option<String> {
    let log_file = log_file?;
    // stat first, read second: the cache key IS (size, mtime), so consulting it
    // before the 64 KB tail read turns a hit into one stat instead of one stat
    // plus 64 KB of I/O. Over a fleet-sized list that is the difference between
    // megabytes and nothing per poll tick. Same shape as log_tasks/log_badges.
    let version = file_version(log_file)?;
    if let Some(hit) = TITLE_CACHE.get(log_file, version) {
        return hit;
    }
    let (size, mtime, buf) = read_file_tail(log_file, 65_536).ok()?;
    // /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g — last non-empty match wins.
    static OSC_TITLE: once_cell::sync::Lazy<regex::bytes::Regex> =
        once_cell::sync::Lazy::new(|| {
            regex::bytes::Regex::new(r"\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)").unwrap()
        });
    let mut title: Option<String> = None;
    for m in OSC_TITLE.captures_iter(&buf) {
        let candidate = String::from_utf8_lossy(&m[1]);
        let cleaned = strip_control(candidate.trim());
        let capped: String = cleaned.chars().take(256).collect();
        let capped = capped.trim().to_string();
        if !capped.is_empty() {
            title = Some(capped);
        }
    }
    TITLE_CACHE.put(log_file, (size, mtime), title.clone());
    title
}

/// Spinner/status line from the rendered screen (ts/statusText.ts
/// parseStatusText): scan the last rendered lines bottom-up for a line that
/// starts with a spinner glyph, skipping keyboard-hint lines.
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
        if !is_spinner || !chars.next().map(|c| c.is_whitespace()).unwrap_or(false) {
            continue;
        }
        // /^(?:[•·]\s*)?(?:esc|ctrl|enter|return|shift|tab)\b/i
        let mut probe = line;
        if let Some(stripped) = probe.strip_prefix(['•', '·']) {
            probe = stripped.trim_start();
        }
        let lower = probe.to_lowercase();
        let is_hint = KEY_HINTS.iter().any(|k| {
            lower.strip_prefix(k).map_or(false, |rest| {
                rest.chars().next().map_or(true, |c| !c.is_alphanumeric())
            })
        });
        if is_hint {
            continue;
        }
        let capped: String = line.chars().take(220).collect();
        return Some(capped.trim().to_string());
    }
    None
}

/// Byte window and row count of the rendered screen tail that status_text,
/// badges and needs_input all read (ts/serve.ts logStatusText renders the
/// last 32KB at the TS fallback geometry, 200x50, and parses its last 40 rows).
const SCREEN_TAIL_BYTES: u64 = 32_768;
const SCREEN_TAIL_ROWS: usize = 40;

/// The last `SCREEN_TAIL_ROWS` rendered rows of a log, one render per log
/// version. status_text, badges and needs_input each used to replay the same
/// 32KB window on their own, so an active agent cost three replays per tick.
static SCREEN_CACHE: LogCache<std::sync::Arc<Vec<String>>> = LogCache::new();

/// Also returns the log version the rows were rendered from, which is newer
/// than `version` when the log grew in between.
fn screen_tail(log_file: &str, version: Version) -> Option<(Version, std::sync::Arc<Vec<String>>)> {
    if let Some(hit) = SCREEN_CACHE.get(log_file, version) {
        return Some((version, hit));
    }
    let (size, mtime, lines) = render_tail_lines(log_file, SCREEN_TAIL_BYTES, SCREEN_TAIL_ROWS)?;
    let lines = std::sync::Arc::new(lines);
    SCREEN_CACHE.put(log_file, (size, mtime), lines.clone());
    Some(((size, mtime), lines))
}

/// Rendered-screen status text (ts/serve.ts logStatusText): the spinner line
/// in the last rows of the rendered log tail. Cached per (size, mtime) so the
/// subscribe tick stays cheap.
fn log_status_text(log_file: Option<&str>) -> Option<String> {
    let log_file = log_file?;
    // stat-then-read, see log_title.
    let version = file_version(log_file)?;
    if let Some(hit) = STATUS_CACHE.get(log_file, version) {
        return hit;
    }
    let (version, lines) = screen_tail(log_file, version)?;
    let status = parse_status_text(&lines);
    STATUS_CACHE.put(log_file, version, status.clone());
    status
}

/// Render the last `n` rows of a raw PTY log tail (ts/subcommands.ts
/// renderLogTailLines); `n == 0` keeps every row. `max` bounds the byte
/// window: 32KB for screen-state questions, more for the todo block, which
/// later output often pushes up.
fn render_tail_lines(log_file: &str, max: u64, n: usize) -> Option<(u64, i64, Vec<String>)> {
    let (size, mtime, buf) = read_file_tail(log_file, max).ok()?;
    if size == 0 {
        return None;
    }
    let mut lines = crate::terminal::render(&buf, 50, 200);
    if n > 0 && lines.len() > n {
        lines.drain(..lines.len() - n);
    }
    Some((size, mtime, lines))
}

/// (size, mtime)-keyed caches for the JSON-valued derived fields, same
/// invalidation rule as TITLE_CACHE: recompute only when the log grew, so the
/// subscribe tick over a big fleet doesn't re-render every screen.
static BADGE_CACHE: LogCache<Vec<String>> = LogCache::new();
static NI_CACHE: LogCache<Value> = LogCache::new();
/// The task count, and when it was computed (see TASKS_MAX_STALE_MS).
static TASKS_CACHE: LogCache<(Value, i64)> = LogCache::new();

/// Longest a task count may be served after the log has already moved on.
///
/// The `(size, mtime)` key alone is the right invalidation rule for the cheap
/// derived fields, but it has a pathology on the expensive one: an ACTIVE agent
/// appends every tick, so its key changes every tick and `log_tasks` — the
/// heaviest item in `with_meta`, a 256KB terminal replay whose text can run to
/// the emulator's 10k-row history — recomputes on every poll, for every viewer.
///
/// Task counts do not move at that rate. They change when a task transitions,
/// not when a character is printed, so serving a slightly stale count between
/// recomputes costs the console nothing observable while cutting the work by
/// the ratio of this value to the poll tick. Bounded by wall clock rather than
/// by a tick count so it does not scale with the number of connected viewers.
const TASKS_MAX_STALE_MS: i64 = 15_000;

/// Task progress from the rendered todo block. Reads a 256KB window (vs 32KB
/// elsewhere) and keeps the WHOLE render — the latest block is often scrolled
/// well back from the final rows.
fn log_tasks(log_file: Option<&str>) -> Value {
    let Some(log_file) = log_file else {
        return Value::Null;
    };
    let Some(version) = file_version(log_file) else {
        return Value::Null;
    };
    if let Some((v, _)) = TASKS_CACHE.get(log_file, version) {
        return v;
    }
    // Key miss, i.e. the log grew. Recompute at most every TASKS_MAX_STALE_MS,
    // timed from the last real render rather than from the last call.
    if let Some((v, at)) = TASKS_CACHE.get_any(log_file) {
        if now_ms() - at < TASKS_MAX_STALE_MS {
            return v;
        }
    }
    let Some((size, mtime, lines)) = render_tail_lines(log_file, 256 * 1024, 0) else {
        return Value::Null;
    };
    let v = crate::serve::meta::parse_task_counts(&lines)
        .map(|t| json!({ "done": t.done, "total": t.total }))
        .unwrap_or(Value::Null);
    TASKS_CACHE.put(log_file, (size, mtime), (v.clone(), now_ms()));
    v
}

fn log_badges(log_file: Option<&str>) -> Vec<String> {
    let Some(log_file) = log_file else {
        return vec![];
    };
    let Some(version) = file_version(log_file) else {
        return vec![];
    };
    if let Some(v) = BADGE_CACHE.get(log_file, version) {
        return v;
    }
    let Some((version, lines)) = screen_tail(log_file, version) else {
        return vec![];
    };
    let badges = crate::serve::meta::match_badges(&lines);
    BADGE_CACHE.put(log_file, version, badges.clone());
    badges
}

/// The CLI's needsInput/working patterns, compiled once per CLI name. Falls
/// back to "no patterns" (→ never needs_input) for CLIs config doesn't know.
fn cli_patterns(cli: &str) -> std::sync::Arc<(Vec<regex::Regex>, Vec<regex::Regex>)> {
    type Cell = std::sync::Mutex<
        std::collections::HashMap<String, std::sync::Arc<(Vec<regex::Regex>, Vec<regex::Regex>)>>,
    >;
    static CACHE: once_cell::sync::Lazy<Cell> = once_cell::sync::Lazy::new(Default::default);
    if let Ok(map) = CACHE.lock() {
        if let Some(v) = map.get(cli) {
            return v.clone();
        }
    }
    let v = std::sync::Arc::new(crate::serve::meta::cli_patterns(cli).unwrap_or_default());
    if let Ok(mut map) = CACHE.lock() {
        map.insert(cli.to_string(), v.clone());
    }
    v
}

fn log_needs_input(log_file: Option<&str>, cli: &str) -> Value {
    let Some(log_file) = log_file else {
        return Value::Null;
    };
    let pats = cli_patterns(cli);
    if pats.0.is_empty() {
        return Value::Null;
    }
    let Some(version) = file_version(log_file) else {
        return Value::Null;
    };
    if let Some(v) = NI_CACHE.get(log_file, version) {
        return v;
    }
    let Some((version, lines)) = screen_tail(log_file, version) else {
        return Value::Null;
    };
    let v = crate::serve::meta::classify_needs_input(&lines, &pats.0, &pats.1)
        .map(Value::String)
        .unwrap_or(Value::Null);
    NI_CACHE.put(log_file, version, v.clone());
    v
}

/// One /api/ls entry: the raw record plus the derived fields the console reads.
fn with_meta(r: &PidRecord) -> Value {
    let alive = is_process_alive(r.pid);
    let exited = r.status == "exited" || !alive;
    let is_stream = crate::stream::state::is_stream_record(r);
    let stream_snap = if is_stream {
        Some(crate::stream::state::read_stream_snapshot(r))
    } else {
        None
    };
    let last_active = if is_stream {
        let ep = crate::stream::state::event_file_for(r.log_file.as_deref(), &r.cwd, r.pid);
        ep.to_str()
            .and_then(file_mtime_ms)
            .or_else(|| r.log_file.as_deref().and_then(file_mtime_ms))
    } else {
        r.log_file.as_deref().and_then(file_mtime_ms)
    };
    // "Waiting on you": alive, and parked on a menu it didn't auto-resolve.
    // Skipped when unresponsive — the Rust wedge signal (`stuck`) wins, which
    // is the same precedence deriveLiveState uses in `ay ls`.
    let question = if exited || r.unresponsive {
        Value::Null
    } else if let Some(ref snap) = stream_snap {
        snap.question
            .as_ref()
            .map(|q| json!(q))
            .unwrap_or(Value::Null)
    } else {
        log_needs_input(r.log_file.as_deref(), &r.cli)
    };
    let status = if exited {
        "exited"
    } else if r.unresponsive {
        "stuck"
    } else if let Some(ref snap) = stream_snap {
        match snap.state.as_str() {
            "idle" => "idle",
            "needs_input" => "needs_input",
            "stuck" => "stuck",
            _ => "active",
        }
    } else if !question.is_null() {
        "needs_input"
    } else if last_active
        .map(|t| now_ms() - t < ACTIVE_WINDOW_MS)
        .unwrap_or(false)
    {
        "active"
    } else {
        "idle"
    };
    // Where the agent works now (its shells' cwd, sampled by the wrapper), not
    // just where it was spawned: the console labels and groups agents by it.
    let (workdir, workdir_source, workdir_at) =
        crate::workdir_sampler::resolve_workdir(r.pid, &r.cwd, r.agent_id.as_deref());
    let mut v = serde_json::to_value(r).unwrap_or_else(|_| json!({}));
    let o = v.as_object_mut().unwrap();
    if is_stream {
        o.insert("mode".into(), json!("stream"));
    }
    o.insert("status".into(), json!(status));
    o.insert("workdir_source".into(), json!(workdir_source));
    o.insert("workdir_at".into(), json!(workdir_at));
    if let Some(ref snap) = stream_snap {
        if let Some(cost) = snap.cost_usd {
            o.insert("cost_usd".into(), json!(cost));
        }
        if let Some(ref pr) = snap.pending_req {
            o.insert("pending_req".into(), json!(pr));
        }
        if let Some(ref m) = snap.model {
            o.insert("stream_model".into(), json!(m));
        }
    }
    // Same sources as the TS daemon: OSC title + rendered-screen spinner line.
    o.insert("title".into(), json!(log_title(r.log_file.as_deref())));
    o.insert(
        "status_text".into(),
        if exited {
            Value::Null
        } else if let Some(ref snap) = stream_snap {
            snap.model
                .as_ref()
                .map(|m| json!(format!("stream · {m}")))
                .unwrap_or(Value::Null)
        } else {
            json!(log_status_text(r.log_file.as_deref()))
        },
    );
    o.insert("question".into(), question);
    // Exited agents get null/[]: their screen and repo state are no longer live.
    o.insert(
        "git".into(),
        if exited {
            Value::Null
        } else {
            // Only what is known: this never waits for git. See git_refresh.rs.
            let log = if is_stream {
                Some(crate::stream::state::event_file_for(
                    r.log_file.as_deref(),
                    &r.cwd,
                    r.pid,
                ))
            } else {
                r.log_file.as_deref().map(PathBuf::from)
            };
            json!(GIT.ask(
                &workdir,
                r.pid,
                log.as_ref().and_then(|l| l.to_str()),
                last_active
            ))
        },
    );
    o.insert("workdir".into(), json!(workdir));
    o.insert(
        "tasks".into(),
        if exited {
            Value::Null
        } else {
            log_tasks(r.log_file.as_deref())
        },
    );
    o.insert(
        "badges".into(),
        if exited {
            json!([])
        } else {
            let mut b = log_badges(r.log_file.as_deref());
            // Time-derived, not screen-matched — same chip `ay ls` shows.
            if is_user_typing(r.pid) {
                b.push(crate::serve::meta::TYPING_BADGE.to_string());
            }
            json!(b)
        },
    );
    // TS falls back to started_at when there's no log yet (freshly spawned).
    // Include terminal keystroke / stdin activity so remote `/api/ls` rows
    // agree with local `ay ls`'s IDLE clock.
    let stdin_at = last_stdin_at(r.pid);
    let effective_last_active = crate::cli_read::pick_last_active(
        r.started_at,
        &[last_active, stdin_at, last_input_at(r.pid)],
    );
    o.insert("last_active_at".into(), json!(effective_last_active));
    // Output-only mtime, so status snapshots' `log_mtime_ms` is not bumped by stdin.
    o.insert("last_output_at".into(), json!(last_active));
    // Server clock at observation, so clients with a skewed clock can measure
    // idle time against this host's own time.
    o.insert("observed_at".into(), json!(crate::cli_read::now_ms()));
    // Newest delivered input of either kind (human `.stdin`, automated `.input`), so the
    // console's most-recently-fed sort and input flash see automated sends too.
    // `is_user_typing` stays `.stdin`-only.
    let newest_input_at = [stdin_at, last_input_at(r.pid)].into_iter().flatten().max();
    o.insert("last_stdin_at".into(), json!(newest_input_at));
    // Per-agent resource window (CPU-seconds/RSS/procs) from the background
    // sampler. Null until the sampler's first pass lands; the console degrades
    // to a transparent backdrop.
    o.insert("res".into(), res_field(r.pid));
    v
}

/// GET /api/status/<kw>: the same snapshot shape `ay status` prints locally
/// (ts/subcommands.ts snapshotStatus), derived from the /api/ls row so the two
/// routes can never disagree about an agent's state.
fn status_json(r: &PidRecord) -> Value {
    let meta = with_meta(r);
    let state = match meta
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("idle")
    {
        "exited" => "stopped",
        s => s,
    };
    let log_mtime = if state == "stopped" {
        None
    } else {
        r.log_file.as_deref().and_then(file_mtime_ms)
    };
    let note = crate::serve::discover::notes(&global_dir())
        .get(r.pid.to_string())
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "pid": r.pid,
        "agent_id": r.agent_id,
        "codex_profile": r.codex_profile,
        "cli": r.cli,
        "cwd": r.cwd,
        "workdir": r.cwd,
        "workdir_source": "spawn",
        "state": state,
        "activity": meta.get("status_text").cloned().unwrap_or(Value::Null),
        "question": meta.get("question").cloned().unwrap_or(Value::Null),
        "note": note,
        "log_mtime_ms": log_mtime,
        "started_at": r.started_at,
        "age_ms": now_ms() - r.started_at,
        "exit_code": r.exit_code,
        "exit_reason": r.exit_reason,
        "log_file": r.log_file,
    })
}

pub(crate) fn size_json_for(r: &PidRecord) -> Value {
    let size = crate::serve::nego::read_ptysize(r.pid);
    json!({
        "pid": r.pid,
        "cols": size.map(|s| s.0),
        "rows": size.map(|s| s.1),
        "cwd": r.cwd,
        "cli": r.cli,
        "nego": true,
    })
}

pub(crate) fn status_json_for(r: &PidRecord) -> Value {
    status_json(r)
}

/// Byte window `/api/read` replays. The TS daemon renders the whole log; a
/// bound keeps one read of a huge log from pinning the daemon.
const READ_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Render and slice a specific agent's screen text without re-resolving `kw`.
pub(crate) fn read_text_for(r: &PidRecord, mode: &str, n: usize) -> Result<String, String> {
    let log = r
        .log_file
        .clone()
        .ok_or_else(|| format!("pid {}: no log_file", r.pid))?;
    let (_, _, buf) =
        read_file_tail(&log, READ_MAX_BYTES).map_err(|e| format!("pid {}: {e}", r.pid))?;
    let (cols, rows) = crate::serve::nego::read_ptysize(r.pid).unwrap_or((200, 50));
    let lines = crate::terminal::render(&buf, rows as usize, cols as usize);
    Ok(slice_lines(&lines, mode, n))
}

/// GET /api/read/<kw>?mode=cat|tail|head&n=N: the rendered screen text, sliced
/// like ts/subcommands.ts renderRawLog. Replayed at the agent's real PTY size
/// when known, so wrapped lines don't duplicate.
fn read_text(kw: &str, mode: &str, n: usize) -> Result<String, String> {
    let r = resolve_one(kw)?;
    read_text_for(&r, mode, n)
}

fn slice_lines<S: AsRef<str>>(rendered: &[S], mode: &str, n: usize) -> String {
    let mut lines: Vec<&str> = rendered.iter().map(|l| l.as_ref().trim_end()).collect();
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    let picked: &[&str] = match mode {
        "cat" => &lines,
        "head" => &lines[..n.min(lines.len())],
        _ => &lines[lines.len().saturating_sub(n)..],
    };
    picked.join("\n")
}

fn matches_keyword(r: &PidRecord, kw: &str) -> bool {
    if kw.is_empty() {
        return true;
    }
    // A purely-numeric keyword is an IDENTITY selector — exact pid, or an
    // agent_id prefix (ids are 12 random hex, so they can be all-digits). Never
    // fall through to the cwd/cli/prompt substring rules: a pid frequently
    // appears inside OTHER agents' prompts (a resume prompt listing peer pids,
    // a shared `/w/#room:<pid>` URL), and a newer such record would win the
    // newest-first tiebreak in resolve_one — sending the console's tail/stdin
    // for `#room:<pid>` to a sibling's terminal. Mirrors ts/subcommands.ts
    // matchKeyword (fix #72), which never reached this Rust port.
    if kw.chars().all(|c| c.is_ascii_digit()) {
        if r.pid.to_string() == kw {
            return true;
        }
        return r
            .agent_id
            .as_deref()
            .map(|id| id.starts_with(&kw.to_ascii_lowercase()))
            .unwrap_or(false);
    }
    // An id-shaped keyword (12-32 hex, the agent_id format) is an identity
    // selector too: a vanished agent's id still sits in its sublanes' prompts,
    // and a prompt match would hand its traffic to one of them. Mirrors
    // ts/subcommands.ts isAgentIdShaped.
    if (12..=32).contains(&kw.len()) && kw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return r
            .agent_id
            .as_deref()
            .map(|id| id.starts_with(&kw.to_ascii_lowercase()))
            .unwrap_or(false);
    }
    if let Some(id) = &r.agent_id {
        if id.starts_with(&kw.to_ascii_lowercase()) {
            return true;
        }
    }
    let kwl = kw.to_lowercase();
    r.cwd.to_lowercase().contains(&kwl)
        || r.cli.to_lowercase().contains(&kwl)
        || r.prompt
            .as_deref()
            .map(|p| p.to_lowercase().contains(&kwl))
            .unwrap_or(false)
}

fn resolve_one(kw: &str) -> Result<PidRecord, String> {
    pick_one(read_records(), kw)
}

/// Filter `read_records()` by `keep` BEFORE calling `pick_one`, so out-of-scope
/// agents never shadow in-scope matches or leak PIDs/cwds in errors.
pub(crate) fn resolve_one_in(
    kw: &str,
    keep: impl Fn(&PidRecord) -> bool,
) -> Result<PidRecord, String> {
    let scoped: Vec<PidRecord> = read_records().into_iter().filter(keep).collect();
    pick_one(scoped, kw)
}

/// The selection half of `resolve_one`, over an explicit record list.
fn pick_one(all: Vec<PidRecord>, kw: &str) -> Result<PidRecord, String> {
    let mut recs: Vec<PidRecord> = all.into_iter().filter(|r| matches_keyword(r, kw)).collect();
    recs.sort_by_key(|r| -r.started_at);
    // Exact identity beats everything: when the keyword IS a record's pid, that
    // record wins even if an all-digit agent_id prefix also matched (parity with
    // ts/subcommands.ts resolveOne).
    if kw.chars().all(|c| c.is_ascii_digit()) {
        let by_pid: Vec<&PidRecord> = recs.iter().filter(|r| r.pid.to_string() == kw).collect();
        if by_pid.len() == 1 {
            return Ok(by_pid[0].clone());
        }
    }
    // ...and so does a unique full agent_id: `abcdef123456` must not lose to a
    // newer `abcdef1234567890` that merely shares the prefix.
    let by_id: Vec<&PidRecord> = recs
        .iter()
        .filter(|r| {
            r.agent_id
                .as_deref()
                .is_some_and(|id| id.eq_ignore_ascii_case(kw))
        })
        .collect();
    if by_id.len() == 1 {
        return Ok(by_id[0].clone());
    }
    // prefer a living agent over exited ones
    if let Some(r) = recs
        .iter()
        .find(|r| r.status != "exited" && is_process_alive(r.pid))
    {
        return Ok(r.clone());
    }
    recs.into_iter()
        .next()
        .ok_or_else(|| format!("no agent matches {kw:?}"))
}

/// GET /api/search — content search over every agent's RENDERED screen text.
///
/// Scans newest-activity-first (the log mtime is the activity clock) and stops
/// at SEARCH_MAX_HITS or when the time budget runs out, reporting `partial` so
/// the console can say "showing the first N". Renders are cached by
/// (size, mtime) like the other screen-derived fields.
fn search_json(needle: &str, budget_ms: u64) -> Value {
    const SEARCH_TAIL_BYTES: u64 = 256 * 1024;
    const SEARCH_MAX_HITS: usize = 20;
    if needle.chars().count() < 2 {
        return json!({ "hits": [], "scanned": 0, "total": 0, "partial": false });
    }
    let ql = needle.to_lowercase();
    let t0 = std::time::Instant::now();

    // newest activity first
    let mut live: Vec<(PidRecord, i64)> = read_records()
        .into_iter()
        .filter_map(|r| {
            let m = r.log_file.as_deref().and_then(file_mtime_ms)?;
            Some((r, m))
        })
        .collect();
    live.sort_by_key(|(_, m)| -*m);
    let total = live.len();

    let mut hits: Vec<Value> = Vec::new();
    let mut scanned = 0usize;
    let mut partial = false;
    for (r, _) in live {
        if hits.len() >= SEARCH_MAX_HITS {
            break;
        }
        if t0.elapsed().as_millis() as u64 > budget_ms {
            partial = true;
            break;
        }
        let Some(log) = r.log_file.as_deref() else {
            continue;
        };
        let Some((_, _, lines)) = render_tail_lines(log, SEARCH_TAIL_BYTES, 0) else {
            continue;
        };
        scanned += 1;
        if let Some(h) =
            crate::serve::discover::search_hit(r.pid, &r.cli, &r.cwd, &lines.join("\n"), &ql)
        {
            hits.push(h);
        }
    }
    json!({ "hits": hits, "scanned": scanned, "total": total, "partial": partial })
}

/// resolve_one over ALL records (including exited) — what the lifecycle routes
/// need, since killing/restarting an already-dead agent must still resolve it.
pub fn resolve_one_all(kw: &str) -> Result<PidRecord, String> {
    resolve_one(kw)
}

/// Mark an agent exited in the shared pids.jsonl, so both daemons and `ay ls`
/// agree immediately instead of waiting for liveness to be re-derived.
pub fn mark_exited(pid: u32, reason: &str) {
    let path = global_dir().join("pids.jsonl");
    let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    else {
        return;
    };
    // Append-only: readers merge by pid with last-line-wins, so a partial record
    // would drop fields. Re-emit the whole record with the status patched.
    let Some(mut rec) = read_records().into_iter().find(|r| r.pid == pid) else {
        return;
    };
    rec.status = "exited".to_string();
    rec.exit_reason = Some(reason.to_string());
    if let Ok(line) = serde_json::to_string(&rec) {
        let _ = writeln!(f, "{line}");
    }
}

/// Upper bound on the threads `ls_json` fans `with_meta` out over. `with_meta`
/// is I/O plus terminal-emulator replay per agent, so it parallelizes cleanly;
/// the cap keeps a big fleet from stampeding a box that is already running
/// every one of those agents. Small and fixed rather than `available_par-
/// allelism`: the daemon is a background service, not the workload.
const LS_META_THREADS: usize = 8;

pub(crate) fn ls_json_filtered(
    all: bool,
    active: bool,
    keyword: &str,
    keep: impl Fn(&PidRecord) -> bool,
) -> Vec<Value> {
    let mut recs = read_records();
    recs.sort_by_key(|r| -r.started_at);
    let selected: Vec<&PidRecord> = recs
        .iter()
        .filter(|r| keep(r))
        .filter(|r| all || r.status != "exited")
        .filter(|r| !active || is_process_alive(r.pid))
        .filter(|r| matches_keyword(r, keyword))
        .collect();
    if selected.len() < 2 {
        return selected.into_iter().map(with_meta).collect();
    }
    // Sequentially this is O(agents) tail reads and screen replays on one
    // thread, and the console re-runs it every LS_TICK_MS per viewer — a
    // fleet-sized list measured whole seconds that way. Chunk it across a
    // handful of scoped threads and stitch the results back in the original
    // order, which the console relies on (newest first).
    let chunk = selected.len().div_ceil(LS_META_THREADS.min(selected.len()));
    std::thread::scope(|s| {
        let handles: Vec<_> = selected
            .chunks(chunk)
            .map(|part| s.spawn(move || part.iter().map(|r| with_meta(r)).collect::<Vec<_>>()))
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect()
    })
}

fn ls_json(all: bool, active: bool, keyword: &str) -> Vec<Value> {
    ls_json_filtered(all, active, keyword, |_| true)
}

// ---- SSE helpers ------------------------------------------------------------

fn sse_frame(payload: &Value) -> Vec<u8> {
    format!("data: {}\n\n", payload).into_bytes()
}

/// Change-detection key for `/api/ls/subscribe`: the row minus `observed_at`, which is
/// restamped on every poll. The emitted payload keeps `observed_at`.
fn ls_row_change_key(row: &Value) -> String {
    match row {
        Value::Object(o) => {
            let mut o = o.clone();
            o.remove("observed_at");
            Value::Object(o).to_string()
        }
        other => other.to_string(),
    }
}

/// Bring the rows a client last got up to date with what git says now, and return
/// those that changed. All else in a row stays as the client has it, and `known`
/// follows, so the next full tick neither repeats nor reverts the change.
fn refresh_git_in_rows(
    rows: &mut [Value],
    known: &mut std::collections::HashMap<i64, String>,
    git_of: impl Fn(&str) -> Option<crate::serve::meta::GitInfo>,
) -> Vec<Value> {
    let mut changed = Vec::new();
    for row in rows {
        // An exited agent has no repo state, and a repo not looked at yet none to show.
        let Some(git) = row["workdir"]
            .as_str()
            .filter(|_| row["status"] != "exited")
            .and_then(&git_of)
        else {
            continue;
        };
        let git = json!(git);
        if row["git"] == git {
            continue;
        }
        row["git"] = git;
        known.insert(row["pid"].as_i64().unwrap_or(0), ls_row_change_key(row));
        changed.push(row.clone());
    }
    changed
}

pub(crate) fn spawn_ls_subscribe_filtered(
    all: bool,
    active: bool,
    keyword: String,
    keep: std::sync::Arc<dyn Fn(&PidRecord) -> bool + Send + Sync>,
) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>(64);
    tokio::spawn(async move {
        let mut known: std::collections::HashMap<i64, String> = std::collections::HashMap::new();
        let mut first = true;
        let mut last_ping = std::time::Instant::now();
        let _client = GIT.connect();
        let mut git_changes = GIT.changes();
        loop {
            let kw = keyword.clone();
            let keep_tick = keep.clone();
            let mut entries = tokio::task::spawn_blocking(move || {
                ls_json_filtered(all, active, &kw, |r| keep_tick(r))
            })
            .await
            .unwrap_or_default();
            let mut upsert: Vec<Value> = Vec::new();
            let mut seen: std::collections::HashSet<i64> = std::collections::HashSet::new();
            for e in &entries {
                let pid = e.get("pid").and_then(|p| p.as_i64()).unwrap_or(0);
                seen.insert(pid);
                let ser = ls_row_change_key(e);
                if known.get(&pid) != Some(&ser) {
                    known.insert(pid, ser);
                    upsert.push(e.clone());
                }
            }
            let removed: Vec<i64> = known
                .keys()
                .copied()
                .filter(|p| !seen.contains(p))
                .collect();
            for p in &removed {
                known.remove(p);
            }
            let frame = if first {
                first = false;
                Some(sse_frame(
                    &json!({"full": true, "upsert": entries, "remove": []}),
                ))
            } else if !upsert.is_empty() || !removed.is_empty() {
                Some(sse_frame(&json!({"upsert": upsert, "remove": removed})))
            } else if last_ping.elapsed() >= Duration::from_millis(SSE_PING_MS) {
                Some(b": ping\n\n".to_vec())
            } else {
                None
            };
            if let Some(f) = frame {
                if f.starts_with(b": ping") {
                    last_ping = std::time::Instant::now();
                }
                if tx.send(f).await.is_err() {
                    return; // client went away
                }
            }
            // Until the next tick, pass on what git says as soon as it does: a full
            // tick is too dear to come any sooner (see LS_TICK_MS).
            let next = tokio::time::Instant::now() + Duration::from_millis(LS_TICK_MS);
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(next) => break,
                    _ = tx.closed() => return, // client went away: git may rest
                    Ok(()) = git_changes.changed() => {
                        let rows = refresh_git_in_rows(&mut entries, &mut known, |d| GIT.peek(d));
                        let frame = json!({"upsert": rows, "remove": []});
                        if !rows.is_empty() && tx.send(sse_frame(&frame)).await.is_err() {
                            return;
                        }
                    }
                }
            }
        }
    });
    rx
}

fn spawn_ls_subscribe(all: bool, active: bool, keyword: String) -> mpsc::Receiver<Vec<u8>> {
    spawn_ls_subscribe_filtered(all, active, keyword, std::sync::Arc::new(|_| true))
}

pub(crate) fn events_for(r: &PidRecord) -> ApiResponse {
    let path = crate::stream::state::event_file_for(r.log_file.as_deref(), &r.cwd, r.pid);
    ApiResponse {
        status: 200,
        content_type: "text/event-stream".into(),
        body: Body::Stream(spawn_events(path)),
    }
}

pub(crate) fn tail_for(r: &PidRecord, raw: bool) -> ApiResponse {
    match r.log_file.clone() {
        Some(log) => ApiResponse {
            status: 200,
            content_type: "text/event-stream".into(),
            body: Body::Stream(spawn_tail(r.pid, log, raw)),
        },
        None => text(404, format!("pid {}: no log_file", r.pid)),
    }
}

pub(crate) async fn resize_for(r: &PidRecord, body: &str) -> ApiResponse {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return text(400, "invalid JSON body");
    };
    match crate::serve::nego::resize_post(r.pid, &v).await {
        Ok(res) => json_res(200, &res),
        Err((status, msg)) => text(status, msg),
    }
}

/// SSE stream of normalized `AyEvent` JSON objects from `<base>.events.jsonl`.
/// Replays the trailing 256 KiB of committed events, then tails newly appended lines.
fn spawn_events(events_path: PathBuf) -> mpsc::Receiver<Vec<u8>> {
    const EVENTS_SNAPSHOT_BYTES: u64 = 256 * 1024;
    let (tx, rx) = mpsc::channel::<Vec<u8>>(128);
    tokio::spawn(async move {
        let mut offset: u64 = 0;
        let mut pending = String::new();

        // Initial snapshot replay
        let init = tokio::task::spawn_blocking({
            let path = events_path.clone();
            move || -> std::io::Result<(u64, Vec<Value>)> {
                let mut f = std::fs::File::open(&path)?;
                let size = f.metadata()?.len();
                let start = size.saturating_sub(EVENTS_SNAPSHOT_BYTES);
                if start > 0 {
                    f.seek(SeekFrom::Start(start))?;
                }
                let mut buf = Vec::new();
                f.read_to_end(&mut buf)?;
                let raw_len = buf.len();
                let mut text = String::from_utf8_lossy(&buf).into_owned();
                let mut skipped = 0usize;
                if start > 0 {
                    if let Some(nl) = text.find('\n') {
                        skipped = nl + 1;
                        text = text[skipped..].to_string();
                    } else {
                        return Ok((start + raw_len as u64, Vec::new()));
                    }
                }
                let committed_end = text.rfind('\n').map(|i| i + 1).unwrap_or(0);
                let mut vals = Vec::new();
                for line in text[..committed_end].split('\n') {
                    let t = line.trim();
                    if t.is_empty() {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(t) {
                        vals.push(v);
                    }
                }
                Ok((start + (skipped + committed_end) as u64, vals))
            }
        })
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)));

        if let Ok((next_off, vals)) = init {
            offset = next_off;
            for v in vals {
                if tx.send(sse_frame(&v)).await.is_err() {
                    return;
                }
            }
        }

        let mut tick = tokio::time::interval(Duration::from_millis(TAIL_FALLBACK_MS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut pings = {
            let period = Duration::from_millis(SSE_PING_MS);
            let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            timer
        };

        loop {
            tokio::select! {
                _ = tick.tick() => {
                    let path = events_path.clone();
                    let cur = offset;
                    let read = tokio::task::spawn_blocking(move || -> std::io::Result<(u64, Vec<u8>)> {
                        let mut f = std::fs::File::open(&path)?;
                        let size = f.metadata()?.len();
                        let start = if size < cur { 0 } else { cur };
                        if size == start {
                            return Ok((start, Vec::new()));
                        }
                        f.seek(SeekFrom::Start(start))?;
                        let to_read = (size - start).min(256 * 1024) as usize;
                        let mut buf = vec![0u8; to_read];
                        let n = f.read(&mut buf)?;
                        buf.truncate(n);
                        Ok((start + n as u64, buf))
                    }).await;
                    if let Ok(Ok((new_off, buf))) = read {
                        if new_off < offset {
                            pending.clear();
                        }
                        offset = new_off;
                        if !buf.is_empty() {
                            pending.push_str(&String::from_utf8_lossy(&buf));
                            while let Some(nl) = pending.find('\n') {
                                let line = pending[..nl].trim().to_string();
                                pending.drain(..=nl);
                                if line.is_empty() {
                                    continue;
                                }
                                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                                    if tx.send(sse_frame(&v)).await.is_err() {
                                        return;
                                    }
                                }
                            }
                        }
                    }
                }
                _ = pings.tick() => {
                    if tx.send(b": ping\n\n".to_vec()).await.is_err() {
                        return;
                    }
                }
            }
        }
    });
    rx
}

fn spawn_tail(pid: u32, log_file: String, raw: bool) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Vec<u8>>(64);
    tokio::spawn(async move {
        let mut live = crate::live_output::subscribe(pid);
        let mut offset: u64 = 0;
        let mut reader = LogReader::new(log_file.clone());
        // snapshot: last 64KB of the file
        let snapshot = tokio::task::spawn_blocking({
            let log_file = log_file.clone();
            move || -> std::io::Result<(u64, Vec<u8>)> {
                let mut f = std::fs::File::open(&log_file)?;
                let size = f.metadata()?.len();
                let start = size.saturating_sub(TAIL_SNAPSHOT_BYTES);
                f.seek(SeekFrom::Start(start))?;
                let mut buf = Vec::new();
                f.read_to_end(&mut buf)?;
                Ok((size, buf))
            }
        })
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)));
        match snapshot {
            Ok((size, buf)) => {
                offset = size;
                let text = decode_log(&buf, raw);
                if tx.send(sse_frame(&json!(text))).await.is_err() {
                    return;
                }
            }
            Err(_) => {
                // no log yet — start at 0 and stream once it appears
            }
        }
        let mut durable_tick = tokio::time::interval(Duration::from_millis(TAIL_FALLBACK_MS));
        durable_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        durable_tick.tick().await; // the snapshot already caught up to EOF
        let mut pings = {
            let period = Duration::from_millis(SSE_PING_MS);
            let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            timer
        };
        loop {
            tokio::select! {
                item = live.recv() => {
                    let chunk = match item {
                        Ok(chunk) => chunk,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            // The bounded in-memory queue overflowed. Recover every
                            // missed byte from the durable log before accepting more
                            // datagrams, rather than silently jumping the offset.
                            if let Ok((size, buf)) = reader.read_blocking(offset, None).await {
                                offset = size;
                                if !buf.is_empty() {
                                    let text = decode_log(&buf, raw);
                                    let skip = !raw && text.trim().is_empty();
                                    if !skip && tx.send(sse_frame(&json!(text))).await.is_err() { return; }
                                }
                            }
                            continue;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    };
                    // A doorbell ring has no data, so `start` is past `offset` and
                    // the gap branch below reads the new bytes from the log.
                    let is_ring = chunk.data.is_empty();
                    let start = chunk.end_offset.saturating_sub(chunk.data.len() as u64);
                    if chunk.end_offset < offset {
                        // Usually this is a queued pre-snapshot datagram. Only a
                        // smaller current log proves compaction reset the offset.
                        let path = log_file.clone();
                        let compacted = tokio::task::spawn_blocking(move || {
                            std::fs::metadata(path).map(|m| m.len() < offset)
                        }).await.ok().and_then(Result::ok).unwrap_or(false);
                        if compacted {
                            offset = chunk.end_offset;
                            if is_ring { continue; }
                            let text = decode_log(&chunk.data, raw);
                            let skip = !raw && text.trim().is_empty();
                            if !skip && tx.send(sse_frame(&json!(text))).await.is_err() { return; }
                        }
                        continue;
                    }
                    if chunk.end_offset <= offset {
                        continue; // snapshot already included this queued chunk
                    }
                    let data = if start > offset {
                        // Datagram loss or broadcast lag between otherwise valid
                        // chunks. Fill the exact hole (including this chunk) from
                        // the log, whose offset is the transport's sequence number.
                        match reader.read_blocking(offset, Some(chunk.end_offset)).await {
                            Ok((size, buf)) => {
                                offset = size;
                                buf
                            }
                            _ => continue, // keep offset; a later chunk retries a wider recovery
                        }
                    } else if start < offset {
                        chunk.data[(offset - start) as usize..].to_vec()
                    } else {
                        chunk.data
                    };
                    // A ring is only a hint: trust what the log read returned.
                    if !is_ring { offset = chunk.end_offset.max(offset); }
                    let text = decode_log(&data, raw);
                    let skip = !raw && text.trim().is_empty();
                    if !skip && tx.send(sse_frame(&json!(text))).await.is_err() {
                        return;
                    }
                }
                _ = pings.tick() => {
                    if tx.send(b": ping\n\n".to_vec()).await.is_err() { return; }
                }
                _ = durable_tick.tick() => {
                    // A running agent launched before the datagram fast path was
                    // installed still appends the authoritative raw log, but it
                    // never wakes `live.recv()`. Periodically catch up from that
                    // log. `offset` is also the datagram sequence number, so a
                    // later queued datagram is de-duplicated by the normal branch.
                    if let Ok((size, buf)) = reader.read_blocking(offset, None).await {
                        offset = size;
                        if buf.is_empty() {
                            reader.release_if_old();
                        } else {
                            let text = decode_log(&buf, raw);
                            let skip = !raw && text.trim().is_empty();
                            if !skip && tx.send(sse_frame(&json!(text))).await.is_err() {
                                return;
                            }
                        }
                    }
                }
            }
        }
    });
    rx
}

/// One viewer's view of a log, which keeps the file open between reads.
///
/// Opening is the slow part on Windows: antivirus can hold up each open by an
/// unsigned program for several milliseconds (6 measured, against 0.02 for the
/// read), and a viewer needs a read for every keystroke echoed.
struct LogReader {
    path: String,
    open: Option<(std::fs::File, std::time::Instant)>,
}

impl LogReader {
    /// How long an idle viewer trusts its open file. Compaction shortens the
    /// log in place, but a log that is replaced is only seen by opening again.
    const MAX_AGE: Duration = Duration::from_secs(5);

    fn new(path: String) -> Self {
        Self { path, open: None }
    }

    /// Read bytes after `offset`, optionally stopping at `through`. A file
    /// smaller than the remembered offset was compacted; reset to its new EOF
    /// without replaying tens of megabytes of retained history.
    fn read(&mut self, offset: u64, through: Option<u64>) -> std::io::Result<(u64, Vec<u8>)> {
        let (f, _) = match &mut self.open {
            Some(open) => open,
            none => none.insert((std::fs::File::open(&self.path)?, std::time::Instant::now())),
        };
        let size = f.metadata()?.len();
        if size < offset {
            return Ok((size, Vec::new()));
        }
        let end = through.unwrap_or(size).min(size);
        if end <= offset {
            return Ok((end, Vec::new()));
        }
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = vec![0; (end - offset) as usize];
        f.read_exact(&mut buf)?;
        Ok((end, buf))
    }

    /// `read` on the blocking pool. Any failure drops the file, so the next
    /// read opens it again.
    async fn read_blocking(
        &mut self,
        offset: u64,
        through: Option<u64>,
    ) -> std::io::Result<(u64, Vec<u8>)> {
        let mut reader = Self {
            path: self.path.clone(),
            open: self.open.take(),
        };
        let (open, result) = tokio::task::spawn_blocking(move || {
            let result = reader.read(offset, through);
            (reader.open, result)
        })
        .await
        .map_err(std::io::Error::other)?;
        self.open = open.filter(|_| result.is_ok());
        result
    }

    /// Call when there is nothing new, so that keystrokes rarely wait for the
    /// next open.
    fn release_if_old(&mut self) {
        if self
            .open
            .as_ref()
            .is_some_and(|(_, at)| at.elapsed() >= Self::MAX_AGE)
        {
            self.open = None;
        }
    }
}

fn decode_log(buf: &[u8], raw: bool) -> String {
    if raw {
        String::from_utf8_lossy(buf).into_owned()
    } else {
        let stripped = strip_ansi_escapes::strip(buf);
        String::from_utf8_lossy(&stripped).into_owned()
    }
}

// ---- /api/send --------------------------------------------------------------

fn control_code(name: &str) -> &'static str {
    match name {
        "enter" | "cr" | "return" => "\r",
        "esc" | "escape" => "\x1b",
        "ctrl-c" | "ctrl+c" => "\x03",
        "ctrl-y" | "ctrl+y" => "\x19",
        "ctrl-d" | "ctrl+d" => "\x04",
        "ctrl-\\" | "ctrl+\\" => "\x1c",
        "tab" => "\t",
        "up" => "\x1b[A",
        "down" => "\x1b[B",
        "right" => "\x1b[C",
        "left" => "\x1b[D",
        _ => "",
    }
}

/// Is `s` PURELY terminal auto-reply chatter — one or more Cursor Position
/// Reports (`ESC[r;cR`, incl. the `?`-prefixed DECXCPR form), Device
/// Attributes (`ESC[?..c` / `ESC[>..c`) or Device Status Reports (`ESC[<n>n`)?
/// Mirrors `isTerminalReply` in `ts/terminalReply.ts`: such writes are protocol
/// noise, not input, so they must not advance the input activity marker.
pub fn is_terminal_reply(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0;
    while i < b.len() {
        // OSC colour / palette replies (`ESC]10|11|12;rgb:..` / `ESC]4;N;rgb:..`),
        // ended by BEL or ST: mirrors `isUnpromptedTerminalReply` in ts/terminalReply.ts.
        if b[i] == 0x1b && b.get(i + 1) == Some(&b']') {
            match osc_color_reply_len(&b[i..]) {
                Some(n) => {
                    i += n;
                    continue;
                }
                None => return false,
            }
        }
        if !(b[i] == 0x1b && b.get(i + 1) == Some(&b'[')) {
            return false;
        }
        i += 2;
        let start = i;
        match b.get(i) {
            Some(b'?') => {
                // `?<digits;...>R` (DECXCPR) or `?<digits;...>c` (DA)
                i += 1;
                let s0 = i;
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == b';') {
                    i += 1;
                }
                match b.get(i) {
                    Some(b'c') => {}
                    Some(b'R') if i > s0 && b[s0].is_ascii_digit() => {}
                    _ => return false,
                }
            }
            Some(b'>') => {
                i += 1;
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == b';') {
                    i += 1;
                }
                if b.get(i) != Some(&b'c') {
                    return false;
                }
            }
            _ => {
                // `<digits;...>R` (CPR) or `<digits?>n` (DSR)
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == b';') {
                    i += 1;
                }
                let params = &b[start..i];
                match b.get(i) {
                    Some(b'n') if params.iter().all(|c| c.is_ascii_digit()) => {}
                    Some(b'R')
                        if !params.is_empty()
                            && params[0].is_ascii_digit()
                            && !params.ends_with(b";") =>
                    {
                        if params.contains(&b';')
                            && params.split(|c| *c == b';').any(|p| p.is_empty())
                        {
                            return false;
                        }
                    }
                    _ => return false,
                }
            }
        }
        i += 1;
    }
    true
}

/// Length of a leading `ESC ] (10|11|12 | 4;<n>) ; rgb:<h>[/<h>..] (BEL | ESC \\)` reply.
fn osc_color_reply_len(b: &[u8]) -> Option<usize> {
    let mut i = 2; // past ESC ]
    let digits = |i: &mut usize| {
        let s = *i;
        while *i < b.len() && b[*i].is_ascii_digit() {
            *i += 1;
        }
        &b[s..*i]
    };
    match digits(&mut i) {
        b"10" | b"11" | b"12" => {}
        b"4" => {
            if b.get(i) != Some(&b';') {
                return None;
            }
            i += 1;
            if digits(&mut i).is_empty() {
                return None;
            }
        }
        _ => return None,
    }
    if !b[i..].starts_with(b";rgb:") {
        return None;
    }
    i += 5;
    loop {
        let s = i;
        while i < b.len() && b[i].is_ascii_hexdigit() {
            i += 1;
        }
        if !(1..=4).contains(&(i - s)) {
            return None;
        }
        if b.get(i) == Some(&b'/') {
            i += 1;
        } else {
            break;
        }
    }
    match b.get(i) {
        Some(0x07) => Some(i + 1),
        Some(0x1b) if b.get(i + 1) == Some(&b'\\') => Some(i + 2),
        _ => None,
    }
}

fn write_fifo(path: &str, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)?;
        f.write_all(data)?;
        return Ok(());
    }
    #[cfg(not(unix))]
    {
        let mut f = std::fs::OpenOptions::new().write(true).open(path)?;
        f.write_all(data)?;
        Ok(())
    }
}

fn send_target_mismatch(rec: &PidRecord, req: &Value) -> Option<String> {
    if let Some(v) = req.get("expectedPid").filter(|v| !v.is_null()) {
        let Some(expected_pid) = v.as_u64().filter(|p| *p > 0) else {
            return Some(format!(
                "target changed: expected pid {v}, resolved pid {}",
                rec.pid
            ));
        };
        if u64::from(rec.pid) != expected_pid {
            return Some(format!(
                "target changed: expected pid {expected_pid}, resolved pid {}",
                rec.pid
            ));
        }
    }
    if let Some(v) = req.get("expectedCli").filter(|v| !v.is_null()) {
        let expected_cli = v.as_str().map(str::trim).unwrap_or("");
        let actual_cli = rec.cli.trim();
        if expected_cli.is_empty() || !actual_cli.eq_ignore_ascii_case(expected_cli) {
            return Some(format!(
                "target changed: expected cli {}, resolved cli {}",
                if expected_cli.is_empty() {
                    v.to_string()
                } else {
                    expected_cli.to_string()
                },
                if actual_cli.is_empty() {
                    "unknown"
                } else {
                    actual_cli
                }
            ));
        }
    }
    if let Some(v) = req.get("expectedAgentId").filter(|v| !v.is_null()) {
        let expected_id = v.as_str().map(str::trim).unwrap_or("");
        let actual_id = rec.agent_id.as_deref().map(str::trim).unwrap_or("");
        if expected_id.is_empty()
            || actual_id.is_empty()
            || !actual_id.eq_ignore_ascii_case(expected_id)
        {
            return Some(format!(
                "target changed: expected agent_id {}, resolved agent_id {}",
                if expected_id.is_empty() {
                    v.to_string()
                } else {
                    expected_id.to_string()
                },
                if actual_id.is_empty() {
                    "none"
                } else {
                    actual_id
                }
            ));
        }
    }
    if let Some(v) = req.get("expectedStartedAt").filter(|v| !v.is_null()) {
        let Some(expected_started_at) = v.as_i64().filter(|ts| *ts > 0) else {
            return Some(format!(
                "target changed: expected started_at {v}, resolved started_at {}",
                rec.started_at
            ));
        };
        if rec.started_at <= 0 || rec.started_at != expected_started_at {
            return Some(format!(
                "target changed: expected started_at {expected_started_at}, resolved started_at {}",
                if rec.started_at > 0 {
                    rec.started_at.to_string()
                } else {
                    "none".to_string()
                }
            ));
        }
    }
    None
}

/// Is any `expected*` identity-guard field set on this send request?
fn is_guarded_send(req: &Value) -> bool {
    [
        "expectedPid",
        "expectedCli",
        "expectedAgentId",
        "expectedStartedAt",
    ]
    .iter()
    .any(|k| req.get(*k).is_some_and(|v| !v.is_null()))
}

/// Guarded delivery (any `expected*` field set) must not type into a record that
/// has exited or whose process is gone: `resolve_one` falls back to a dead record
/// when nothing live matches, and the identity guard alone would still pass it.
fn send_target_gone(rec: &PidRecord, req: &Value) -> Option<String> {
    let guarded = is_guarded_send(req);
    if guarded && (rec.status == "exited" || !is_process_alive(rec.pid)) {
        return Some(format!("pid {}: target agent has exited", rec.pid));
    }
    None
}

/// Re-validate a guarded send target right before the delayed trailing write
/// (the paste-settle gap is long enough for the agent to exit or be replaced).
/// `fresh` is the re-resolved record; returns a 409 reason, or None to proceed.
fn recheck_guarded_target(
    rec: &PidRecord,
    req: &Value,
    fresh: Result<PidRecord, String>,
) -> Option<String> {
    let guarded = is_guarded_send(req);
    if !guarded {
        return None;
    }
    let Ok(fresh) = fresh else {
        return Some(format!("pid {}: target agent is no longer live", rec.pid));
    };
    if fresh.pid != rec.pid {
        return Some(format!(
            "target changed: resolved pid {}, now resolves to pid {}",
            rec.pid, fresh.pid
        ));
    }
    send_target_gone(&fresh, req).or_else(|| send_target_mismatch(&fresh, req))
}

async fn handle_send(body: &str) -> ApiResponse {
    handle_send_with(body, std::sync::Arc::new(|_| true), false).await
}

/// Scoped variant of `/api/send`: resolves `keyword` strictly within `keep`
/// (off the Tokio async worker thread), skips host `remotes.yaml` alias
/// expansion, returns uniform `403 "agent not shared"` on miss, and rechecks
/// scope + target identity after the 200ms paste settle even for unguarded sends.
pub(crate) async fn handle_send_scoped(
    body: &str,
    keep: impl Fn(&PidRecord) -> bool + Send + Sync + 'static,
) -> ApiResponse {
    handle_send_with(body, std::sync::Arc::new(keep), true).await
}

async fn handle_send_with(
    body: &str,
    keep: std::sync::Arc<dyn Fn(&PidRecord) -> bool + Send + Sync>,
    scoped: bool,
) -> ApiResponse {
    let Ok(req) = serde_json::from_str::<Value>(body) else {
        return text(400, "invalid JSON body");
    };
    let kw = match req.get("keyword") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) if scoped => n.to_string(),
        _ => String::new(),
    };
    if kw.is_empty() {
        return text(400, "missing keyword");
    }
    let mut msg = req
        .get("msg")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // A message from a shared room names the room, not our alias for it, in
    // its reply hint; fill ours in (serve/reply_alias.rs). Never expand local
    // remotes.yaml aliases for scoped callers so they cannot probe alias names.
    if !scoped
        && regex::Regex::new(r"^<ay-(?:remote-)?msg(?:-[0-9a-f]{8})? ")
            .unwrap()
            .is_match(&msg)
        && (msg.contains("<alias-for-room-") || msg.contains("&lt;alias-for-room-"))
    {
        let aliases = super::reply_alias::room_aliases();
        msg = super::reply_alias::fill_room_alias(&msg, |room| aliases.get(room).cloned());
    }
    let code = req
        .get("code")
        .and_then(|v| v.as_str())
        .unwrap_or("enter")
        .to_lowercase();
    let rec = {
        let kw_resolve = kw.clone();
        let keep_resolve = keep.clone();
        let resolved =
            tokio::task::spawn_blocking(move || resolve_one_in(&kw_resolve, |r| keep_resolve(r)))
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
        match resolved {
            Ok(r) => r,
            Err(e) => {
                return if scoped {
                    text(403, "agent not shared")
                } else {
                    text(404, e)
                };
            }
        }
    };
    if let Some(reason) = send_target_mismatch(&rec, &req) {
        return text(409, reason);
    }
    if let Some(reason) = send_target_gone(&rec, &req) {
        return text(409, reason);
    }
    let Some(fifo) = rec.fifo_file.clone() else {
        return text(409, format!("pid {}: no fifo_file", rec.pid));
    };

    // Stream-mode agents expect structured NDJSON envelopes on their FIFO
    // (messages, interrupts, and permission/question answers) rather than raw
    // terminal keystrokes.
    if crate::stream::state::is_stream_record(&rec) {
        let interrupt = req
            .get("interrupt")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || matches!(code.as_str(), "ctrl-c" | "ctrl+c" | "esc" | "escape");
        let answer = req.get("answer").and_then(|a| {
            let req_id = a
                .get("reqId")
                .or_else(|| a.get("req_id"))
                .and_then(|v| v.as_str())?
                .to_string();
            let choice = a.get("choice").and_then(|v| v.as_str())?.to_string();
            Some((req_id, choice))
        });
        let text_opt = if msg.is_empty() { None } else { Some(msg) };
        let stream_req = crate::stream::send::StreamSendRequest {
            text: text_opt,
            interrupt,
            answer,
            timeout_ms: 30_000,
            wait_receipt: false,
        };
        let (receipt_id, payload) = match crate::stream::send::build_fifo_payload(&rec, &stream_req)
        {
            Ok(p) => p,
            Err(e) => return text(400, e),
        };
        return match write_fifo(&fifo, payload.as_bytes()) {
            Ok(()) => {
                crate::fifo::touch_input_activity(rec.pid);
                json_res(
                    200,
                    &json!({
                        "ok": true,
                        "pid": rec.pid,
                        "cli": rec.cli,
                        "cwd": rec.cwd,
                        "agentId": rec.agent_id,
                        "mode": "stream",
                        "receiptId": receipt_id,
                    }),
                )
            }
            Err(e) => text(
                409,
                format!("pid {}: stream fifo write failed: {e}", rec.pid),
            ),
        };
    }

    let trailing = control_code(&code);
    // The FIFO is opened O_NONBLOCK and a keystroke is only a few bytes. Moving
    // every write through Tokio's blocking pool added scheduler jitter larger
    // than the actual local I/O (several milliseconds under agent load). Keep
    // this tiny nonblocking syscall on the request task; errors still propagate
    // synchronously and no unbounded wait is possible.
    let write = |data: &[u8]| write_fifo(&fifo, data);
    let result = if !msg.is_empty() && !trailing.is_empty() {
        // typed text first, control code 200 ms later (mirrors the TS daemon)
        match write(msg.as_bytes()) {
            Ok(()) => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                if is_guarded_send(&req) || scoped {
                    let fresh = {
                        let kw_recheck = kw.clone();
                        let keep_recheck = keep.clone();
                        tokio::task::spawn_blocking(move || {
                            resolve_one_in(&kw_recheck, |r| keep_recheck(r))
                        })
                        .await
                        .unwrap_or_else(|e| Err(e.to_string()))
                    };
                    if is_guarded_send(&req) {
                        if let Some(reason) = recheck_guarded_target(&rec, &req, fresh.clone()) {
                            return text(409, reason);
                        }
                    }
                    if scoped {
                        let still_same_target = matches!(
                            &fresh,
                            Ok(f) if f.pid == rec.pid && f.fifo_file.as_deref() == Some(fifo.as_str())
                        );
                        if !still_same_target {
                            return text(
                                409,
                                format!("pid {}: scoped target changed or left scope", rec.pid),
                            );
                        }
                    }
                }
                write(trailing.as_bytes())
            }
            Err(e) => Err(e),
        }
    } else {
        write(format!("{msg}{trailing}").as_bytes())
    };
    match result {
        Ok(()) => {
            // Terminal auto-replies forwarded by a viewer are protocol noise, not
            // input: only meaningful writes advance the idle clock's marker.
            if !is_terminal_reply(&msg) {
                crate::fifo::touch_input_activity(rec.pid);
            }
            json_res(
                200,
                &json!({
                    "ok": true,
                    "pid": rec.pid,
                    "cli": rec.cli,
                    "cwd": rec.cwd,
                    "agentId": rec.agent_id,
                }),
            )
        }
        Err(e) => text(409, format!("pid {}: fifo write failed: {e}", rec.pid)),
    }
}

// ---- misc endpoints ----------------------------------------------------------

pub(crate) fn hostname() -> String {
    #[cfg(unix)]
    {
        // Keep the FULL hostname (e.g. "laptop.local") — the TS daemon reports
        // os.hostname() verbatim, and the console dedupes agents by host
        // label; a stripped domain would make the same machine look like two
        // hosts.
        let name = crate::identity::raw_hostname();
        if !name.is_empty() {
            return name;
        }
    }
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".into())
}

fn whoami_host() -> String {
    // A room member's chosen name (AY_NAME, see serve/room_member.rs) is how
    // viewers tell the room's hosts apart; containers' hostnames are random.
    if let Some(n) = std::env::var("AY_NAME")
        .ok()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
    {
        return n;
    }
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok();
    match user {
        Some(u) if !u.is_empty() => format!("{u}@{}", hostname()),
        _ => hostname(),
    }
}

fn host_info() -> Value {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(0);
    // Only getloadavg (unix) writes into it; stays all-zero elsewhere.
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut loadavg = [0f64; 3];
    // SAFETY: getloadavg writes at most 3 doubles, the array's length.
    #[cfg(unix)]
    unsafe {
        libc::getloadavg(loadavg.as_mut_ptr(), 3);
    }
    // `free` keeps Node os.freemem() semantics so this matches the TS daemon;
    // `available` is the additive field a UI should prefer, because "free" alone
    // under-reports usable memory by a wide margin (an order of magnitude is
    // typical on macOS, where free excludes reclaimable inactive pages). See
    // serve::host_stats for the full rationale.
    let mem = host_stats::mem_stats();
    // Managed vs unattributed resource split, from the background sampler, for
    // the room header line ("2.3G/9.6G of 36G"). Degrades to zeros before the
    // sampler's first pass.
    let (bucket_secs, managed, unattributed) = crate::serve::sampler::res_totals();
    json!({
        "host": hostname(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "cpus": cpus,
        "loadavg": loadavg,
        "mem": { "total": mem.total, "free": mem.free, "available": mem.available },
        "uptime": host_stats::uptime_secs(),
        "resources": {
            "bucket_secs": bucket_secs,
            "managed_rss": managed.rss,
            "managed_procs": managed.procs,
            "unattributed_rss": unattributed.rss,
            "unattributed_procs": unattributed.procs,
        },
        "caps": { "send": true, "kill": false, "spawn": false, "spawnHook": false, "provision": false },
    })
}

/// The per-agent resource window for the console heatmap, keyed by wrapper pid.
/// Null when the sampler has not yet recorded this agent.
fn res_field(pid: u32) -> Value {
    match crate::serve::sampler::res_series(pid) {
        Some((bucket_secs, series)) => {
            let t: Vec<i64> = series.iter().map(|(t, _)| *t).collect();
            let cpu: Vec<f64> = series.iter().map(|(_, b)| b.cpu_seconds).collect();
            let rss: Vec<u64> = series.iter().map(|(_, b)| b.rss).collect();
            let procs: Vec<usize> = series.iter().map(|(_, b)| b.procs).collect();
            json!({
                "bucket_secs": bucket_secs,
                "t": t,
                "cpu_seconds": cpu,
                "rss": rss,
                "procs": procs,
            })
        }
        None => Value::Null,
    }
}

// ---- router -------------------------------------------------------------------

pub(crate) fn parse_query(query: &str) -> std::collections::HashMap<String, String> {
    let mut values = std::collections::HashMap::new();
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        values
            .entry(key.into_owned())
            .or_insert_with(|| value.into_owned());
    }
    values
}

pub(crate) fn url_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(v);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Handle one API request. `path_with_query` like "/api/ls?all=1".
/// Auth is the caller's job (the WebRTC bridge injects the master token).
/// Append one perf beacon row, then cap the file by keeping the newest half
/// once it passes 4MB. Best-effort throughout: a failed beacon write must never
/// surface as an error to the viewer.
fn perf_beacon(b: &Value) {
    let clip = |k: &str, n: usize| {
        b.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .chars()
            .take(n)
            .collect::<String>()
    };
    let line = json!({
        "t": now_ms(),
        "room": clip("room", 64),
        "viewer": clip("viewer", 64),
        "build": clip("build", 16),
        "ua": clip("ua", 120),
        "summary": b.get("summary").cloned().unwrap_or(Value::Null),
    });
    let home = global_dir();
    let file = home.join("perf-beacons.jsonl");
    std::fs::create_dir_all(&home).ok();
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
    {
        writeln!(f, "{line}").ok();
    }
    if std::fs::metadata(&file)
        .map(|m| m.len() > 4 * 1024 * 1024)
        .unwrap_or(false)
    {
        if let Ok(bytes) = std::fs::read(&file) {
            // Cut at the midpoint, then resume at the next line start — that
            // also lands us back on a UTF-8 boundary.
            let mid = bytes.len() / 2;
            let start = bytes[mid..]
                .iter()
                .position(|b| *b == b'\n')
                .map(|i| mid + i + 1);
            std::fs::write(&file, &bytes[start.unwrap_or(bytes.len())..]).ok();
        }
    }
}

pub async fn handle(method: &str, path_with_query: &str, body: &str) -> ApiResponse {
    let (path, query) = match path_with_query.split_once('?') {
        Some((p, q)) => (p, q),
        None => (path_with_query, ""),
    };
    let q = parse_query(query);
    let all = q.get("all").map(|v| v == "1").unwrap_or(false);
    let active = q.get("active").map(|v| v == "1").unwrap_or(false);
    let keyword = q.get("keyword").cloned().unwrap_or_default();

    match (method, path) {
        ("GET", "/api/ls") => {
            let entries = tokio::task::spawn_blocking(move || ls_json(all, active, &keyword))
                .await
                .unwrap_or_default();
            json_res(200, &Value::Array(entries))
        }
        ("GET", "/api/ls/subscribe") => ApiResponse {
            status: 200,
            content_type: "text/event-stream".into(),
            body: Body::Stream(spawn_ls_subscribe(all, active, keyword.clone())),
        },
        ("GET", "/api/whoami") => json_res(200, &json!({ "host": whoami_host() })),
        ("GET", "/api/version") => json_res(
            200,
            &json!({
                "version": env!("CARGO_PKG_VERSION"),
                "features": ["rtc-stdin-v1"],
                "sendTargetGuard": true,
            }),
        ),
        ("GET", "/api/schedule-summary") => {
            // The JS CLI owns both local schedule sources. Its JSON mode only
            // exports timetable fields and works without an account or network.
            let run = || {
                let launcher = std::env::var_os("AGENT_YES_JS_CLI")
                    .or_else(|| crate::serve::control::ay_on_users_path().map(Into::into))
                    .unwrap_or_else(|| "ay".into());
                let mut cmd = super::ws::as_user(launcher);
                cmd.args(["schedule", "list", "--json"]);
                super::ws::run_capture(cmd, std::time::Duration::from_secs(6))
            };
            let done = tokio::task::spawn_blocking(run).await;
            let rows = done.ok().filter(|answer| answer.ok);
            match rows.and_then(|answer| serde_json::from_str::<Vec<Value>>(&answer.stdout).ok()) {
                Some(rows) => json_res(200, &Value::Array(rows)),
                None => text(503, "Schedule unavailable"),
            }
        }
        ("GET", "/api/host") => json_res(200, &host_info()),
        ("GET", p) if p.starts_with("/api/size/") => {
            let kw = url_decode(&p["/api/size/".len()..]);
            match resolve_one(&kw) {
                Ok(r) => json_res(200, &size_json_for(&r)),
                Err(e) => text(404, e),
            }
        }
        ("GET", "/api/presence") => json_res(200, &crate::serve::nego::presence_get().await),
        ("POST", "/api/presence") => {
            let Ok(v) = serde_json::from_str::<Value>(body) else {
                return text(400, "invalid JSON body");
            };
            match crate::serve::nego::presence_post(&v).await {
                Ok(()) => text(204, ""),
                Err((status, msg)) => text(status, msg),
            }
        }
        ("POST", p) if p.starts_with("/api/resize/") => {
            let kw = url_decode(&p["/api/resize/".len()..]);
            match resolve_one(&kw) {
                Ok(r) => resize_for(&r, body).await,
                Err(e) => text(404, e),
            }
        }
        // `ay status <remote>:<kw>` / `ay read <remote>:<kw>` — the TS daemon
        // served these but this one 404'd them, so every remote status/read
        // against a Rust `ay serve` failed with "not found".
        ("GET", p) if p.starts_with("/api/status/") => {
            let kw = url_decode(&p["/api/status/".len()..]);
            match tokio::task::spawn_blocking(move || resolve_one(&kw).map(|r| status_json_for(&r)))
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
            {
                Ok(v) => json_res(200, &v),
                Err(e) => text(404, e),
            }
        }
        ("GET", p) if p.starts_with("/api/read/") => {
            let kw = url_decode(&p["/api/read/".len()..]);
            let mode = q.get("mode").cloned().unwrap_or_else(|| "tail".into());
            let n = q
                .get("n")
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|n| *n > 0)
                .unwrap_or(96);
            match tokio::task::spawn_blocking(move || read_text(&kw, &mode, n))
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
            {
                Ok(body) => ApiResponse {
                    status: 200,
                    content_type: "text/plain; charset=utf-8".into(),
                    body: Body::Full(body.into_bytes()),
                },
                Err(e) => text(404, e),
            }
        }
        ("GET", p) if p.starts_with("/api/events/") => {
            let kw = url_decode(&p["/api/events/".len()..]);
            match resolve_one(&kw) {
                Ok(r) => events_for(&r),
                Err(e) => text(404, e),
            }
        }
        ("GET", p) if p.starts_with("/api/tail/") => {
            let kw = url_decode(&p["/api/tail/".len()..]);
            let raw = q.get("raw").map(|v| v == "1").unwrap_or(false);
            match resolve_one(&kw) {
                Ok(r) => tail_for(&r, raw),
                Err(e) => text(404, e),
            }
        }
        ("POST", "/api/send") => handle_send(body).await,
        ("GET", "/api/spawn-config") => crate::serve::control::spawn_config(),
        ("GET", "/api/notes") => json_res(200, &crate::serve::discover::notes(&global_dir())),
        ("GET", "/api/graph") => {
            let records: Vec<PidRecord> = read_records()
                .into_iter()
                .filter(|r| r.status != "exited")
                .collect();
            let sizes = records
                .iter()
                .filter_map(|r| {
                    crate::serve::nego::read_ptysize(r.pid)
                        .map(|(c, rows)| (r.pid, (c as u16, rows as u16)))
                })
                .collect();
            json_res(
                200,
                &crate::serve::graph::build(crate::serve::graph::GraphInput {
                    records: &records,
                    hostname: hostname(),
                    reads: crate::serve::discover::read_edges(&global_dir()),
                    sizes,
                }),
            )
        }
        // Workspace routes — native ports of the TS handlers (ts/serve.ts →
        // rs/src/serve/ws.rs): the console's /ws browser and the New-agent
        // form's repo/branch combobox. Directory walks + git/gh subprocesses,
        // so each runs on the blocking pool.
        ("GET", "/api/ws") => tokio::task::spawn_blocking(|| {
            let records = read_records();
            json_res(200, &crate::serve::ws::ls_json(&records))
        })
        .await
        .unwrap_or_else(|e| text(500, e.to_string())),
        ("GET", "/api/ws/status") => {
            let Some(dir) = q.get("path").cloned().filter(|s| !s.is_empty()) else {
                return text(400, "missing ?path=<workspace dir>");
            };
            tokio::task::spawn_blocking(move || {
                let records = read_records();
                match crate::serve::ws::status_json(&records, &dir) {
                    Ok(v) => json_res(200, &v),
                    Err((code, msg)) => text(code, msg),
                }
            })
            .await
            .unwrap_or_else(|e| text(500, e.to_string()))
        }
        ("GET", "/api/ws/repos") => {
            tokio::task::spawn_blocking(|| json_res(200, &crate::serve::ws::repos_json()))
                .await
                .unwrap_or_else(|e| text(500, e.to_string()))
        }
        ("GET", "/api/ws/branches") => {
            let repo = q.get("repo").cloned().unwrap_or_default();
            tokio::task::spawn_blocking(move || match crate::serve::ws::branches_json(&repo) {
                Ok(v) => json_res(200, &v),
                Err((code, msg)) => text(code, msg),
            })
            .await
            .unwrap_or_else(|e| text(500, e.to_string()))
        }
        // The console polls this every 1.5s per viewer and it touches one file
        // per distinct cwd plus the pid index, so it belongs on the blocking
        // pool for the same reason /api/ls does: run inline and each poll pins
        // an async worker for the whole scan.
        ("GET", "/api/edges") => tokio::task::spawn_blocking(|| {
            let cwds: Vec<String> = read_records().into_iter().map(|r| r.cwd).collect();
            json_res(
                200,
                &json!({
                    "reads": crate::serve::discover::read_edges(&global_dir()),
                    "sends": crate::serve::discover::message_edges(&cwds),
                }),
            )
        })
        .await
        .unwrap_or_else(|e| text(500, e.to_string())),
        ("GET", "/api/search") => {
            let needle = q.get("q").cloned().unwrap_or_default().trim().to_string();
            let budget = q
                .get("budget_ms")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(900)
                .min(3_000);
            tokio::task::spawn_blocking(move || search_json(&needle, budget))
                .await
                .map(|v| json_res(200, &v))
                .unwrap_or_else(|e| text(500, e.to_string()))
        }
        ("POST", "/api/kill") => crate::serve::control::kill(body),
        ("POST", "/api/restart") => crate::serve::control::restart(body),
        // A provisioned spawn (`from` clone / `fork` worktree) can run git for
        // minutes — keep it off the async workers.
        ("POST", "/api/spawn") => {
            let body = body.to_string();
            tokio::task::spawn_blocking(move || crate::serve::control::spawn(&body))
                .await
                .unwrap_or_else(|e| text(500, e.to_string()))
        }

        // ── Widget sensor broker ────────────────────────────────────────────
        // The Rust daemon issues master tokens only (no scoped-token minting),
        // so the subject/caps binding is always unrestricted here; the broker
        // still enforces it so a scoped path can be wired in later unchanged.
        ("POST", "/api/widget/register") => match serde_json::from_str::<Value>(body) {
            Ok(v) => json_res(200, &crate::serve::widget::register(&v, None)),
            Err(_) => text(400, "invalid JSON body"),
        },
        ("GET", "/api/widget/list") => json_res(200, &crate::serve::widget::list()),
        ("GET", p) if p.starts_with("/api/widget/poll/") => {
            let vid = url_decode(&p["/api/widget/poll/".len()..]);
            ApiResponse {
                status: 200,
                content_type: "text/event-stream".into(),
                body: Body::Stream(crate::serve::widget::poll(vid)),
            }
        }
        ("POST", "/api/widget/result") => match serde_json::from_str::<Value>(body) {
            Ok(v) => json_res(200, &crate::serve::widget::result(&v)),
            Err(_) => text(400, "invalid JSON body"),
        },
        ("POST", "/api/widget/read") => match serde_json::from_str::<Value>(body) {
            Ok(v) => match crate::serve::widget::read(&v, None, None).await {
                Ok(res) => json_res(200, &res),
                Err((status, msg)) => text(status, msg),
            },
            Err(_) => text(400, "invalid JSON body"),
        },

        // POST /api/perf-beacon — a viewer that MEASURED slowness reports it.
        // Purely local: rows append to <AGENT_YES_HOME>/perf-beacons.jsonl so a
        // headless watcher can see slowness without driving a browser.
        ("POST", "/api/perf-beacon") => match serde_json::from_str::<Value>(body) {
            Ok(v) => {
                perf_beacon(&v);
                text(204, "")
            }
            Err(_) => text(400, "invalid JSON body"),
        },

        // ── Single-agent view-only shares (ts/agentShare.ts port) ───────────
        // Mint / list / revoke scoped share rooms. Reachable by whoever already
        // holds full control of this host — a scoped viewer can't get here (its
        // scope filter default-denies /api/share*).
        ("POST", "/api/share") => {
            let Ok(v) = serde_json::from_str::<Value>(body) else {
                return text(400, "invalid JSON body");
            };
            let Some(agent) = v
                .get("agent")
                .and_then(|a| a.as_str())
                .filter(|a| !a.is_empty())
            else {
                return text(400, "agent required");
            };
            let perm = v.get("perm").and_then(|p| p.as_str()).unwrap_or("r");
            if perm != "r" && perm != "rw" {
                return text(400, format!("invalid perm {perm} (want r or rw)"));
            }
            match crate::serve::agent_share::create(
                agent,
                perm,
                crate::serve::share::DEFAULT_SIGHOST,
            )
            .await
            {
                Ok(share) => json_res(200, &share),
                Err((status, msg)) => text(status, msg),
            }
        }
        ("GET", "/api/shares") => json_res(200, &crate::serve::agent_share::list_json()),
        ("DELETE", p) if p.starts_with("/api/share/") => {
            let id = url_decode(&p["/api/share/".len()..]);
            if crate::serve::agent_share::revoke(&id) {
                text(200, "revoked")
            } else {
                text(404, "no such share")
            }
        }

        // ── Port exposures through the edge relay (ts/expose.ts port) ───────
        ("POST", "/api/expose") => {
            let Ok(v) = serde_json::from_str::<Value>(body) else {
                return text(400, "invalid JSON body");
            };
            let port = v.get("port").and_then(|p| p.as_u64()).unwrap_or(0);
            if port < 1 || port > 65535 {
                return text(400, "valid port required");
            }
            let relay = v.get("relay").and_then(|r| r.as_str());
            match crate::serve::expose::ensure(port as u16, relay).await {
                Ok(out) => json_res(200, &out),
                Err(e) => text(502, format!("expose failed: {e:#}")),
            }
        }
        ("GET", "/api/exposes") => json_res(200, &crate::serve::expose::list().await),
        ("DELETE", p) if p.starts_with("/api/expose/") => {
            match p["/api/expose/".len()..].parse::<u16>() {
                Ok(port) if crate::serve::expose::stop(port).await => text(200, "revoked"),
                _ => text(404, "no such exposure"),
            }
        }

        ("OPTIONS", _) => text(204, ""),
        _ => text(404, "not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic agent log: transcript lines that scroll off, a todo block
    /// that later output pushes far up, a spinner block redrawn in place, and
    /// optionally a numbered menu or a switch to the alternate screen.
    fn synthetic_log(frames: usize, menu: bool, alt: bool) -> Vec<u8> {
        let mut out = String::new();
        out.push_str("\x1b]0;synthetic task\x07");
        out.push_str(
            "  ⎿  ☒ parse the config\r\n     ◼ render the list\r\n     ☐ write the tests\r\n",
        );
        for i in 0..frames {
            if i > 0 {
                out.push_str("\x1b[3A\r");
            }
            if i % 2 == 0 {
                out.push_str(&format!(
                    "\x1b[2K\x1b[36m●\x1b[0m step {i}: index the alpha module\r\n"
                ));
            }
            out.push_str(&format!(
                "\x1b[2K✻ Compiling… ({i}s · esc to interrupt)\r\n"
            ));
            out.push_str("\x1b[2K  ? for shortcuts · 2 shells · 1 monitor\r\n\x1b[2K> \r\n");
        }
        if menu {
            // The spinner block gives way to the menu.
            out.push_str("\x1b[3A\r\x1b[JDo you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n");
        }
        if alt {
            out.push_str("\x1b[?1049h\x1b[2J");
            for i in 0..50 {
                out.push_str(&format!(
                    "\x1b[{};1H\x1b[2Kalt row {i}\x1b[45;1H✢ Drawing ({i}s)",
                    i % 40 + 1
                ));
            }
        }
        out.into_bytes()
    }

    #[test]
    fn screen_fields_come_from_the_end_of_the_log() {
        let dir = tempfile::tempdir().unwrap();
        let log = |name: &str, frames, menu, alt| {
            let path = dir.path().join(format!("{name}.raw.log"));
            std::fs::write(&path, synthetic_log(frames, menu, alt)).unwrap();
            path.to_str().unwrap().to_string()
        };
        let menu = log("menu", 1_500, true, false);
        assert!(log_needs_input(Some(&menu), "claude").is_string());
        let scrolled = log("scrolled", 3_000, false, false);
        assert_eq!(
            log_status_text(Some(&scrolled)).as_deref(),
            Some("✻ Compiling… (2999s · esc to interrupt)")
        );
        assert_eq!(
            log_badges(Some(&scrolled)),
            vec!["shells:2 shells", "monitors:1 monitor"]
        );
        // On the alternate screen that is all there is.
        let alternate = log("alternate", 1_000, false, true);
        assert_eq!(
            log_status_text(Some(&alternate)).as_deref(),
            Some("✢ Drawing (49s)")
        );
        let all = render_tail_lines(&alternate, 4 * 1024 * 1024, 0).unwrap().2;
        assert_eq!(all.len(), 45);
    }

    #[test]
    fn parse_status_text_spinner_and_hints() {
        let lines = vec![
            "✶ Verifying calendar meetings… (6m 30s · ↓ 19.5k tokens)".to_string(),
            "· esc to interrupt".to_string(),
        ];
        assert_eq!(
            parse_status_text(&lines).as_deref(),
            Some("✶ Verifying calendar meetings… (6m 30s · ↓ 19.5k tokens)")
        );
        let braille = vec!["⠋ Working on it".to_string()];
        assert_eq!(
            parse_status_text(&braille).as_deref(),
            Some("⠋ Working on it")
        );
        assert_eq!(parse_status_text(&["plain text".to_string()]), None);
    }

    #[test]
    fn numeric_keyword_is_identity_not_substring() {
        // Regression: after a fleet restore, one agent's resume prompt listed a
        // peer's pid. That record was newer, so `/w/#room:<pid>` tail+stdin
        // resolved to the wrong terminal while the pane header showed the
        // requested pid.
        let rec = |j: serde_json::Value| -> PidRecord { serde_json::from_value(j).unwrap() };
        let target = rec(json!({
            "pid": 1111, "cli": "claude", "cwd": "/repo/alpha",
            "prompt": "resume your lane",
            "log_file": null, "status": "active", "exit_code": null,
            "exit_reason": null, "started_at": 1_000, "agent_id": "aaaa0000bbbb"
        }));
        let peer = rec(json!({
            "pid": 2222, "cli": "claude", "cwd": "/repo/beta",
            "prompt": "peers respawned: alpha 1111, gamma 3333",
            "log_file": null, "status": "active", "exit_code": null,
            "exit_reason": null, "started_at": 2_000, "agent_id": "cccc0000dddd"
        }));
        // pid match stays exact; the pid inside another agent's prompt no longer matches
        assert!(matches_keyword(&target, "1111"));
        assert!(!matches_keyword(&peer, "1111"));
        // numeric keyword still reaches an all-digit agent_id prefix
        let digits = rec(json!({
            "pid": 42, "cli": "claude", "cwd": "/x", "prompt": null,
            "log_file": null, "status": "active", "exit_code": null,
            "exit_reason": null, "started_at": 3_000, "agent_id": "111134abcdef"
        }));
        assert!(matches_keyword(&digits, "1111"));
        // non-numeric keywords keep the substring rules
        assert!(matches_keyword(&peer, "repo/beta"));
        assert!(matches_keyword(&peer, "gamma"));
    }

    #[test]
    fn id_shaped_keyword_is_identity_not_substring() {
        // A parent's wrapper restarted under a new id; its old id, quoted in a
        // sublane's prompt, must not resolve to that sublane.
        let rec = |j: serde_json::Value| -> PidRecord { serde_json::from_value(j).unwrap() };
        let quoting = rec(json!({
            "pid": 3333, "cli": "claude", "cwd": "/repo/alpha/tree/d3e4f5a6b7c8",
            "prompt": "reply: ay send d3e4f5a6b7c8",
            "log_file": null, "status": "active", "exit_code": null,
            "exit_reason": null, "started_at": 1_000, "agent_id": "0123456789ab"
        }));
        assert!(!matches_keyword(&quoting, "d3e4f5a6b7c8"));
        assert!(matches_keyword(&quoting, "0123456789ab"));
        assert!(matches_keyword(&quoting, "0123456789AB"));
        // a short hex word keeps the substring rules
        assert!(matches_keyword(&quoting, "d3e4f5"));
    }

    #[test]
    fn log_title_multibyte_safe() {
        // Regression: a hand-rolled byte-index scan panicked on UTF-8
        // boundaries (Japanese titles), which nuked the whole /api/ls response.
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("t.raw.log");
        std::fs::write(
            &p,
            "前置き日本語\x1b]2;✳ 深夜定義の統一 — テスト\x07後続\x1b]0;\x07",
        )
        .unwrap();
        let t = log_title(Some(p.to_str().unwrap()));
        assert_eq!(t.as_deref(), Some("✳ 深夜定義の統一 — テスト"));
    }

    #[test]
    fn live_tail_gap_recovery_and_compaction_reset() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("tail.raw.log");
        std::fs::write(&p, b"abcdefghij").unwrap();
        let mut log = LogReader::new(p.to_string_lossy().into_owned());

        // A missing datagram between offsets 3 and 10 is recovered exactly.
        let (end, bytes) = log.read(3, Some(10)).unwrap();
        assert_eq!(end, 10);
        assert_eq!(bytes, b"defghij");

        // Snapshot de-duplication asks for an empty [EOF, EOF] range.
        let (end, bytes) = log.read(10, Some(10)).unwrap();
        assert_eq!(end, 10);
        assert!(bytes.is_empty());

        // Compaction makes the remembered offset invalid: reset, don't replay
        // retained history as if it were new output.
        std::fs::write(&p, b"new").unwrap();
        let (end, bytes) = log.read(10, None).unwrap();
        assert_eq!(end, 3);
        assert!(bytes.is_empty());
    }

    #[test]
    fn log_reader_keeps_the_file_open_but_notices_a_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("kept.raw.log");
        std::fs::write(&p, b"old").unwrap();
        let mut log = LogReader::new(p.to_string_lossy().into_owned());
        assert_eq!(log.read(0, None).unwrap().1, b"old");

        // An open viewer must not stop the agent from replacing its log.
        std::fs::remove_file(&p).unwrap();
        std::fs::write(&p, b"brand new").unwrap();
        log.release_if_old();
        assert!(log.open.is_some(), "a fresh handle is kept");
        assert_eq!(log.read(3, None).unwrap(), (3, Vec::new()));

        let (_, opened) = log.open.as_mut().unwrap();
        *opened = opened.checked_sub(LogReader::MAX_AGE).unwrap();
        log.release_if_old();
        assert_eq!(log.read(0, None).unwrap().1, b"brand new");
    }

    #[test]
    fn read_slices_rendered_lines_like_the_ts_daemon() {
        let screen: Vec<&str> = "one\ntwo  \nthree\nfour\n\n\n".lines().collect();
        let screen = &screen[..];
        assert_eq!(slice_lines(screen, "tail", 2), "three\nfour");
        assert_eq!(slice_lines(screen, "head", 2), "one\ntwo");
        assert_eq!(slice_lines(screen, "cat", 1), "one\ntwo\nthree\nfour");
        // n past either end clamps instead of panicking
        assert_eq!(slice_lines(screen, "tail", 99), "one\ntwo\nthree\nfour");
        assert_eq!(slice_lines(screen, "head", 99), "one\ntwo\nthree\nfour");
        assert_eq!(slice_lines::<&str>(&[], "tail", 5), "");
    }

    #[test]
    fn status_snapshot_matches_the_ts_shape() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("1111.raw.log");
        std::fs::write(&log, "hello\r\n").unwrap();
        let rec: PidRecord = serde_json::from_value(json!({
            "pid": 4_000_000_002u32, "cli": "claude", "cwd": "/repo/alpha",
            "prompt": null, "log_file": log.to_str().unwrap(), "status": "exited",
            "exit_code": 0, "exit_reason": "done", "started_at": 1_000,
            "agent_id": "abcdef123456",
        }))
        .unwrap();
        let v = status_json(&rec);
        assert_eq!(v["agent_id"], "abcdef123456");
        // exited maps to the local `ay status` vocabulary
        assert_eq!(v["state"], "stopped");
        assert_eq!(v["cwd"], "/repo/alpha");
        assert_eq!(v["exit_reason"], "done");
        assert!(v["log_mtime_ms"].is_null());
        for k in [
            "pid",
            "agent_id",
            "cli",
            "workdir",
            "workdir_source",
            "activity",
            "question",
            "note",
            "started_at",
            "age_ms",
            "exit_code",
            "log_file",
        ] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
    }

    #[tokio::test]
    async fn status_and_read_routes_exist() {
        // Regression: the Rust daemon had no /api/status/ or /api/read/, so a
        // remote `ay status|read|tail <host>:<kw>` got the router's bare
        // "not found" even for a live agent. An unknown keyword must now reach
        // the resolver and say so.
        for path in [
            "/api/status/zz-no-such-agent-zz",
            "/api/read/zz-no-such-agent-zz?mode=tail&n=5",
        ] {
            let res = handle("GET", path, "").await;
            assert_eq!(res.status, 404, "{path}");
            let Body::Full(b) = res.body else {
                panic!("{path}: streamed body")
            };
            let body = String::from_utf8_lossy(&b);
            assert!(body.contains("no agent matches"), "{path}: {body}");
        }
    }

    #[test]
    fn query_parameters_follow_form_encoding() {
        let q = parse_query("%71=a+b%2B%26%3D%2F%C3%A9&q=ignored&empty&encoded=%252F");
        assert_eq!(q["q"], "a b+&=/é");
        assert_eq!(q["empty"], "");
        assert_eq!(q["encoded"], "%2F");
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn quiet_tail_sends_a_heartbeat() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut tail = spawn_tail(
            4_000_000_002,
            file.path().to_string_lossy().into_owned(),
            true,
        );
        tail.recv().await.unwrap();
        let ping = tokio::time::timeout(Duration::from_millis(SSE_PING_MS + 500), tail.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ping, b": ping\n\n");
    }

    fn synth_rec(pid: u32, agent_id: &str, started_at: i64) -> PidRecord {
        serde_json::from_value(json!({
            "pid": pid,
            "cli": "bash",
            "cwd": "/repo/alpha",
            "started_at": started_at,
            "status": "active",
            "agent_id": agent_id,
        }))
        .unwrap()
    }

    #[test]
    fn pick_one_prefers_exact_agent_id_over_newer_prefix_match() {
        let recs = vec![
            synth_rec(0, "abcdef123456", 1_000),
            synth_rec(0, "abcdef1234567890", 2_000),
        ];
        let got = pick_one(recs, "abcdef123456").unwrap();
        assert_eq!(got.agent_id.as_deref(), Some("abcdef123456"));
    }

    #[test]
    fn recheck_guarded_target_catches_exit_or_swap_after_paste_settle() {
        let me = std::process::id();
        let rec = synth_rec(me, "a1b2c3d4e5f6", 1_700_000_000_000);
        let guard = json!({"expectedPid": me});
        // Unguarded sends are never rechecked.
        assert_eq!(
            recheck_guarded_target(&rec, &json!({}), Err("x".into())),
            None
        );
        // Still the same live record.
        assert_eq!(recheck_guarded_target(&rec, &guard, Ok(rec.clone())), None);
        // Vanished from the registry.
        assert!(recheck_guarded_target(&rec, &guard, Err("gone".into()))
            .unwrap()
            .contains("no longer live"));
        // Marked exited meanwhile.
        let mut exited = rec.clone();
        exited.status = "exited".into();
        assert!(recheck_guarded_target(&rec, &guard, Ok(exited))
            .unwrap()
            .contains("exited"));
        // Replaced by another pid.
        let other = synth_rec(me + 1, "a1b2c3d4e5f6", 1_700_000_000_000);
        assert!(recheck_guarded_target(&rec, &guard, Ok(other))
            .unwrap()
            .contains("now resolves to pid"));
    }

    #[test]
    fn unguarded_sends_skip_the_pre_enter_recheck() {
        assert!(!is_guarded_send(&json!({"keyword": "x", "msg": "hi"})));
        assert!(!is_guarded_send(&json!({"expectedPid": null})));
        assert!(is_guarded_send(&json!({"expectedCli": "bash"})));
        assert!(is_guarded_send(&json!({"expectedStartedAt": 5})));
    }

    #[test]
    fn send_target_gone_rejects_exited_or_dead_records_only_when_guarded() {
        let mut rec: PidRecord = serde_json::from_value(json!({
            "pid": 2222,
            "cli": "bash",
            "cwd": "/repo/alpha",
            "started_at": 1_700_000_000_000u64,
            "status": "exited",
        }))
        .unwrap();
        let guard = json!({"expectedPid": 2222});
        assert!(send_target_gone(&rec, &guard).unwrap().contains("exited"));
        assert_eq!(send_target_gone(&rec, &json!({})), None);
        // Status says active but the process is gone (pid 0 is never a live process).
        rec.status = "active".into();
        rec.pid = 0;
        assert!(send_target_gone(&rec, &guard).is_some());
        assert_eq!(send_target_gone(&rec, &json!({})), None);
        // A live process with a non-exited status passes.
        rec.pid = std::process::id();
        assert_eq!(send_target_gone(&rec, &guard), None);
    }

    #[test]
    fn send_target_mismatch_rejects_pid_and_cli_drift() {
        let rec: PidRecord = serde_json::from_value(json!({
            "pid": 2222,
            "cli": "bash",
            "cwd": "/repo/alpha",
            "agent_id": "a1b2c3d4e5f6",
            "started_at": 1_700_000_000_000u64,
            "status": "active",
        }))
        .unwrap();
        assert_eq!(send_target_mismatch(&rec, &json!({})), None);
        assert_eq!(
            send_target_mismatch(
                &rec,
                &json!({
                    "expectedPid": 2222,
                    "expectedCli": "BASH",
                    "expectedAgentId": "A1B2C3D4E5F6",
                    "expectedStartedAt": 1_700_000_000_000u64,
                })
            ),
            None
        );
        let pid_err = send_target_mismatch(&rec, &json!({"expectedPid": 1111})).unwrap();
        assert!(pid_err.contains("expected pid 1111"), "{pid_err}");
        assert!(pid_err.contains("resolved pid 2222"), "{pid_err}");
        let cli_err =
            send_target_mismatch(&rec, &json!({"expectedPid": 2222, "expectedCli": "codex"}))
                .unwrap();
        assert!(cli_err.contains("expected cli codex"), "{cli_err}");
        assert!(cli_err.contains("resolved cli bash"), "{cli_err}");
        let id_err = send_target_mismatch(
            &rec,
            &json!({"expectedPid": 2222, "expectedAgentId": "deadbeef1234"}),
        )
        .unwrap();
        assert!(
            id_err.contains("expected agent_id deadbeef1234"),
            "{id_err}"
        );
        let ts_err = send_target_mismatch(
            &rec,
            &json!({"expectedPid": 2222, "expectedStartedAt": 1_700_000_000_999u64}),
        )
        .unwrap();
        assert!(
            ts_err.contains("expected started_at 1700000000999"),
            "{ts_err}"
        );
        let missing_id_rec: PidRecord = serde_json::from_value(json!({
            "pid": 2222,
            "cli": "bash",
            "cwd": "/repo/alpha",
            "started_at": 1_700_000_000_000u64,
            "status": "active",
        }))
        .unwrap();
        let missing_id_err =
            send_target_mismatch(&missing_id_rec, &json!({"expectedAgentId": "a1b2c3d4e5f6"}))
                .unwrap();
        assert!(
            missing_id_err.contains("resolved agent_id none"),
            "{missing_id_err}"
        );
    }

    #[tokio::test]
    async fn api_version_advertises_send_target_guard() {
        let res = handle("GET", "/api/version", "").await;
        assert_eq!(res.status, 200);
        let Body::Full(bytes) = res.body else {
            panic!("/api/version: streamed body")
        };
        let payload: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(payload["sendTargetGuard"], json!(true));
    }

    #[tokio::test]
    async fn live_tail_catches_up_without_a_datagram() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("legacy.raw.log");
        std::fs::write(&p, b"snapshot").unwrap();

        // No live_output::publish call: this models an already-running wrapper
        // from before the datagram fast path was installed.
        let mut tail = spawn_tail(4_000_000_001, p.to_string_lossy().into_owned(), true);
        let snapshot = tokio::time::timeout(Duration::from_secs(1), tail.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&snapshot).contains("snapshot"));

        std::fs::write(&p, b"snapshot incremental").unwrap();
        let incremental = tokio::time::timeout(Duration::from_secs(1), tail.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(String::from_utf8_lossy(&incremental).contains("incremental"));
    }

    #[tokio::test]
    async fn live_tail_reads_the_log_on_a_doorbell_ring() {
        use std::io::Write as _;
        let pid = 4_000_000_003;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("bell.raw.log");
        std::fs::write(&p, b"snapshot").unwrap();
        let mut tail = spawn_tail(pid, p.to_string_lossy().into_owned(), true);
        let next = tokio::time::timeout(Duration::from_secs(1), tail.recv());
        next.await.unwrap().unwrap();

        // Every byte arrives once and in order, whichever of the ring and the
        // periodic read gets to it first, and with a ring repeated.
        // A ring past the end of the log (forged, or from a stale file) must not
        // move the tail past bytes that are still to come.
        let ring = |end_offset: u64| {
            let data = Vec::new();
            crate::live_output::inject(pid, crate::live_output::LiveChunk { end_offset, data });
        };
        let mut log = std::fs::OpenOptions::new().append(true).open(&p).unwrap();
        for part in ["one ", "二 ", "three"] {
            log.write_all(part.as_bytes()).unwrap();
            let end = log.metadata().unwrap().len();
            ring(end);
            ring(end);
            ring(u64::MAX);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut seen = String::new();
        while let Ok(Some(f)) = tokio::time::timeout(Duration::from_millis(300), tail.recv()).await
        {
            let f = String::from_utf8(f).unwrap();
            if let Some(json) = f.strip_prefix("data: ") {
                seen += &serde_json::from_str::<String>(json.trim()).unwrap();
            }
        }
        assert_eq!(seen, "one 二 three");
    }

    #[test]
    fn terminal_auto_replies_are_not_meaningful_input() {
        for reply in [
            "\x1b[12;40R",
            "\x1b[?12;40R",
            "\x1b[?62;1c",
            "\x1b[>0;276;0c",
            "\x1b[0n",
            "\x1b[12;40R\x1b[?62;1c",
            "\x1b]11;rgb:ffff/ffff/ffff\x07",
            "\x1b]10;rgb:0/0/0\x1b\\",
            "\x1b]12;rgb:ff/00/aa\x07",
            "\x1b]4;1;rgb:cc00/0000/0000\x07",
            "\x1b]11;rgb:ffff/ffff/ffff\x07\x1b[12;40R",
        ] {
            assert!(is_terminal_reply(reply), "{reply:?} is an auto-reply");
        }
        for typed in [
            "",
            "hello",
            "\x1b[A",
            "ls\r",
            "\x1b[12;40Rx",
            "x\x1b[0n",
            "\x1b[;R",
            "\x1b]11;rgb:ffff/ffff/ffff",
            "\x1b]11;?\x07",
            "\x1b]11;rgb:fffff/0/0\x07",
            "\x1b]0;title\x07",
            "\x1b]11;rgb:ffff/ffff/ffff\x07x",
        ] {
            assert!(!is_terminal_reply(typed), "{typed:?} is real input");
        }
    }

    #[test]
    fn with_meta_includes_stdin_activity_in_last_active_at() {
        let _env_guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let pid = std::process::id();
        let started_at = 1_700_000_000_000i64;
        let stdin_at = started_at + 3_600_000;
        std::fs::create_dir_all(dir.path().join("activity")).unwrap();
        std::fs::write(
            dir.path().join("activity").join(format!("{pid}.stdin")),
            stdin_at.to_string(),
        )
        .unwrap();

        let rec = PidRecord {
            mode: None,
            pid,
            cli: "claude".to_string(),
            prompt: None,
            cwd: dir.path().to_string_lossy().into_owned(),
            log_file: None,
            fifo_file: None,
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at,
            wrapper_pid: Some(pid),
            parent_pid: None,
            agent_id: None,
            title: None,
            permissions: None,
            codex_profile: None,
            quota_wait: None,
        };
        let meta = with_meta(&rec);
        assert_eq!(meta["last_stdin_at"], stdin_at);
        assert_eq!(meta["last_active_at"], stdin_at);
        // Server clock for skew-safe remote idle math.
        assert!(meta["observed_at"].as_i64().unwrap_or(0) > 1_700_000_000_000);

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn with_meta_last_stdin_at_reflects_automated_input_without_typing() {
        let _env_guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let pid = std::process::id();
        let input_at = now_ms();
        std::fs::create_dir_all(dir.path().join("activity")).unwrap();
        std::fs::write(
            dir.path().join("activity").join(format!("{pid}.input")),
            input_at.to_string(),
        )
        .unwrap();

        let rec = PidRecord {
            mode: None,
            pid,
            cli: "claude".to_string(),
            prompt: None,
            cwd: dir.path().to_string_lossy().into_owned(),
            log_file: None,
            fifo_file: None,
            status: "active".to_string(),
            unresponsive: false,
            exit_code: None,
            exit_reason: None,
            started_at: input_at - 3_600_000,
            wrapper_pid: Some(pid),
            parent_pid: None,
            agent_id: None,
            title: None,
            permissions: None,
            codex_profile: None,
            quota_wait: None,
        };
        let meta = with_meta(&rec);
        assert_eq!(meta["last_stdin_at"], input_at);
        assert_ne!(meta["is_user_typing"], json!(true));
        assert!(!is_user_typing(pid));

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }

    #[test]
    fn a_git_change_resends_only_its_rows_and_the_next_tick_repeats_nothing() {
        let git = |changed| crate::serve::meta::GitInfo {
            branch: Some("main".into()),
            changed: Some(changed),
            dirty: Some(changed > 0),
            ..Default::default()
        };
        let row = |pid, dir, status, changed| {
            json!({"pid": pid, "workdir": dir, "status": status, "observed_at": 1,
                   "last_active_at": 7, "title": "newest", "git": git(changed)})
        };
        let mut rows = vec![
            row(1, "/repo/alpha", "active", 0),
            row(2, "/repo/beta", "idle", 0),
            row(3, "/repo/alpha", "exited", 0),
            row(4, "/unknown", "idle", 0),
        ];
        let mut known = std::collections::HashMap::new();
        for r in &rows {
            known.insert(r["pid"].as_i64().unwrap(), ls_row_change_key(r));
        }
        let git_of = |dir: &str| match dir {
            "/repo/alpha" => Some(git(2)),
            "/repo/beta" => Some(git(0)),
            _ => None,
        };
        // Only the row of a live agent whose repo changed, and in it only `git`:
        // everything else is what this client was last sent.
        let want = row(1, "/repo/alpha", "active", 2);
        assert_eq!(
            refresh_git_in_rows(&mut rows, &mut known, git_of),
            std::slice::from_ref(&want)
        );
        assert_eq!(rows[0], want);
        // The next full tick reads the same status, so it has nothing to send.
        assert_eq!(known[&1], ls_row_change_key(&want));
        assert!(refresh_git_in_rows(&mut rows, &mut known, git_of).is_empty());
    }

    #[test]
    fn ls_subscribe_change_key_ignores_observed_at() {
        let a = json!({"pid": 1, "status": "idle", "observed_at": 1000});
        let b = json!({"pid": 1, "status": "idle", "observed_at": 2000});
        assert_eq!(ls_row_change_key(&a), ls_row_change_key(&b));
        let c = json!({"pid": 1, "status": "active", "observed_at": 2000});
        assert_ne!(ls_row_change_key(&a), ls_row_change_key(&c));
        // The row itself is untouched, so the emitted payload still has it.
        assert_eq!(b["observed_at"], 2000);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn scoped_send_skips_room_alias_expansion_and_rechecks_unguarded_settle() {
        use std::os::unix::fs::OpenOptionsExt;

        let _env_guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        // Populate remotes.yaml with a secret room alias that scoped callers must never expand.
        std::fs::write(
            dir.path().join("remotes.yaml"),
            "remotes:\n  secret-fleet-alias:\n    url: webrtc://r999999:e1.aa@s.example.com\n",
        )
        .unwrap();

        let fifo_path = dir.path().join("agent.fifo");
        let cpath = std::ffi::CString::new(fifo_path.to_str().unwrap()).unwrap();
        // SAFETY: valid NUL-terminated path and mode bits.
        assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
        let mut reader = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&fifo_path)
            .unwrap();

        let pids_path = dir.path().join("pids.jsonl");
        let rec = json!({
            "pid": 905555u32,
            "cli": "claude",
            "cwd": "/workspace/acme/app/tree/wt1",
            "fifo_file": fifo_path.to_string_lossy(),
            "status": "active",
            "started_at": 1_700_000_000_000i64,
            "agent_id": "aaaa5555bbbb"
        });
        std::fs::write(&pids_path, format!("{rec}\n")).unwrap();

        // 1. Scoped send must NOT expand `<alias-for-room-r999999>`.
        let raw_msg =
            r#"<ay-remote-msg from="alice">reply via <alias-for-room-r999999></ay-remote-msg>"#;
        let body = json!({
            "keyword": "905555",
            "msg": raw_msg,
            "code": "none"
        })
        .to_string();
        let res = handle_send_scoped(&body, |r| r.pid == 905555).await;
        assert_eq!(res.status, 200);
        let mut buf = [0u8; 512];
        let n = reader.read(&mut buf).unwrap();
        let delivered = String::from_utf8_lossy(&buf[..n]).into_owned();
        assert!(
            delivered.contains("<alias-for-room-r999999>"),
            "{delivered}"
        );
        assert!(!delivered.contains("secret-fleet-alias"), "{delivered}");

        // 2. Unguarded scoped send with `code: "enter"` rechecks scope after the 200ms
        // settle and aborts with 409 (skipping `\r`) if the record leaves scope mid-flight.
        let pids_mut = pids_path.clone();
        let remover = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let moved = json!({
                "pid": 905555u32,
                "cli": "claude",
                "cwd": "/outside/secret",
                "fifo_file": fifo_path.to_string_lossy(),
                "status": "active",
                "started_at": 1_700_000_000_000i64,
                "agent_id": "aaaa5555bbbb"
            });
            std::fs::write(&pids_mut, format!("{moved}\n")).unwrap();
        });
        let settle_body = json!({
            "keyword": "905555",
            "msg": "draft-only",
            "code": "enter"
        })
        .to_string();
        let res2 = handle_send_scoped(&settle_body, |r| r.cwd.starts_with("/workspace/acme")).await;
        remover.await.unwrap();
        assert_eq!(res2.status, 409);
        let n2 = reader.read(&mut buf).unwrap();
        let delivered2 = String::from_utf8_lossy(&buf[..n2]).into_owned();
        assert_eq!(
            delivered2, "draft-only",
            "trailing CR must not be written after scope loss"
        );

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }
}
