//! Passive per-workspace usage collection, transcript parsing, incremental
//! byte-offset tailing, and cached Codex rollout cwd indexing.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{ALL_PROVIDERS, PROVIDERS};

const MAX_TRANSCRIPT_BYTES: u64 = 128 * 1024 * 1024;
const MAX_BACKWARD_LINES: usize = 50_000;
const CHUNK_SIZE: usize = 64 * 1024;
const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenCounts {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub cache_creation: u64,
    pub reasoning: u64,
    pub total: u64,
}

impl TokenCounts {
    fn add_assign(&mut self, other: &TokenCounts) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cached = self.cached.saturating_add(other.cached);
        self.cache_creation = self.cache_creation.saturating_add(other.cache_creation);
        self.reasoning = self.reasoning.saturating_add(other.reasoning);
        self.total = self.total.saturating_add(other.total);
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub name: String,
    pub used_percent: f64,
    pub resets_at: Option<i64>,
    pub observed_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub version: u8,
    pub provider: String,
    pub scope: String,
    pub session_id: String,
    pub observed_at: i64,
    pub collected_at: i64,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub tokens: Option<TokenCounts>,
    pub cost_usd: Option<f64>,
    pub quotas: Vec<QuotaWindow>,
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedUsage {
    pub session_id: String,
    pub observed_at: i64,
    pub tokens: Option<TokenCounts>,
    pub cost_usd: Option<f64>,
    pub quotas: Vec<QuotaWindow>,
}

/// Cached `cwd` extracted from the first line (`session_meta`) of a Codex rollout file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCwdEntry {
    pub size: u64,
    pub mtime_ms: i64,
    pub cwd: Option<String>,
}

/// Incremental byte-offset tail state for a single `.jsonl` transcript file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailState {
    pub size: u64,
    pub mtime_ms: i64,
    pub offset: u64,
    pub session_id: String,
    pub observed_at: i64,
    pub tokens: Option<TokenCounts>,
    pub cost_usd: Option<f64>,
    pub quotas: BTreeMap<String, QuotaWindow>,
    pub partial: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub messages: BTreeMap<String, TokenCounts>,
}

impl Default for TailState {
    fn default() -> Self {
        Self {
            size: 0,
            mtime_ms: 0,
            offset: 0,
            session_id: "unknown".to_string(),
            observed_at: 0,
            tokens: None,
            cost_usd: None,
            quotas: BTreeMap::new(),
            partial: false,
            messages: BTreeMap::new(),
        }
    }
}

/// Persisted & in-memory collector index stored in `<cwd>/.agent-yes/usage/collector-index.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectorCache {
    #[serde(default)]
    pub version: u8,
    #[serde(default)]
    pub codex_cwd: HashMap<String, CodexCwdEntry>,
    #[serde(default)]
    pub tails: HashMap<String, TailState>,
}

impl CollectorCache {
    pub fn load(path: &Path) -> Self {
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|c| c.version == 1)
            .unwrap_or_else(|| Self {
                version: 1,
                ..Default::default()
            })
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        let mut copy = self.clone();
        copy.version = 1;
        atomic_write_json(path, &copy, true)
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub fn usage_dir(cwd: &Path) -> PathBuf {
    resolve_path(cwd).join(".agent-yes").join("usage")
}

pub fn resolve_path(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|d| d.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    normalize_lexical(&abs)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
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

pub fn default_home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

pub fn provider_root(provider: &str, home: &Path) -> PathBuf {
    match provider {
        "codex" => std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex")),
        "claude" => std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude")),
        _ => {
            let base = std::env::var_os("GEMINI_CLI_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.to_path_buf());
            base.join(".gemini")
        }
    }
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn provider_scope(provider: &str, root: &Path) -> String {
    // Never read credentials. An auth-file replacement invalidates cached quota
    // decisions, avoiding reuse after an account change in the same profile dir.
    let auth = match provider {
        "codex" => "auth.json",
        "claude" => ".credentials.json",
        _ => "oauth_creds.json",
    };
    let mtime = fs::metadata(root.join(auth))
        .map(|m| metadata_mtime_ms(&m))
        .unwrap_or(0);
    let resolved = resolve_path(root);
    let digest = sha256_hex(&format!("{}:{}", resolved.to_string_lossy(), mtime));
    digest[..24].to_string()
}

/// Mirror of `encodeProjectSlug` in `ts/histStore.ts`:
/// replace every non-ASCII-alphanumeric character with `-`.
pub fn encode_project_slug(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn numeric(value: Option<&Value>) -> Option<f64> {
    let v = value?.as_f64()?;
    if v.is_finite() && v >= 0.0 {
        Some(v)
    } else {
        None
    }
}

fn n_u64(value: Option<&Value>) -> u64 {
    numeric(value).map(|v| v as u64).unwrap_or(0)
}

fn parse_stamp(value: Option<&Value>, fallback: i64) -> i64 {
    if let Some(s) = value.and_then(Value::as_str) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return dt.timestamp_millis();
        }
    }
    fallback
}

fn add_window(
    windows: &mut BTreeMap<String, QuotaWindow>,
    name: String,
    percent: Option<&Value>,
    reset: Option<&Value>,
    at: i64,
) {
    let Some(used_percent) = numeric(percent) else {
        return;
    };
    if used_percent > 100.0 {
        return;
    }
    let resets_at = match reset {
        Some(Value::String(s)) => DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.timestamp_millis()),
        other => numeric(other).map(|v| (v * 1000.0) as i64),
    };
    windows.insert(
        name.clone(),
        QuotaWindow {
            name,
            used_percent,
            resets_at,
            observed_at: at,
        },
    );
}

fn apply_record(provider: &str, state: &mut TailState, record: &Value, observed_fallback: i64) {
    let Some(obj) = record.as_object() else {
        return;
    };
    let at = parse_stamp(
        obj.get("timestamp").or_else(|| obj.get("lastUpdated")),
        observed_fallback,
    );
    if let Some(id) = obj.get("sessionId").and_then(Value::as_str) {
        state.session_id = id.to_string();
    }
    if let Some(id) = obj.get("session_id").and_then(Value::as_str) {
        state.session_id = id.to_string();
    }

    if provider == "codex" {
        if obj.get("type").and_then(Value::as_str) == Some("session_meta") {
            if let Some(id) = obj
                .get("payload")
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
            {
                state.session_id = id.to_string();
            }
        }
        if obj.get("type").and_then(Value::as_str) != Some("event_msg") {
            return;
        }
        let Some(event) = obj.get("payload").and_then(Value::as_object) else {
            return;
        };
        if event.get("type").and_then(Value::as_str) != Some("token_count") {
            return;
        }
        if let Some(total) = event
            .get("info")
            .and_then(|i| i.get("total_token_usage"))
            .and_then(Value::as_object)
        {
            state.tokens = Some(TokenCounts {
                input: n_u64(total.get("input_tokens")),
                output: n_u64(total.get("output_tokens")),
                cached: n_u64(total.get("cached_input_tokens")),
                cache_creation: 0,
                reasoning: n_u64(total.get("reasoning_output_tokens")),
                total: n_u64(total.get("total_tokens")),
            });
        }
        if let Some(rate_limits) = event.get("rate_limits").and_then(Value::as_object) {
            let limit_id = rate_limits
                .get("limit_id")
                .and_then(Value::as_str)
                .unwrap_or("codex");
            for key in ["primary", "secondary"] {
                if let Some(window) = rate_limits.get(key).and_then(Value::as_object) {
                    add_window(
                        &mut state.quotas,
                        format!("{limit_id}/{key}"),
                        window.get("used_percent"),
                        window.get("resets_at"),
                        at,
                    );
                }
            }
        }
        state.observed_at = state.observed_at.max(at);
    } else if provider == "claude" {
        if obj.get("type").and_then(Value::as_str) == Some("assistant") {
            if let Some(msg) = obj.get("message").and_then(Value::as_object) {
                if let (Some(usage), Some(msg_id)) = (
                    msg.get("usage").and_then(Value::as_object),
                    msg.get("id").and_then(Value::as_str),
                ) {
                    let input = n_u64(usage.get("input_tokens"));
                    let output = n_u64(usage.get("output_tokens"));
                    let cached = n_u64(usage.get("cache_read_input_tokens"));
                    let cache_creation = n_u64(usage.get("cache_creation_input_tokens"));
                    let t = TokenCounts {
                        input,
                        output,
                        cached,
                        cache_creation,
                        reasoning: 0,
                        total: input
                            .saturating_add(output)
                            .saturating_add(cached)
                            .saturating_add(cache_creation),
                    };
                    state.messages.insert(msg_id.to_string(), t);
                    state.observed_at = state.observed_at.max(at);
                }
            }
        }
        if let Some(ctx) = obj.get("context_window").and_then(Value::as_object) {
            let input = n_u64(ctx.get("total_input_tokens"));
            let output = n_u64(ctx.get("total_output_tokens"));
            state.tokens = Some(TokenCounts {
                input,
                output,
                cached: 0,
                cache_creation: 0,
                reasoning: 0,
                total: input.saturating_add(output),
            });
            state.observed_at = state.observed_at.max(at);
        }
        let cost = numeric(
            obj.get("cost")
                .and_then(|c| c.get("total_cost_usd"))
                .or_else(|| obj.get("total_cost_usd")),
        );
        if let Some(c) = cost {
            state.cost_usd = Some(c);
            state.observed_at = state.observed_at.max(at);
        }
        if let Some(rate_limits) = obj.get("rate_limits").and_then(Value::as_object) {
            for key in ["five_hour", "seven_day", "spend_limit"] {
                if let Some(window) = rate_limits.get(key).and_then(Value::as_object) {
                    add_window(
                        &mut state.quotas,
                        key.to_string(),
                        window.get("used_percentage"),
                        window.get("resets_at"),
                        at,
                    );
                    state.observed_at = state.observed_at.max(at);
                }
            }
        }
    } else {
        // gemini
        if obj.get("type").and_then(Value::as_str) == Some("gemini") {
            if let (Some(tokens), Some(id)) = (
                obj.get("tokens").and_then(Value::as_object),
                obj.get("id").and_then(Value::as_str),
            ) {
                state.messages.insert(
                    id.to_string(),
                    TokenCounts {
                        input: n_u64(tokens.get("input")),
                        output: n_u64(tokens.get("output")),
                        cached: n_u64(tokens.get("cached")),
                        cache_creation: 0,
                        reasoning: n_u64(tokens.get("thoughts")),
                        total: n_u64(tokens.get("total")),
                    },
                );
                state.observed_at = state.observed_at.max(at);
            }
        }
        if let Some(buckets) = obj.get("buckets").and_then(Value::as_array) {
            for bucket in buckets {
                let Some(b) = bucket.as_object() else {
                    continue;
                };
                if let (Some(fraction), Some(model_id)) = (
                    numeric(b.get("remainingFraction")),
                    b.get("modelId").and_then(Value::as_str),
                ) {
                    if fraction <= 1.0 {
                        let pct = Value::from((1.0 - fraction) * 100.0);
                        add_window(
                            &mut state.quotas,
                            model_id.to_string(),
                            Some(&pct),
                            b.get("resetTime"),
                            at,
                        );
                        state.observed_at = state.observed_at.max(at);
                    }
                }
            }
        }
    }
}

fn finalize_state(state: &TailState) -> ParsedUsage {
    let tokens = if !state.messages.is_empty() {
        let mut sum = TokenCounts::default();
        for t in state.messages.values() {
            sum.add_assign(t);
        }
        Some(sum)
    } else {
        state.tokens.clone()
    };
    ParsedUsage {
        session_id: state.session_id.clone(),
        observed_at: state.observed_at,
        tokens,
        cost_usd: state.cost_usd,
        quotas: state.quotas.values().cloned().collect(),
    }
}

pub fn parse_usage(provider: &str, records: &[Value], observed_fallback: i64) -> ParsedUsage {
    let mut state = TailState::default();
    for record in records {
        apply_record(provider, &mut state, record, observed_fallback);
    }
    finalize_state(&state)
}

/// Cross-process file lock. Uses non-blocking `libc::flock` on Unix and
/// exclusive lockfile creation on Windows. Released automatically on drop.
pub struct FileLock {
    #[cfg(unix)]
    _file: File,
    #[cfg(not(unix))]
    path: PathBuf,
}

impl FileLock {
    /// Acquire a non-blocking exclusive lock. Returns `Ok(None)` immediately if
    /// another process holds the lock.
    pub fn try_acquire(lock_path: &Path) -> Result<Option<Self>> {
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(lock_path)?;
            // SAFETY: flock on a valid open file descriptor.
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if rc == 0 {
                Ok(Some(Self { _file: file }))
            } else {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EWOULDBLOCK)
                    || err.raw_os_error() == Some(libc::EAGAIN)
                {
                    Ok(None)
                } else {
                    Err(err.into())
                }
            }
        }
        #[cfg(not(unix))]
        {
            match OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(lock_path)
            {
                Ok(_) => Ok(Some(Self {
                    path: lock_path.to_path_buf(),
                })),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Evict stale lockfiles older than 60s on Windows.
                    if let Ok(meta) = fs::metadata(lock_path) {
                        if let Ok(modified) = meta.modified() {
                            if SystemTime::now()
                                .duration_since(modified)
                                .unwrap_or_default()
                                > Duration::from_secs(60)
                            {
                                let _ = fs::remove_file(lock_path);
                                if OpenOptions::new()
                                    .create_new(true)
                                    .write(true)
                                    .open(lock_path)
                                    .is_ok()
                                {
                                    return Ok(Some(Self {
                                        path: lock_path.to_path_buf(),
                                    }));
                                }
                            }
                        }
                    }
                    Ok(None)
                }
                Err(e) => Err(e.into()),
            }
        }
    }

    /// Acquire an exclusive lock with bounded retries.
    pub fn acquire_with_retry(
        lock_path: &Path,
        retries: usize,
        delay: Duration,
    ) -> Result<Option<Self>> {
        for attempt in 0..=retries {
            if let Some(guard) = Self::try_acquire(lock_path)? {
                return Ok(Some(guard));
            }
            if attempt < retries {
                std::thread::sleep(delay);
            }
        }
        Ok(None)
    }
}

#[cfg(not(unix))]
impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn atomic_write_json<T: Serialize>(file: &Path, value: &T, private: bool) -> Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut payload = serde_json::to_string_pretty(value)?;
    payload.push('\n');
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = private;
    use std::io::Write;
    let mut f = opts.open(&tmp)?;
    f.write_all(payload.as_bytes())?;
    drop(f);
    fs::rename(&tmp, file)?;
    Ok(())
}

fn read_json_object(file: &Path) -> Option<Value> {
    let bytes = fs::read(file).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    val.is_object().then_some(val)
}

fn walk_json_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 5 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let full = entry.path();
        if ft.is_dir() {
            walk_json_files(&full, depth + 1, out);
        } else if ft.is_file() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.ends_with(".json") || name.ends_with(".jsonl") {
                out.push(full);
            }
        }
    }
}

/// Read the leading `session_meta` line of a Codex rollout file (up to 64 KiB).
fn read_codex_cwd_uncached(file: &Path) -> Option<String> {
    let mut f = File::open(file).ok()?;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let n = f.read(&mut buf).ok()?;
    let slice = &buf[..n];
    let end = slice.iter().position(|&b| b == b'\n').unwrap_or(n);
    let rec: Value = serde_json::from_slice(&slice[..end]).ok()?;
    rec.get("payload")?
        .get("cwd")?
        .as_str()
        .map(str::to_string)
}

fn read_codex_cwd_cached(
    file: &Path,
    cache: &mut CollectorCache,
    dirty: &mut bool,
) -> Option<String> {
    let meta = fs::metadata(file).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime_ms = metadata_mtime_ms(&meta);
    let key = file.to_string_lossy().to_string();
    if let Some(entry) = cache.codex_cwd.get(&key) {
        if entry.size == size && entry.mtime_ms == mtime_ms {
            return entry.cwd.clone();
        }
    }
    let cwd = read_codex_cwd_uncached(file);
    cache.codex_cwd.insert(
        key,
        CodexCwdEntry {
            size,
            mtime_ms,
            cwd: cwd.clone(),
        },
    );
    *dirty = true;
    cwd
}

fn discover_sources(
    cwd: &Path,
    provider: &str,
    root: &Path,
    cache: &mut CollectorCache,
    dirty: &mut bool,
) -> Vec<PathBuf> {
    let cwd_resolved = resolve_path(cwd);
    let cwd_str = cwd_resolved.to_string_lossy().to_string();
    let mut out = Vec::new();
    match provider {
        "claude" => {
            let dir = root.join("projects").join(encode_project_slug(&cwd_str));
            walk_json_files(&dir, 0, &mut out);
        }
        "codex" => {
            let mut candidates = Vec::new();
            walk_json_files(&root.join("sessions"), 0, &mut candidates);
            for file in candidates {
                let is_rollout = file
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("rollout-"));
                if !is_rollout {
                    continue;
                }
                if let Some(recorded) = read_codex_cwd_cached(&file, cache, dirty) {
                    if resolve_path(Path::new(&recorded)) == cwd_resolved {
                        out.push(file);
                    }
                }
            }
        }
        _ => {
            // gemini
            let mut dirs_set = HashSet::new();
            dirs_set.insert(sha256_hex(&cwd_str));
            if let Some(registry) = read_json_object(&root.join("projects.json")) {
                if let Some(id) = registry
                    .get("projects")
                    .and_then(|p| p.get(&cwd_str))
                    .and_then(Value::as_str)
                {
                    if !id.is_empty()
                        && id
                            .chars()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
                    {
                        dirs_set.insert(id.to_string());
                    }
                }
            }
            for d in dirs_set {
                walk_json_files(&root.join("tmp").join(d).join("chats"), 0, &mut out);
            }
        }
    }
    out
}

/// Read complete lines backward from EOF (dropping any trailing partial line
/// after the final `\n`). Returns `(lines_oldest_first, truncated, end_offset)`
/// where `end_offset` is the byte position immediately after the final `\n`.
fn read_jsonl_backward(file: &Path, max_lines: usize) -> Result<(Vec<String>, bool, u64)> {
    let mut f = File::open(file)?;
    let size = f.metadata()?.len();
    if size == 0 {
        return Ok((Vec::new(), false, 0));
    }

    let mut pos = size;
    let mut pending: Vec<u8> = Vec::new();
    let mut first = true;
    let mut end_offset: u64 = 0;
    let mut lines: Vec<String> = Vec::new();
    let mut truncated = false;

    while pos > 0 {
        let len = (CHUNK_SIZE as u64).min(pos) as usize;
        pos -= len as u64;
        let mut chunk = vec![0u8; len];
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut chunk)?;

        let combined = if pending.is_empty() {
            chunk
        } else {
            let mut c = Vec::with_capacity(chunk.len() + pending.len());
            c.extend_from_slice(&chunk);
            c.extend_from_slice(&pending);
            c
        };

        let mut end = combined.len();
        if first {
            first = false;
            if let Some(last_nl) = combined.iter().rposition(|&b| b == b'\n') {
                end = last_nl;
                end_offset = pos + (last_nl as u64) + 1;
            } else {
                // File has no newline at all (single partial line) — drop it.
                return Ok((Vec::new(), false, 0));
            }
        }

        while end > 0 {
            match combined[..end].iter().rposition(|&b| b == b'\n') {
                Some(nl) => {
                    let slice = &combined[nl + 1..end];
                    if let Ok(text) = std::str::from_utf8(slice) {
                        if !text.trim().is_empty() {
                            lines.push(text.to_string());
                            if lines.len() >= max_lines {
                                truncated = true;
                                break;
                            }
                        }
                    }
                    end = nl;
                }
                None => break,
            }
        }
        if truncated {
            break;
        }
        pending = combined[..end].to_vec();
        if pending.len() > MAX_RECORD_BYTES {
            pending.clear();
        }
    }

    if !truncated && !pending.is_empty() {
        if let Ok(text) = std::str::from_utf8(&pending) {
            if !text.trim().is_empty() {
                lines.push(text.to_string());
            }
        }
    }

    lines.reverse();
    Ok((lines, truncated, end_offset))
}

/// Read newly appended complete lines starting from `start_offset`.
/// Returns `(lines, new_offset)`.
fn read_jsonl_incremental(file: &Path, start_offset: u64, size: u64) -> Result<(Vec<String>, u64)> {
    if size <= start_offset {
        return Ok((Vec::new(), start_offset));
    }
    let to_read = (size - start_offset) as usize;
    let mut f = File::open(file)?;
    f.seek(SeekFrom::Start(start_offset))?;
    let mut buf = vec![0u8; to_read];
    let n = f.read(&mut buf)?;
    let slice = &buf[..n];
    let Some(last_nl) = slice.iter().rposition(|&b| b == b'\n') else {
        return Ok((Vec::new(), start_offset));
    };
    let complete = &slice[..last_nl];
    let mut lines = Vec::new();
    for part in complete.split(|&b| b == b'\n') {
        if let Ok(text) = std::str::from_utf8(part) {
            if !text.trim().is_empty() {
                lines.push(text.to_string());
            }
        }
    }
    Ok((lines, start_offset + (last_nl as u64) + 1))
}

/// Passive per-workspace collection; never writes commands into an agent.
/// Acquires `<cwd>/.agent-yes/usage/collector.lock` (non-blocking) BEFORE
/// walking any provider directories. If another collector holds the lock,
/// skips the scan immediately and returns the cached snapshots.
pub fn collect_usage(cwd: &Path) -> Result<Vec<UsageSnapshot>> {
    collect_usage_in(cwd, &default_home(), None)
}

pub fn collect_usage_in(
    cwd: &Path,
    home: &Path,
    in_memory_cache: Option<&mut CollectorCache>,
) -> Result<Vec<UsageSnapshot>> {
    let cwd = resolve_path(cwd);
    if !cwd.is_dir() {
        return Ok(Vec::new());
    }
    let dir = usage_dir(&cwd);
    let lock_path = dir.join("collector.lock");

    // Acquire non-blocking cross-process lock BEFORE walking provider dirs.
    let Some(_guard) = FileLock::try_acquire(&lock_path)? else {
        return Ok(read_usage(&cwd));
    };

    let index_path = dir.join("collector-index.json");
    let mut local_cache;
    let cache = match in_memory_cache {
        Some(c) => c,
        None => {
            local_cache = CollectorCache::load(&index_path);
            &mut local_cache
        }
    };
    let mut cache_dirty = false;

    for provider in PROVIDERS {
        let root = provider_root(provider, home);
        let list = discover_sources(&cwd, provider, &root, cache, &mut cache_dirty);
        if list.is_empty() {
            continue;
        }
        let scope = provider_scope(provider, &root);
        for source in list {
            let Ok(meta) = fs::metadata(&source) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_TRANSCRIPT_BYTES {
                continue;
            }
            let size = meta.len();
            let mtime_ms = metadata_mtime_ms(&meta);
            let source_str = source.to_string_lossy().to_string();
            let fingerprint = format!("{size}:{mtime_ms}");
            let snap_file = dir
                .join(provider)
                .join(format!("{}.json", sha256_hex(&format!("{scope}:{source_str}"))));

            // Fast path: unchanged file and snapshot already exists.
            if let Some(existing) = read_json_object(&snap_file) {
                if existing.get("fingerprint").and_then(Value::as_str) == Some(fingerprint.as_str())
                {
                    continue;
                }
            }

            let is_json = source_str.ends_with(".json");
            let (parsed, partial) = if is_json {
                let Some(value) = read_json_object(&source) else {
                    continue;
                };
                let mut records = vec![value.clone()];
                if let Some(msgs) = value.get("messages").and_then(Value::as_array) {
                    records.extend(msgs.iter().cloned());
                }
                (parse_usage(provider, &records, mtime_ms), false)
            } else {
                let tail_key = format!("{provider}:{source_str}");
                let can_tail = cache
                    .tails
                    .get(&tail_key)
                    .is_some_and(|st| st.offset > 0 && size >= st.offset);

                let state = if can_tail {
                    let mut st = cache.tails.get(&tail_key).unwrap().clone();
                    if let Ok((new_lines, new_offset)) =
                        read_jsonl_incremental(&source, st.offset, size)
                    {
                        for line in new_lines {
                            if let Ok(rec) = serde_json::from_str::<Value>(&line) {
                                apply_record(provider, &mut st, &rec, mtime_ms);
                            }
                        }
                        st.offset = new_offset;
                        st.size = size;
                        st.mtime_ms = mtime_ms;
                    }
                    st
                } else {
                    let Ok((lines, truncated, end_offset)) =
                        read_jsonl_backward(&source, MAX_BACKWARD_LINES)
                    else {
                        continue;
                    };
                    let mut st = TailState {
                        size,
                        mtime_ms,
                        offset: end_offset,
                        partial: truncated,
                        ..Default::default()
                    };
                    for line in lines {
                        if let Ok(rec) = serde_json::from_str::<Value>(&line) {
                            apply_record(provider, &mut st, &rec, mtime_ms);
                        }
                    }
                    st
                };

                let parsed = finalize_state(&state);
                let partial = state.partial;
                cache.tails.insert(tail_key, state);
                cache_dirty = true;
                (parsed, partial)
            };

            if parsed.observed_at == 0 {
                continue;
            }
            let session_id = if parsed.session_id == "unknown" {
                source
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| "unknown".to_string())
            } else {
                parsed.session_id
            };

            let snapshot = UsageSnapshot {
                version: 1,
                provider: (*provider).to_string(),
                scope: scope.clone(),
                session_id,
                observed_at: parsed.observed_at,
                collected_at: now_ms(),
                source: source_str,
                fingerprint: Some(fingerprint),
                tokens: parsed.tokens,
                cost_usd: parsed.cost_usd,
                quotas: parsed.quotas,
                partial,
            };
            let _ = atomic_write_json(&snap_file, &snapshot, true);
        }
    }

    if cache_dirty {
        let _ = cache.save(&index_path);
    }

    Ok(read_usage(&cwd))
}

fn is_sha256_json(name: &str) -> bool {
    name.len() == 69
        && name.ends_with(".json")
        && name[..64]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn read_usage(cwd: &Path) -> Vec<UsageSnapshot> {
    let mut found = Vec::new();
    let base = usage_dir(cwd);
    for provider in ALL_PROVIDERS {
        let dir = base.join(provider);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !is_sha256_json(&name) {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(snap) = serde_json::from_slice::<UsageSnapshot>(&bytes) else {
                continue;
            };
            if snap.version == 1
                && snap.provider == *provider
                && snap.quotas.iter().all(|q| {
                    q.used_percent.is_finite()
                        && q.used_percent >= 0.0
                        && q.used_percent <= 100.0
                        && q.observed_at >= 0
                })
            {
                found.push(snap);
            }
        }
    }
    found.sort_by(|a, b| b.observed_at.cmp(&a.observed_at));
    found
}

pub fn ingest_usage(cwd: &Path, provider: &str, input: Value) -> Result<UsageSnapshot> {
    if !PROVIDERS.contains(&provider) {
        return Err(anyhow!("Provider must be claude, codex, or gemini"));
    }
    let home = default_home();
    let root = provider_root(provider, &home);
    let scope = provider_scope(provider, &root);
    let now = now_ms();
    let parsed = parse_usage(provider, &[input], now);
    if parsed.observed_at == 0 {
        return Err(anyhow!("No recognized {provider} usage fields"));
    }
    let snapshot = UsageSnapshot {
        version: 1,
        provider: provider.to_string(),
        scope: scope.clone(),
        session_id: parsed.session_id.clone(),
        observed_at: parsed.observed_at,
        collected_at: now_ms(),
        source: "provider-json".to_string(),
        fingerprint: None,
        tokens: parsed.tokens,
        cost_usd: parsed.cost_usd,
        quotas: parsed.quotas,
        partial: false,
    };
    let dir = usage_dir(cwd).join(provider);
    fs::create_dir_all(&dir)?;
    let hash_name = sha256_hex(&format!("{scope}:provider-json:{}", snapshot.session_id));
    let file = dir.join(format!("{hash_name}.json"));
    let lock_path = dir.join(format!("{hash_name}.lock"));
    let _guard = FileLock::acquire_with_retry(&lock_path, 3, Duration::from_millis(25))?;
    atomic_write_json(&file, &snapshot, true)?;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn codex_cumulative_totals_not_summed_and_quota_only_refreshes() {
        let parsed = parse_usage(
            "codex",
            &[
                json!({"type": "session_meta", "payload": {"id": "session-a"}}),
                json!({
                    "type": "event_msg",
                    "timestamp": "2026-01-01T00:00:00Z",
                    "payload": {
                        "type": "token_count",
                        "info": {"total_token_usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}},
                        "rate_limits": {"primary": {"used_percent": 20, "resets_at": 1767240000}}
                    }
                }),
                json!({
                    "type": "event_msg",
                    "timestamp": "2026-01-01T00:01:00Z",
                    "payload": {
                        "type": "token_count",
                        "info": null,
                        "rate_limits": {"primary": {"used_percent": 90, "resets_at": 1767240000}}
                    }
                }),
            ],
            0,
        );
        assert_eq!(parsed.session_id, "session-a");
        assert_eq!(parsed.tokens.as_ref().unwrap().total, 120);
        assert_eq!(parsed.quotas.len(), 1);
        assert_eq!(parsed.quotas[0].used_percent, 90.0);
        assert_eq!(
            parsed.quotas[0].observed_at,
            DateTime::parse_from_rfc3339("2026-01-01T00:01:00Z")
                .unwrap()
                .timestamp_millis()
        );
    }

    #[test]
    fn claude_streaming_duplicates_replace_same_message() {
        let parsed = parse_usage(
            "claude",
            &[
                json!({
                    "type": "assistant",
                    "message": {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 1, "cache_read_input_tokens": 100}}
                }),
                json!({
                    "type": "assistant",
                    "message": {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100}}
                }),
                json!({
                    "type": "assistant",
                    "message": {"id": "m2", "usage": {"input_tokens": 20, "output_tokens": 5, "cache_creation_input_tokens": 30}}
                }),
            ],
            1000,
        );
        assert_eq!(
            parsed.tokens.unwrap(),
            TokenCounts {
                input: 30,
                output: 10,
                cached: 100,
                cache_creation: 30,
                reasoning: 0,
                total: 170,
            }
        );
        assert!(parsed.quotas.is_empty());
    }

    #[test]
    fn claude_statusline_quota_and_cost() {
        let parsed = parse_usage(
            "claude",
            &[json!({
                "session_id": "a",
                "context_window": {"used_percentage": 99, "total_input_tokens": 10, "total_output_tokens": 2},
                "rate_limits": {"five_hour": {"used_percentage": 40, "resets_at": 12345}},
                "cost": {"total_cost_usd": 0.12}
            })],
            1000,
        );
        assert_eq!(parsed.cost_usd, Some(0.12));
        assert_eq!(parsed.quotas.len(), 1);
        assert_eq!(parsed.quotas[0].name, "five_hour");
        assert_eq!(parsed.quotas[0].used_percent, 40.0);
        assert_eq!(parsed.quotas[0].resets_at, Some(12345000));
    }

    #[test]
    fn gemini_tokens_and_quota_buckets() {
        let parsed = parse_usage(
            "gemini",
            &[
                json!({"type": "gemini", "id": "a", "tokens": {"input": 10, "output": 4, "cached": 3, "thoughts": 2, "total": 16}}),
                json!({"buckets": [{"modelId": "model-a", "remainingFraction": 0.2, "resetTime": "2026-01-02T00:00:00Z"}]}),
            ],
            1000,
        );
        assert_eq!(parsed.tokens.unwrap().total, 16);
        assert!((parsed.quotas[0].used_percent - 80.0).abs() < 1e-6);
    }

    #[test]
    fn incremental_byte_offset_tailing_and_rotation() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("home");
        let cwd = dir.path().join("workspace");
        fs::create_dir_all(&cwd).unwrap();

        let claude_dir = home
            .join(".claude")
            .join("projects")
            .join(encode_project_slug(&cwd.to_string_lossy()));
        fs::create_dir_all(&claude_dir).unwrap();
        let transcript = claude_dir.join("sess.jsonl");

        // Initial write with a trailing partial line.
        let line1 = serde_json::to_string(&json!({
            "sessionId": "s1",
            "timestamp": "2026-01-01T00:00:00Z",
            "type": "assistant",
            "message": {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 5}}
        }))
        .unwrap();
        fs::write(&transcript, format!("{line1}\n{{\"partial\":")).unwrap();

        let mut cache = CollectorCache::default();
        // Temporarily avoid env overrides interfering with test home:
        // pass home directly; ensure CLAUDE_CONFIG_DIR is not set for this test.
        if std::env::var_os("CLAUDE_CONFIG_DIR").is_none()
            && std::env::var_os("CODEX_HOME").is_none()
            && std::env::var_os("GEMINI_CLI_HOME").is_none()
        {
            let snaps = collect_usage_in(&cwd, &home, Some(&mut cache)).unwrap();
            assert_eq!(snaps.len(), 1);
            assert_eq!(snaps[0].tokens.as_ref().unwrap().total, 15);
            let tail_key = format!("claude:{}", transcript.to_string_lossy());
            let offset1 = cache.tails.get(&tail_key).unwrap().offset;
            assert_eq!(offset1 as usize, line1.len() + 1);

            // Append second complete line after completing the file.
            let line2 = serde_json::to_string(&json!({
                "sessionId": "s1",
                "timestamp": "2026-01-01T00:01:00Z",
                "type": "assistant",
                "message": {"id": "m2", "usage": {"input_tokens": 20, "output_tokens": 10}}
            }))
            .unwrap();
            fs::write(&transcript, format!("{line1}\n{line2}\n")).unwrap();

            let snaps2 = collect_usage_in(&cwd, &home, Some(&mut cache)).unwrap();
            assert_eq!(snaps2.len(), 1);
            assert_eq!(snaps2[0].tokens.as_ref().unwrap().total, 45);
            let offset2 = cache.tails.get(&tail_key).unwrap().offset;
            assert!(offset2 > offset1);

            // File shrinks (rotated): falls back to full backward read.
            let line3 = serde_json::to_string(&json!({
                "sessionId": "s2",
                "timestamp": "2026-01-01T00:02:00Z",
                "type": "assistant",
                "message": {"id": "m3", "usage": {"input_tokens": 7, "output_tokens": 3}}
            }))
            .unwrap();
            fs::write(&transcript, format!("{line3}\n")).unwrap();
            let snaps3 = collect_usage_in(&cwd, &home, Some(&mut cache)).unwrap();
            assert_eq!(snaps3.len(), 1);
            assert_eq!(snaps3[0].tokens.as_ref().unwrap().total, 10);
        }
    }

    #[test]
    fn non_blocking_lock_skips_duplicate_scans() {
        let dir = tempdir().unwrap();
        let cwd = dir.path().join("workspace");
        let home = dir.path().join("home");
        fs::create_dir_all(&cwd).unwrap();

        let lock_path = usage_dir(&cwd).join("collector.lock");
        let _held = FileLock::try_acquire(&lock_path).unwrap().unwrap();
        // Second try_acquire immediately returns None.
        assert!(FileLock::try_acquire(&lock_path).unwrap().is_none());
        // collect_usage_in skips scanning without blocking and returns empty.
        let snaps = collect_usage_in(&cwd, &home, None).unwrap();
        assert!(snaps.is_empty());
    }
}
