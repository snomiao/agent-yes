// Single-agent, view-only shares — Rust port of ts/agentShare.ts (Option X from
// docs/agent-sharing.md).
//
// A scoped share stands up its OWN e2ee WebRTC room (a fresh, unpersisted room —
// never the persisted master fleet room) that exposes exactly ONE agent,
// read-only by default. The room's bridge routes every request through
// `scoped_handle`, which DEFAULT-DENIES and permits only read paths, each
// verified to resolve to the shared `agent_id` (the stable per-process id, not
// the reusable pid). Read-only is enforced here on the host — the browser hiding
// controls is only UX.
//
// Shares are ephemeral (no disk persistence): a daemon restart drops them, and a
// restarted agent mints a fresh agent_id, so the holder re-shares (a deliberate
// NON-GOAL per the design).
use super::api::{self, ApiResponse, Body};
use super::e2e;
use super::share;
use crate::pid_store::PidRecord;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use tokio::sync::{mpsc, watch};

pub const MAX_SHARES: usize = 8;
pub const DEFAULT_SHARE_TTL_MS: i64 = 24 * 60 * 60 * 1000; // 24h

fn is_path_sep(c: char) -> bool {
    #[cfg(windows)]
    {
        c == '/' || c == '\\'
    }
    #[cfg(not(windows))]
    {
        c == '/'
    }
}

/// Strip Windows `\\?\` / `\\?\UNC\` verbatim prefixes returned by
/// `std::fs::canonicalize` so canonicalized paths compare consistently with
/// normalized user patterns and `pids.jsonl` cwds.
fn strip_verbatim_str(s: &str) -> String {
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

fn strip_verbatim_path(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(strip_verbatim_str(&p.to_string_lossy()))
    }
    #[cfg(not(windows))]
    {
        let _ = strip_verbatim_str;
        p
    }
}

fn trim_trailing_seps(s: &mut String) {
    while s.len() > 1 && s.ends_with(is_path_sep) {
        // Preserve a Windows drive root such as `C:\` or `C:/` (dropping the
        // separator would turn it into a drive-relative path `C:`).
        if cfg!(windows)
            && s.len() == 3
            && s.as_bytes()[0].is_ascii_alphabetic()
            && s.as_bytes()[1] == b':'
        {
            break;
        }
        s.pop();
    }
}

fn strip_wildcard_suffix(s: &str) -> Option<&str> {
    if let Some(base) = s.strip_suffix("/**").or_else(|| s.strip_suffix("/*")) {
        return Some(base);
    }
    if cfg!(windows) {
        if let Some(base) = s.strip_suffix(r"\**").or_else(|| s.strip_suffix(r"\*")) {
            return Some(base);
        }
    }
    None
}

fn components_eq(a: &Component<'_>, b: &Component<'_>, case_insensitive: bool) -> bool {
    if !case_insensitive {
        return a == b;
    }
    match (a, b) {
        (Component::RootDir, Component::RootDir) => true,
        (Component::CurDir, Component::CurDir) => true,
        (Component::ParentDir, Component::ParentDir) => true,
        (Component::Prefix(pa), Component::Prefix(pb)) => pa
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case(&pb.as_os_str().to_string_lossy()),
        (Component::Normal(sa), Component::Normal(sb)) => {
            sa.to_string_lossy().to_lowercase() == sb.to_string_lossy().to_lowercase()
        }
        _ => false,
    }
}

/// If `path` has `base` as a component-level prefix, return the number of
/// remaining components in `path` after `base`. Uses case-insensitive component
/// comparison when `case_insensitive` is true (Windows).
fn path_prefix_rel_len_with(path: &Path, base: &Path, case_insensitive: bool) -> Option<usize> {
    let mut path_it = path.components();
    for base_comp in base.components() {
        let path_comp = path_it.next()?;
        if !components_eq(&path_comp, &base_comp, case_insensitive) {
            return None;
        }
    }
    Some(path_it.count())
}

/// Canonicalize the longest existing ancestor via `std::fs::canonicalize`,
/// follow dangling symlinks (bounded against loops), and lexically normalize
/// any remaining non-existent components (resolving `.` and `..`, refusing
/// `..` past root). Re-canonicalizes if `..` collapses onto an existing path
/// so a traversal like `/tree/nonexistent/../symlink_outside` still resolves
/// the symlink target.
///
/// Returns `None` (fail closed) if symlink or traversal resolution exhausts
/// `MAX_HOPS` (e.g., symlink loop) or an encountered symlink cannot be read.
pub(crate) fn normalize_path(path: &Path) -> Option<PathBuf> {
    const MAX_HOPS: usize = 40;
    let mut current = strip_verbatim_path(path.to_path_buf());
    let mut hops = 0usize;

    'resolve: loop {
        let comps: Vec<Component<'_>> = current.components().collect();
        for k in (1..=comps.len()).rev() {
            let prefix: PathBuf = comps[..k].iter().collect();
            if let Ok(canon) = std::fs::canonicalize(&prefix) {
                let canon = strip_verbatim_path(canon);
                let tail = &comps[k..];
                let had_parent_dir = tail.iter().any(|c| matches!(c, Component::ParentDir));
                let out = apply_lexical_tail(canon, tail);
                if had_parent_dir && out != current {
                    if hops >= MAX_HOPS {
                        return None;
                    }
                    current = out;
                    hops += 1;
                    continue 'resolve;
                }
                return Some(out);
            }
            if matches!(comps[k - 1], Component::Normal(_))
                && std::fs::symlink_metadata(&prefix).is_ok_and(|m| m.file_type().is_symlink())
            {
                if hops >= MAX_HOPS {
                    return None;
                }
                let target = strip_verbatim_path(std::fs::read_link(&prefix).ok()?);
                let mut next = if target.is_absolute() {
                    target
                } else {
                    let parent: PathBuf = comps[..k - 1].iter().collect();
                    parent.join(target)
                };
                for c in &comps[k..] {
                    next.push(c.as_os_str());
                }
                current = next;
                hops += 1;
                continue 'resolve;
            }
        }
        return Some(apply_lexical_tail(PathBuf::new(), &comps));
    }
}

fn apply_lexical_tail(mut base: PathBuf, tail: &[Component<'_>]) -> PathBuf {
    for comp in tail {
        match comp {
            Component::Prefix(p) => base.push(p.as_os_str()),
            Component::RootDir => base.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(base.components().next_back(), Some(Component::Normal(_))) {
                    base.pop();
                }
            }
            Component::Normal(s) => base.push(s),
        }
    }
    base
}

/// A normalized directory scope pattern for `Scope::Cwd`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CwdPattern {
    /// Matches `base` itself and any descendant under `base/...`.
    Prefix(PathBuf),
    /// Trailing `/*` (or `/*/` / `/**`, and `\*` / `\**` on Windows): matches
    /// any path strictly under `base` (`<base>/<child>` and `<base>/<child>/...`),
    /// NOT `base` itself and NOT `<base>-other`.
    ChildrenOf(PathBuf),
}

impl CwdPattern {
    pub fn parse(raw: &str) -> Result<CwdPattern, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("empty cwd scope pattern".into());
        }
        if trimmed.contains('\0') {
            return Err("cwd scope pattern must not contain NUL bytes".into());
        }

        let mut expanded = if trimmed == "~" {
            let home =
                dirs::home_dir().ok_or_else(|| "cannot resolve home directory".to_string())?;
            home.to_string_lossy().into_owned()
        } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| {
            if cfg!(windows) {
                trimmed.strip_prefix(r"~\")
            } else {
                None
            }
        }) {
            let home =
                dirs::home_dir().ok_or_else(|| "cannot resolve home directory".to_string())?;
            let home_str = home.to_string_lossy();
            let base = home_str.trim_end_matches(is_path_sep);
            let rest = rest.trim_start_matches(is_path_sep);
            let sep = std::path::MAIN_SEPARATOR;
            if rest.is_empty() {
                format!("{base}{sep}")
            } else {
                format!("{base}{sep}{rest}")
            }
        } else {
            trimmed.to_string()
        };

        trim_trailing_seps(&mut expanded);

        if let Some(base_raw) = strip_wildcard_suffix(&expanded) {
            let mut base = base_raw.to_string();
            trim_trailing_seps(&mut base);
            if base.is_empty() || base == "/" {
                return Err("wildcard cwd scope cannot target filesystem root".into());
            }
            if base.contains(['*', '?']) {
                return Err("wildcards are only supported as trailing /* or /**".into());
            }
            let base_path = Path::new(&base);
            if !base_path.is_absolute() {
                return Err("cwd scope pattern must be an absolute path".into());
            }
            let norm = normalize_path(base_path)
                .ok_or_else(|| "cannot resolve cwd scope path (symlink loop)".to_string())?;
            if norm.parent().is_none() {
                return Err("wildcard cwd scope cannot target filesystem root".into());
            }
            return Ok(CwdPattern::ChildrenOf(norm));
        }

        if expanded.contains(['*', '?']) {
            return Err("wildcards are only supported as trailing /* or /**".into());
        }
        let path = Path::new(&expanded);
        if !path.is_absolute() {
            return Err("cwd scope pattern must be an absolute path".into());
        }
        let norm = normalize_path(path)
            .ok_or_else(|| "cannot resolve cwd scope path (symlink loop)".to_string())?;
        if norm.parent().is_none() {
            return Err("cwd scope cannot target filesystem root".into());
        }
        Ok(CwdPattern::Prefix(norm))
    }

    pub fn matches(&self, candidate_cwd: &str) -> bool {
        if candidate_cwd.is_empty() || candidate_cwd.contains('\0') {
            return false;
        }
        let cand_path = Path::new(candidate_cwd);
        if !cand_path.is_absolute() {
            return false;
        }
        let Some(norm) = normalize_path(cand_path) else {
            return false;
        };
        let case_insensitive = cfg!(windows);
        match self {
            CwdPattern::Prefix(base) => {
                path_prefix_rel_len_with(&norm, base, case_insensitive).is_some()
            }
            CwdPattern::ChildrenOf(base) => {
                path_prefix_rel_len_with(&norm, base, case_insensitive).is_some_and(|rem| rem > 0)
            }
        }
    }
}

/// What a bridged room or HTTP listener is allowed to reach on the local API.
#[derive(Debug, Clone)]
pub enum Scope {
    /// The master fleet room / listener: the full API surface.
    Full,
    /// A scoped share: one agent, read-only unless `rw`.
    Agent { agent_id: String, rw: bool },
    /// Directory/glob-scoped serving: all current and future agents whose
    /// spawn `cwd` matches one or more patterns, read-only unless `rw`.
    Cwd {
        patterns: Vec<CwdPattern>,
        raw_patterns: Vec<String>,
        rw: bool,
    },
}

impl Scope {
    pub fn is_full(&self) -> bool {
        matches!(self, Scope::Full)
    }

    /// Match strictly on `record.cwd` (never mutable `workdir`).
    pub fn matches_record(&self, rec: &PidRecord) -> bool {
        match self {
            Scope::Full => true,
            Scope::Agent { agent_id, .. } => rec.agent_id.as_deref() == Some(agent_id.as_str()),
            Scope::Cwd { patterns, .. } => patterns.iter().any(|p| p.matches(&rec.cwd)),
        }
    }
}

struct ShareEntry {
    agent_id: String,
    perm: &'static str, // "r" | "rw"
    room: String,
    link: String,
    label: String,
    created_at: i64,
    expires_at: i64,
    /// Flipping this to true shuts the session down (ws + every peer pc).
    cancel: watch::Sender<bool>,
}

fn registry() -> &'static Mutex<HashMap<String, ShareEntry>> {
    static SHARES: std::sync::OnceLock<Mutex<HashMap<String, ShareEntry>>> =
        std::sync::OnceLock::new();
    SHARES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// ts/agentShare.ts hashStr: Java-style 31-multiplier hash over UTF-16 units,
/// i32 wraparound — kept bit-identical so share ids look the same either daemon.
fn hash_str(s: &str) -> i32 {
    let mut h: i32 = 0;
    for u in s.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(u as i32);
    }
    h
}

fn to_base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn entry_json(id: &str, e: &ShareEntry) -> Value {
    json!({
        "shareId": id,
        "agentId": e.agent_id,
        "perm": e.perm,
        "room": e.room,
        "link": e.link,
        "label": e.label,
        "createdAt": e.created_at,
        "expiresAt": e.expires_at,
    })
}

pub fn list_json() -> Value {
    let map = registry().lock().unwrap();
    let mut rows: Vec<(&String, &ShareEntry)> = map.iter().collect();
    rows.sort_by_key(|(_, e)| -e.created_at);
    Value::Array(rows.into_iter().map(|(id, e)| entry_json(id, e)).collect())
}

pub fn revoke(share_id: &str) -> bool {
    let entry = registry().lock().unwrap().remove(share_id);
    match entry {
        Some(e) => {
            let _ = e.cancel.send(true);
            true
        }
        None => false,
    }
}

/// Resolve a keyword to a live agent and mint a fresh view-only room for it.
/// Errors carry the HTTP status the route answers with (contract: ts/serve.ts).
pub async fn create(agent: &str, perm: &str, sighost: &str) -> Result<Value, (u16, String)> {
    if registry().lock().unwrap().len() >= MAX_SHARES {
        return Err((
            409,
            format!("too many active shares (max {MAX_SHARES}) — revoke one first"),
        ));
    }
    let rec = api::resolve_one_all(agent).map_err(|e| (404, e))?;
    let Some(agent_id) = rec.agent_id.clone() else {
        // Only agents registered with a stable id can be scoped safely; pid alone
        // is reused and unsafe as the security key.
        return Err((
            404,
            format!(
                "agent {} has no stable agent_id — cannot share (restart it)",
                rec.pid
            ),
        ));
    };
    let base = rec.cwd.split('/').rfind(|s| !s.is_empty());
    let label = match base {
        Some(b) => format!("{} · {}", rec.cli, b),
        None => rec.cli.clone(),
    };

    // Fresh, unpersisted room — never claim_room/persist_room (ephemeral by design).
    let room = share::mint_room(sighost);
    let (secret, _) = e2e::parse_secret(&room.token).map_err(|e| (500, e.to_string()))?;
    let link = share::format_share_link(&room.room, &secret, &room.host);

    let share_id = format!(
        "s{}",
        to_base36(
            i64::from(hash_str(&format!("{}{}{}", room.room, agent_id, link))).unsigned_abs()
        )
    );
    let created_at = now_ms();
    let expires_at = created_at + DEFAULT_SHARE_TTL_MS;

    let rw = perm == "rw";
    let scope = Arc::new(Scope::Agent {
        agent_id: agent_id.clone(),
        rw,
    });
    let (cancel_tx, cancel_rx) = watch::channel(false);
    tokio::spawn(share::run_scoped_session(
        room.room.clone(),
        secret,
        room.host.clone(),
        scope,
        cancel_rx,
    ));
    // TTL expiry — mirrors the TS setTimeout(revoke, ttl).
    {
        let share_id = share_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(
                DEFAULT_SHARE_TTL_MS as u64,
            ))
            .await;
            revoke(&share_id);
        });
    }

    let entry = ShareEntry {
        agent_id,
        perm: if rw { "rw" } else { "r" },
        room: room.room.clone(),
        link,
        label,
        created_at,
        expires_at,
        cancel: cancel_tx,
    };
    let out = entry_json(&share_id, &entry);
    registry().lock().unwrap().insert(share_id, entry);
    Ok(out)
}

// ---- the scope filter (ts/agentShare.ts scopedFetch) ------------------------

fn forbidden(msg: &str) -> ApiResponse {
    ApiResponse {
        status: 403,
        content_type: "text/plain".into(),
        body: Body::Full(msg.as_bytes().to_vec()),
    }
}

fn target_is_agent(keyword: &str, agent_id: &str) -> bool {
    match api::resolve_one_all(keyword) {
        Ok(rec) => rec.agent_id.as_deref() == Some(agent_id),
        Err(_) => false,
    }
}

async fn target_is_agent_async(keyword: String, agent_id: String) -> bool {
    tokio::task::spawn_blocking(move || target_is_agent(&keyword, &agent_id))
        .await
        .unwrap_or(false)
}

async fn resolve_one_in_scope(scope: &Scope, kw: String) -> Option<PidRecord> {
    let scope = scope.clone();
    tokio::task::spawn_blocking(move || api::resolve_one_in(&kw, |r| scope.matches_record(r)).ok())
        .await
        .ok()
        .flatten()
}

fn scope_viewer_namespace(scope: &Scope) -> Option<String> {
    use sha2::{Digest, Sha256};
    match scope {
        Scope::Full => None,
        Scope::Agent { agent_id, .. } => {
            if agent_id.len() <= 24
                && agent_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                Some(format!("agent:{agent_id}:"))
            } else {
                let h = hex::encode(Sha256::digest(agent_id.as_bytes()));
                Some(format!("agent:{}:", &h[..12]))
            }
        }
        Scope::Cwd { patterns, .. } => {
            let mut keys: Vec<String> = patterns
                .iter()
                .map(|p| match p {
                    CwdPattern::Prefix(base) => format!("P:{}", base.to_string_lossy()),
                    CwdPattern::ChildrenOf(base) => format!("C:{}", base.to_string_lossy()),
                })
                .collect();
            keys.sort();
            keys.dedup();
            let mut hasher = Sha256::new();
            for k in keys {
                hasher.update(k.as_bytes());
                hasher.update(b"\0");
            }
            let h = hex::encode(hasher.finalize());
            Some(format!("cwd:{}:", &h[..12]))
        }
    }
}

/// Namespace a viewer id under its scope prefix while staying within `nego`'s
/// 64-char viewer cap and preserving the full scope prefix, so a scoped viewer
/// can never collide with or evict an unscoped viewer's presence entry.
fn namespace_viewer(scope: &Scope, raw_viewer: &str) -> String {
    use sha2::{Digest, Sha256};
    const MAX_VIEWER_CHARS: usize = 64;
    let Some(prefix) = scope_viewer_namespace(scope) else {
        return raw_viewer.chars().take(MAX_VIEWER_CHARS).collect();
    };
    let prefix_chars = prefix.chars().count();
    let max_rest = MAX_VIEWER_CHARS.saturating_sub(prefix_chars);
    if raw_viewer.chars().count() <= max_rest {
        format!("{prefix}{raw_viewer}")
    } else {
        let h = hex::encode(Sha256::digest(raw_viewer.as_bytes()));
        let suffix = &h[..8];
        let keep = max_rest.saturating_sub(suffix.len() + 1);
        let head: String = raw_viewer.chars().take(keep).collect();
        format!("{prefix}{head}:{suffix}")
    }
}

/// Validate a scoped `POST /api/presence` body (non-empty viewer, in-scope
/// target pid when non-null) off the async worker thread and return a copy
/// with `viewer` namespaced to `scope`.
async fn prepare_scoped_presence(scope: &Scope, body: &str) -> Result<String, ApiResponse> {
    let Ok(mut v) = serde_json::from_str::<Value>(body) else {
        return Err(api::text(400, "invalid JSON body"));
    };
    let Some(obj) = v.as_object_mut() else {
        return Err(api::text(400, "invalid JSON body"));
    };
    let raw_viewer = obj
        .get("viewer")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(raw_viewer) = raw_viewer else {
        return Err(api::text(400, "missing viewer"));
    };

    if let Some(agent_val) = obj.get("agent") {
        if !agent_val.is_null() {
            let pid: Option<u32> = match agent_val {
                Value::Number(n) => n.as_u64().and_then(|u| u32::try_from(u).ok()),
                Value::String(s) => s.parse::<u32>().ok(),
                _ => None,
            };
            let Some(pid) = pid else {
                return Err(forbidden("agent not shared"));
            };
            let scope_owned = scope.clone();
            let allowed = tokio::task::spawn_blocking(move || {
                api::read_records()
                    .iter()
                    .any(|r| r.pid == pid && scope_owned.matches_record(r))
            })
            .await
            .unwrap_or(false);
            if !allowed {
                return Err(forbidden("agent not shared"));
            }
        }
    }

    obj.insert(
        "viewer".into(),
        Value::String(namespace_viewer(scope, &raw_viewer)),
    );
    Ok(v.to_string())
}

/// Route a bridged or HTTP request through the scope. Full passes straight to
/// the API; Agent and Cwd default-deny and permit only scoped read (and rw
/// steer) paths.
pub async fn scoped_handle(
    scope: &Scope,
    method: &str,
    path_with_query: &str,
    body: &str,
) -> ApiResponse {
    match scope {
        Scope::Full => api::handle(method, path_with_query, body).await,
        Scope::Agent { agent_id, rw } => {
            scoped_handle_agent(scope, agent_id, *rw, method, path_with_query, body).await
        }
        Scope::Cwd {
            patterns,
            raw_patterns,
            rw,
        } => {
            scoped_handle_cwd(
                scope,
                patterns,
                raw_patterns,
                *rw,
                method,
                path_with_query,
                body,
            )
            .await
        }
    }
}

async fn scoped_handle_agent(
    scope: &Scope,
    agent_id: &str,
    rw: bool,
    method: &str,
    path_with_query: &str,
    body: &str,
) -> ApiResponse {
    let (path, query) = match path_with_query.split_once('?') {
        Some((p, q)) => (p, q),
        None => (path_with_query, ""),
    };

    // Static host metadata, no agent data.
    if method == "GET" && path == "/api/version" {
        return api::handle(method, path_with_query, body).await;
    }
    // Self-describing capability so the viewer console can enter read-only UI.
    // The host stays the real boundary (writes are 403'd regardless).
    if method == "GET" && path == "/api/whoami" {
        let res = api::handle(method, path_with_query, body).await;
        return with_share_flag(
            res,
            json!({ "perm": if rw { "rw" } else { "r" }, "agent_id": agent_id, "readonly": !rw }),
        );
    }

    // Agent list: force keyword=agent_id (cheap server-side narrowing) then
    // post-filter by EXACT agent_id — the keyword matcher can fuzzy-match a
    // sibling whose cwd/prompt contains the hex, so the hint is not a boundary.
    if method == "GET" && (path == "/api/ls" || path == "/api/ls/subscribe") {
        let mut params: Vec<String> = query
            .split('&')
            .filter(|kv| !kv.is_empty() && !kv.starts_with("keyword=") && !kv.starts_with("all="))
            .map(|s| s.to_string())
            .collect();
        params.push(format!("keyword={agent_id}"));
        let scoped_path = format!("{path}?{}", params.join("&"));
        let res = api::handle(method, &scoped_path, body).await;
        return if path == "/api/ls" {
            filter_ls_json(res, agent_id)
        } else {
            filter_ls_sse(res, agent_id.to_string())
        };
    }

    // Per-agent reads — verify the target resolves to OUR agent_id.
    if method == "GET" {
        for prefix in [
            "/api/read/",
            "/api/tail/",
            "/api/events/",
            "/api/status/",
            "/api/size/",
        ] {
            if let Some(rest) = path.strip_prefix(prefix) {
                if !rest.is_empty() {
                    if !target_is_agent_async(api::url_decode(rest), agent_id.to_string()).await {
                        return forbidden("agent not shared");
                    }
                    return api::handle(method, path_with_query, body).await;
                }
            }
        }
    }

    // Steer (rw): a read-write share may drive THIS agent — send input, resize
    // its PTY, self-report presence. It still may NOT control it (kill/restart/
    // spawn are machine-admin) nor touch any other agent.
    if rw {
        if method == "POST" && path == "/api/send" {
            let kw = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|v| v.get("keyword").map(super::share::value_to_id));
            let Some(kw) = kw else {
                return forbidden("bad body");
            };
            if !target_is_agent_async(kw, agent_id.to_string()).await {
                return forbidden("agent not shared");
            }
            let scope_owned = scope.clone();
            return api::handle_send_scoped(body, move |r| scope_owned.matches_record(r)).await;
        }
        if method == "POST" {
            if let Some(rest) = path.strip_prefix("/api/resize/") {
                if !rest.is_empty() {
                    if !target_is_agent_async(api::url_decode(rest), agent_id.to_string()).await {
                        return forbidden("agent not shared");
                    }
                    return api::handle(method, path_with_query, body).await;
                }
            }
        }
        if method == "POST" && path == "/api/presence" {
            let scoped_body = match prepare_scoped_presence(scope, body).await {
                Ok(b) => b,
                Err(resp) => return resp,
            };
            return api::handle(method, path_with_query, &scoped_body).await;
        }
    }

    // Everything else (kill, restart, spawn, notes, spawn-config, share*, …, and
    // — for a view-only share — send/resize/presence too) is denied.
    forbidden("read-only share")
}

async fn scoped_handle_cwd(
    scope: &Scope,
    patterns: &[CwdPattern],
    raw_patterns: &[String],
    rw: bool,
    method: &str,
    path_with_query: &str,
    body: &str,
) -> ApiResponse {
    let (path, query) = match path_with_query.split_once('?') {
        Some((p, q)) => (p, q),
        None => (path_with_query, ""),
    };
    let q = api::parse_query(query);

    if method == "GET" && path == "/api/version" {
        return api::handle(method, path_with_query, body).await;
    }

    if method == "GET" && path == "/api/host" {
        return api::json_res(
            200,
            &json!({
                "host": api::hostname(),
                "platform": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "caps": {
                    "send": rw,
                    "kill": false,
                    "spawn": false,
                    "spawnHook": false,
                    "provision": false,
                },
            }),
        );
    }

    if method == "GET" && path == "/api/whoami" {
        let res = api::handle(method, path_with_query, body).await;
        return with_share_flag(
            res,
            json!({
                "perm": if rw { "rw" } else { "r" },
                "scope": "cwd",
                "patterns": raw_patterns,
                "readonly": !rw,
            }),
        );
    }

    if method == "GET" && path == "/api/ls" {
        let all = q.get("all").map(|v| v == "1").unwrap_or(false);
        let active = q.get("active").map(|v| v == "1").unwrap_or(false);
        let keyword = q.get("keyword").cloned().unwrap_or_default();
        let owned_patterns = patterns.to_vec();
        let entries = tokio::task::spawn_blocking(move || {
            api::ls_json_filtered(all, active, &keyword, |r| {
                owned_patterns.iter().any(|p| p.matches(&r.cwd))
            })
        })
        .await
        .unwrap_or_default();
        return api::json_res(200, &Value::Array(entries));
    }

    if method == "GET" && path == "/api/ls/subscribe" {
        let all = q.get("all").map(|v| v == "1").unwrap_or(false);
        let active = q.get("active").map(|v| v == "1").unwrap_or(false);
        let keyword = q.get("keyword").cloned().unwrap_or_default();
        let owned_patterns = patterns.to_vec();
        let keep: Arc<dyn Fn(&PidRecord) -> bool + Send + Sync> =
            Arc::new(move |r| owned_patterns.iter().any(|p| p.matches(&r.cwd)));
        return ApiResponse {
            status: 200,
            content_type: "text/event-stream".into(),
            body: Body::Stream(api::spawn_ls_subscribe_filtered(all, active, keyword, keep)),
        };
    }

    if method == "GET" {
        if let Some(rest) = path.strip_prefix("/api/size/") {
            if !rest.is_empty() {
                let kw = api::url_decode(rest);
                let owned_patterns = patterns.to_vec();
                let res = tokio::task::spawn_blocking(move || {
                    api::resolve_one_in(&kw, |r| owned_patterns.iter().any(|p| p.matches(&r.cwd)))
                        .map(|r| api::size_json_for(&r))
                })
                .await
                .ok()
                .and_then(Result::ok);
                return match res {
                    Some(v) => api::json_res(200, &v),
                    None => forbidden("agent not shared"),
                };
            }
        }
        if let Some(rest) = path.strip_prefix("/api/status/") {
            if !rest.is_empty() {
                let kw = api::url_decode(rest);
                let owned_patterns = patterns.to_vec();
                let res = tokio::task::spawn_blocking(move || {
                    api::resolve_one_in(&kw, |r| owned_patterns.iter().any(|p| p.matches(&r.cwd)))
                        .map(|r| api::status_json_for(&r))
                })
                .await
                .ok()
                .and_then(Result::ok);
                return match res {
                    Some(v) => api::json_res(200, &v),
                    None => forbidden("agent not shared"),
                };
            }
        }
        if let Some(rest) = path.strip_prefix("/api/read/") {
            if !rest.is_empty() {
                let kw = api::url_decode(rest);
                let mode = q.get("mode").cloned().unwrap_or_else(|| "tail".into());
                let n = q
                    .get("n")
                    .and_then(|v| v.parse::<usize>().ok())
                    .filter(|n| *n > 0)
                    .unwrap_or(96);
                let owned_patterns = patterns.to_vec();
                let res = tokio::task::spawn_blocking(move || {
                    let rec = match api::resolve_one_in(&kw, |r| {
                        owned_patterns.iter().any(|p| p.matches(&r.cwd))
                    }) {
                        Ok(r) => r,
                        Err(_) => return Err(None),
                    };
                    api::read_text_for(&rec, &mode, n).map_err(Some)
                })
                .await
                .unwrap_or_else(|e| Err(Some(e.to_string())));
                return match res {
                    Ok(body) => ApiResponse {
                        status: 200,
                        content_type: "text/plain; charset=utf-8".into(),
                        body: Body::Full(body.into_bytes()),
                    },
                    Err(None) => forbidden("agent not shared"),
                    Err(Some(msg)) => api::text(404, msg),
                };
            }
        }
        if let Some(rest) = path.strip_prefix("/api/events/") {
            if !rest.is_empty() {
                let kw = api::url_decode(rest);
                return match resolve_one_in_scope(scope, kw).await {
                    Some(r) => api::events_for(&r),
                    None => forbidden("agent not shared"),
                };
            }
        }
        if let Some(rest) = path.strip_prefix("/api/tail/") {
            if !rest.is_empty() {
                let kw = api::url_decode(rest);
                let raw = q.get("raw").map(|v| v == "1").unwrap_or(false);
                return match resolve_one_in_scope(scope, kw).await {
                    Some(r) => api::tail_for(&r, raw),
                    None => forbidden("agent not shared"),
                };
            }
        }
    }

    if rw {
        if method == "POST" && path == "/api/send" {
            let scope_owned = scope.clone();
            return api::handle_send_scoped(body, move |r| scope_owned.matches_record(r)).await;
        }
        if method == "POST" {
            if let Some(rest) = path.strip_prefix("/api/resize/") {
                if !rest.is_empty() {
                    let kw = api::url_decode(rest);
                    return match resolve_one_in_scope(scope, kw).await {
                        Some(r) => api::resize_for(&r, body).await,
                        None => forbidden("agent not shared"),
                    };
                }
            }
        }
        if method == "POST" && path == "/api/presence" {
            let scoped_body = match prepare_scoped_presence(scope, body).await {
                Ok(b) => b,
                Err(resp) => return resp,
            };
            return api::handle(method, path_with_query, &scoped_body).await;
        }
    }

    if rw {
        forbidden("forbidden in scoped share")
    } else {
        forbidden("read-only share")
    }
}

fn with_share_flag(res: ApiResponse, share_meta: Value) -> ApiResponse {
    if res.status != 200 {
        return res;
    }
    let Body::Full(bytes) = res.body else {
        return res;
    };
    let mut obj = match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(o)) => o,
        _ => {
            return ApiResponse {
                status: res.status,
                content_type: res.content_type,
                body: Body::Full(bytes),
            }
        }
    };
    obj.insert("share".into(), share_meta);
    ApiResponse {
        status: res.status,
        content_type: res.content_type,
        body: Body::Full(serde_json::to_vec(&Value::Object(obj)).unwrap_or_default()),
    }
}

fn filter_ls_json(res: ApiResponse, agent_id: &str) -> ApiResponse {
    if res.status != 200 {
        return res;
    }
    let Body::Full(bytes) = res.body else {
        return res;
    };
    let kept: Vec<Value> = match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Array(rows)) => rows
            .into_iter()
            .filter(|r| r.get("agent_id").and_then(|a| a.as_str()) == Some(agent_id))
            .collect(),
        _ => Vec::new(),
    };
    ApiResponse {
        status: res.status,
        content_type: "application/json".into(),
        body: Body::Full(serde_json::to_vec(&Value::Array(kept)).unwrap_or_default()),
    }
}

/// Filter the /api/ls/subscribe SSE so only the shared agent's deltas cross the
/// channel. Buffers across chunk boundaries (events are blank-line separated)
/// and forwards removes only for pids it actually forwarded.
fn filter_ls_sse(res: ApiResponse, agent_id: String) -> ApiResponse {
    if res.status != 200 {
        return res;
    }
    let Body::Stream(mut rx) = res.body else {
        return res;
    };
    let (tx, out_rx) = mpsc::channel::<Vec<u8>>(16);
    tokio::spawn(async move {
        let mut buf = String::new();
        let mut forwarded: HashSet<i64> = HashSet::new();
        loop {
            // A viewer that left ends the list at once, and with it the work for it.
            let chunk = tokio::select! {
                chunk = rx.recv() => chunk,
                _ = tx.closed() => return,
            };
            let Some(chunk) = chunk else { return };
            buf.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(sep) = buf.find("\n\n") {
                let raw_event = buf[..sep].to_string();
                buf.drain(..sep + 2);
                if let Some(out) = transform_event(&raw_event, &agent_id, &mut forwarded) {
                    if tx.send(format!("{out}\n\n").into_bytes()).await.is_err() {
                        return; // viewer gone — dropping rx cancels the upstream
                    }
                }
            }
        }
    });
    ApiResponse {
        status: 200,
        content_type: "text/event-stream".into(),
        body: Body::Stream(out_rx),
    }
}

/// Returns the rewritten SSE event text, or None to drop it entirely. Passes
/// through comment lines (": ping" heartbeats) and non-data frames unchanged.
fn transform_event(
    raw_event: &str,
    agent_id: &str,
    forwarded: &mut HashSet<i64>,
) -> Option<String> {
    let trimmed = raw_event.replace('\r', "");
    if trimmed.trim().is_empty() {
        return None;
    }
    if !trimmed.lines().any(|l| l.starts_with("data:")) {
        return Some(trimmed); // comments/heartbeats pass through
    }
    // Reassemble the `data:` payload (SSE allows multiple data: lines per event).
    let payload = trimmed
        .lines()
        .filter(|l| l.starts_with("data:"))
        .map(|l| l[5..].strip_prefix(' ').unwrap_or(&l[5..]))
        .collect::<Vec<_>>()
        .join("\n");
    let obj = serde_json::from_str::<Value>(&payload).ok()?; // malformed — drop, don't leak
    let full = obj.get("full").and_then(|f| f.as_bool()).unwrap_or(false);
    let upsert: Vec<Value> = obj
        .get("upsert")
        .and_then(|u| u.as_array())
        .map(|rows| {
            rows.iter()
                .filter(|r| r.get("agent_id").and_then(|a| a.as_str()) == Some(agent_id))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    for r in &upsert {
        if let Some(pid) = r.get("pid").and_then(|p| p.as_i64()) {
            forwarded.insert(pid);
        }
    }
    let remove: Vec<i64> = obj
        .get("remove")
        .and_then(|r| r.as_array())
        .map(|pids| {
            pids.iter()
                .filter_map(|p| p.as_i64())
                .filter(|pid| forwarded.contains(pid))
                .collect()
        })
        .unwrap_or_default();
    for pid in &remove {
        forwarded.remove(pid);
    }
    // On the first snapshot always emit (even if empty) so the viewer knows it's
    // connected; later ticks only when something relevant changed.
    if !full && upsert.is_empty() && remove.is_empty() {
        return None;
    }
    let next = if full {
        json!({ "full": true, "upsert": upsert, "remove": remove })
    } else {
        json!({ "upsert": upsert, "remove": remove })
    };
    Some(format!("data: {next}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // hashStr vectors pinned from ts/agentShare.ts (bun): the ids must be
    // bit-identical so a share minted by either daemon hashes the same way.
    #[test]
    fn hash_str_matches_js() {
        assert_eq!(hash_str(""), 0);
        assert_eq!(hash_str("a"), 97);
        assert_eq!(hash_str("日本語"), 25921943);
        let v = "rabc123deadbeef0011https://agent-yes.com/w/#rabc123:e1.ff";
        assert_eq!(hash_str(v), 17749077);
        assert_eq!(
            format!("s{}", to_base36(i64::from(hash_str(v)).unsigned_abs())),
            "sakf9x"
        );
    }

    fn agent_scope() -> Scope {
        Scope::Agent {
            agent_id: "aaaa0000bbbb".into(),
            rw: false,
        }
    }

    async fn status_of(method: &str, path: &str, body: &str) -> u16 {
        scoped_handle(&agent_scope(), method, path, body)
            .await
            .status
    }

    // The default-deny table from ts/agentShare.spec.ts: nothing outside the
    // allowlist may cross a view-only share, including the share-mint routes.
    #[tokio::test]
    async fn view_only_share_default_denies() {
        for (method, path) in [
            ("POST", "/api/kill"),
            ("POST", "/api/restart"),
            ("POST", "/api/spawn"),
            ("GET", "/api/notes"),
            ("GET", "/api/spawn-config"),
            ("GET", "/api/graph"),
            ("GET", "/api/search?q=x"),
            ("POST", "/api/share"),
            ("GET", "/api/shares"),
            ("DELETE", "/api/share/s123"),
            ("POST", "/api/send"),
            ("POST", "/api/resize/123"),
            ("POST", "/api/presence"),
            ("GET", "/api/tail/unknown-kw"),
        ] {
            assert_eq!(status_of(method, path, "{}").await, 403, "{method} {path}");
        }
    }

    #[tokio::test]
    async fn version_passes_through() {
        let res = scoped_handle(&agent_scope(), "GET", "/api/version", "").await;
        assert_eq!(res.status, 200);
        let Body::Full(bytes) = res.body else {
            panic!("expected full body")
        };
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(v["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|feature| feature == "rtc-stdin-v1"));
    }

    #[tokio::test]
    async fn whoami_advertises_share_capability() {
        let res = scoped_handle(&agent_scope(), "GET", "/api/whoami", "").await;
        assert_eq!(res.status, 200);
        let Body::Full(bytes) = res.body else {
            panic!("expected full body")
        };
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["share"]["perm"], "r");
        assert_eq!(v["share"]["readonly"], true);
        assert_eq!(v["share"]["agent_id"], "aaaa0000bbbb");
    }

    #[test]
    fn transform_event_filters_and_tracks_removes() {
        let mut fwd = HashSet::new();
        // heartbeat comment passes through
        assert_eq!(
            transform_event(": ping", "id1", &mut fwd).as_deref(),
            Some(": ping")
        );
        // full snapshot: keep only ours, always emit
        let ev = r#"data: {"full":true,"upsert":[{"pid":1,"agent_id":"id1"},{"pid":2,"agent_id":"other"}],"remove":[]}"#;
        let out = transform_event(ev, "id1", &mut fwd).unwrap();
        assert!(out.contains(r#""full":true"#), "{out}");
        assert!(out.contains("id1"));
        assert!(!out.contains("other"));
        // delta touching only the sibling is dropped entirely
        let ev = r#"data: {"upsert":[{"pid":2,"agent_id":"other"}],"remove":[]}"#;
        assert!(transform_event(ev, "id1", &mut fwd).is_none());
        // sibling removal stays hidden; our forwarded pid's removal passes
        let ev = r#"data: {"upsert":[],"remove":[2]}"#;
        assert!(transform_event(ev, "id1", &mut fwd).is_none());
        let ev = r#"data: {"upsert":[],"remove":[1]}"#;
        let out = transform_event(ev, "id1", &mut fwd).unwrap();
        assert!(out.contains(r#""remove":[1]"#), "{out}");
        // a remove for a pid we never forwarded again drops (set was cleared)
        let ev = r#"data: {"upsert":[],"remove":[1]}"#;
        assert!(transform_event(ev, "id1", &mut fwd).is_none());
        // malformed JSON drops rather than leaks
        assert!(transform_event("data: {nope", "id1", &mut fwd).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn cwd_pattern_parse_validates_and_normalizes() {
        for bad in [
            "",
            "   ",
            "relative/path",
            "relative/path/*",
            "/",
            "///",
            "/*",
            "/**",
            "/*/",
            "//*",
            "/workspace/../*",
            "/workspace/..",
            "/workspace/*/tree",
            "/workspace/*/tree/*",
            "/workspace/acme/app-*",
            "/workspace/acme/app-?",
            "/workspace/acme/\0bad",
        ] {
            assert!(
                CwdPattern::parse(bad).is_err(),
                "expected parse error for {bad:?}"
            );
        }

        let p = CwdPattern::parse("  /workspace/acme/app/  ").unwrap();
        assert!(matches!(p, CwdPattern::Prefix(_)));
        assert!(p.matches("/workspace/acme/app"));
        assert!(p.matches("/workspace/acme/app/sub/dir"));
        assert!(!p.matches("/workspace/acme/app-other"));
        assert!(!p.matches("/workspace/acme"));
        assert!(!p.matches(""));
        assert!(!p.matches("workspace/acme/app"));

        for glob in [
            "/workspace/acme/app/tree/*",
            "/workspace/acme/app/tree/*/",
            "/workspace/acme/app/tree/**",
            "/workspace/acme/app/tree/**/",
        ] {
            let c = CwdPattern::parse(glob).unwrap();
            assert!(matches!(c, CwdPattern::ChildrenOf(_)), "{glob}");
            assert!(!c.matches("/workspace/acme/app/tree"), "{glob}");
            assert!(!c.matches("/workspace/acme/app/tree/."), "{glob}");
            assert!(!c.matches("/workspace/acme/app/tree/wt1/.."), "{glob}");
            assert!(!c.matches("/workspace/acme/app/tree-other/wt1"), "{glob}");
            assert!(c.matches("/workspace/acme/app/tree/wt1"), "{glob}");
            assert!(c.matches("/workspace/acme/app/tree/wt1/nested"), "{glob}");
        }
    }

    #[test]
    fn cwd_pattern_cross_platform_validation_and_helpers() {
        // Cross-platform tests using a real platform-native temp dir root.
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("acme").join("app");
        let tree = app.join("tree");
        let wt1 = tree.join("wt1");
        let sibling = app.join("tree-other").join("wt1");
        std::fs::create_dir_all(&wt1).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();

        for bad in ["", "   ", "relative/path", "relative/path/*"] {
            assert!(CwdPattern::parse(bad).is_err(), "{bad:?}");
        }
        assert!(CwdPattern::parse(&format!("{}/app-*", app.display())).is_err());
        assert!(CwdPattern::parse(&format!("{}/app-?", app.display())).is_err());
        assert!(CwdPattern::parse(&format!("{}/\0bad", app.display())).is_err());

        let prefix = CwdPattern::parse(&format!("  {}/  ", app.display())).unwrap();
        assert!(matches!(prefix, CwdPattern::Prefix(_)));
        assert!(prefix.matches(&app.to_string_lossy()));
        assert!(prefix.matches(&wt1.to_string_lossy()));
        assert!(!prefix.matches(&dir.path().to_string_lossy()));
        assert!(!prefix.matches(""));
        assert!(!prefix.matches("relative/path"));

        for suffix in ["/*", "/*/", "/**", "/**/"] {
            let pat = CwdPattern::parse(&format!("{}{suffix}", tree.display())).unwrap();
            assert!(matches!(pat, CwdPattern::ChildrenOf(_)), "{suffix}");
            assert!(!pat.matches(&tree.to_string_lossy()), "{suffix}");
            assert!(!pat.matches(&sibling.to_string_lossy()), "{suffix}");
            assert!(pat.matches(&wt1.to_string_lossy()), "{suffix}");
            assert!(
                pat.matches(&tree.join("future-wt").to_string_lossy()),
                "{suffix}"
            );
        }

        // Windows verbatim stripping and case-insensitive prefix matching helpers.
        assert_eq!(
            strip_verbatim_str(r"\\?\C:\workspace\acme\app"),
            r"C:\workspace\acme\app"
        );
        assert_eq!(
            strip_verbatim_str(r"\\?\UNC\server\share\acme"),
            r"\\server\share\acme"
        );
        assert_eq!(strip_verbatim_str("/workspace/acme"), "/workspace/acme");

        assert_eq!(
            path_prefix_rel_len_with(
                Path::new("/Workspace/Acme/Wt1"),
                Path::new("/workspace/acme"),
                true
            ),
            Some(1)
        );
        assert_eq!(
            path_prefix_rel_len_with(
                Path::new("/Workspace/Acme/Wt1"),
                Path::new("/workspace/acme"),
                false
            ),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn cwd_pattern_windows_separators_roots_and_case_insensitivity() {
        for bad in [
            r"C:\",
            r"C:/",
            r"C:\*",
            r"C:\\*",
            r"C:\**",
            r"C:workspace\acme",
            r"\workspace\acme",
            r"C:\workspace\*\tree",
        ] {
            assert!(CwdPattern::parse(bad).is_err(), "{bad:?}");
        }
        let p = CwdPattern::parse(r"C:\Workspace\Acme\Tree\*").unwrap();
        assert!(matches!(p, CwdPattern::ChildrenOf(_)));
        assert!(p.matches(r"c:\workspace\acme\tree\wt1"));
        assert!(p.matches(r"C:/WORKSPACE/ACME/TREE/wt1/nested"));
        assert!(!p.matches(r"C:\workspace\acme\tree"));
        assert!(!p.matches(r"C:\workspace\acme\tree-other\wt1"));
    }

    #[test]
    fn cwd_pattern_expands_tilde() {
        let home = dirs::home_dir().expect("home dir");
        let p = CwdPattern::parse("~/workspace/acme/tree/*").unwrap();
        let in_scope = home
            .join("workspace")
            .join("acme")
            .join("tree")
            .join("lane-1");
        let base_dir = home.join("workspace").join("acme").join("tree");
        assert!(p.matches(&in_scope.to_string_lossy()));
        assert!(!p.matches(&base_dir.to_string_lossy()));

        let bare = CwdPattern::parse("~").unwrap();
        assert!(bare.matches(&home.to_string_lossy()));
        assert!(bare.matches(&in_scope.to_string_lossy()));
    }

    #[cfg(unix)]
    #[test]
    fn cwd_pattern_blocks_symlink_escapes_loops_and_handles_future_worktrees() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("acme").join("tree");
        let outside = dir.path().join("outside").join("secret");
        let wt1 = tree.join("wt1");
        std::fs::create_dir_all(&wt1).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let evil_link = tree.join("evil");
        symlink(&outside, &evil_link).unwrap();

        let dangling_outside = dir.path().join("outside").join("future-secret");
        let dangling_link = tree.join("dangling");
        symlink(&dangling_outside, &dangling_link).unwrap();

        let loop_a = tree.join("loop-a");
        let loop_b = tree.join("loop-b");
        symlink(&loop_b, &loop_a).unwrap();
        symlink(&loop_a, &loop_b).unwrap();

        let pat = CwdPattern::parse(&format!("{}/*", tree.display())).unwrap();
        assert!(pat.matches(&wt1.to_string_lossy()));
        // Future nonexistent worktree under `tree` still matches.
        assert!(pat.matches(&tree.join("future-wt").to_string_lossy()));
        // Symlink pointing outside is canonicalized and rejected.
        assert!(!pat.matches(&evil_link.to_string_lossy()));
        assert!(!pat.matches(&evil_link.join("nested").to_string_lossy()));
        // Traversal via a nonexistent sibling landing on the symlink is rejected too.
        assert!(!pat.matches(&tree.join("nonexistent/../evil").to_string_lossy()));
        // Dangling symlink pointing outside is resolved and rejected.
        assert!(!pat.matches(&dangling_link.to_string_lossy()));
        assert!(!pat.matches(&dangling_link.join("sub").to_string_lossy()));
        // Symlink loop exhausts MAX_HOPS and fails closed in both parse and matches.
        assert!(normalize_path(&loop_a).is_none());
        assert!(CwdPattern::parse(&loop_a.to_string_lossy()).is_err());
        assert!(!pat.matches(&loop_a.to_string_lossy()));
        assert!(!pat.matches(&loop_a.join("sub").to_string_lossy()));
        // Base dir itself and sibling prefix collision are rejected.
        assert!(!pat.matches(&tree.to_string_lossy()));
        assert!(!pat.matches(&dir.path().join("acme/tree-other/wt1").to_string_lossy()));
    }

    fn synth_cwd_glob() -> String {
        #[cfg(windows)]
        {
            r"C:\workspace\acme\app\tree\*".to_string()
        }
        #[cfg(not(windows))]
        {
            "/workspace/acme/app/tree/*".to_string()
        }
    }

    fn cwd_scope(rw: bool) -> Scope {
        let raw = synth_cwd_glob();
        Scope::Cwd {
            patterns: vec![CwdPattern::parse(&raw).unwrap()],
            raw_patterns: vec![raw],
            rw,
        }
    }

    #[tokio::test]
    async fn cwd_scope_default_denies_admin_and_unrelated_routes() {
        for rw in [false, true] {
            let scope = cwd_scope(rw);
            for (method, path) in [
                ("POST", "/api/kill"),
                ("POST", "/api/restart"),
                ("POST", "/api/spawn"),
                ("GET", "/api/notes"),
                ("GET", "/api/spawn-config"),
                ("GET", "/api/graph"),
                ("GET", "/api/edges"),
                ("GET", "/api/ws"),
                ("GET", "/api/ws/status?path=/workspace/acme"),
                ("GET", "/api/ws/repos"),
                ("GET", "/api/ws/branches?repo=acme"),
                ("GET", "/api/search?q=hello"),
                ("POST", "/api/share"),
                ("GET", "/api/shares"),
                ("DELETE", "/api/share/s123"),
                ("POST", "/api/expose"),
                ("GET", "/api/exposes"),
                ("DELETE", "/api/expose/3000"),
                ("GET", "/api/widget/list"),
                ("POST", "/api/widget/register"),
                ("POST", "/api/widget/read"),
                ("GET", "/api/schedule-summary"),
                ("POST", "/api/perf-beacon"),
                ("GET", "/api/presence"),
                ("GET", "/api/tail/nonexistent-kw"),
                ("GET", "/api/read/nonexistent-kw"),
                ("GET", "/api/status/nonexistent-kw"),
                ("GET", "/api/size/nonexistent-kw"),
                ("GET", "/api/events/nonexistent-kw"),
            ] {
                assert_eq!(
                    scoped_handle(&scope, method, path, "{}").await.status,
                    403,
                    "rw={rw} {method} {path}"
                );
            }
        }

        // Read-only cwd scope also denies write/steer routes.
        let ro = cwd_scope(false);
        for (method, path) in [
            ("POST", "/api/send"),
            ("POST", "/api/resize/1111"),
            ("POST", "/api/presence"),
        ] {
            assert_eq!(
                scoped_handle(&ro, method, path, "{}").await.status,
                403,
                "ro {method} {path}"
            );
        }
    }

    #[tokio::test]
    async fn cwd_scope_host_and_whoami_expose_minimal_safe_metadata() {
        for rw in [false, true] {
            let scope = cwd_scope(rw);
            let host_res = scoped_handle(&scope, "GET", "/api/host", "").await;
            assert_eq!(host_res.status, 200);
            let Body::Full(bytes) = host_res.body else {
                panic!("expected full body")
            };
            let host: Value = serde_json::from_slice(&bytes).unwrap();
            assert!(host["host"].is_string());
            assert!(host["platform"].is_string());
            assert!(host["arch"].is_string());
            assert_eq!(host["caps"]["send"], rw);
            assert_eq!(host["caps"]["kill"], false);
            assert_eq!(host["caps"]["spawn"], false);
            assert_eq!(host["caps"]["spawnHook"], false);
            assert_eq!(host["caps"]["provision"], false);
            // Must NOT expose host-wide resource/process totals of unrelated agents.
            assert!(host.get("resources").is_none());
            assert!(host.get("mem").is_none());
            assert!(host.get("cpus").is_none());
            assert!(host.get("loadavg").is_none());

            let whoami_res = scoped_handle(&scope, "GET", "/api/whoami", "").await;
            assert_eq!(whoami_res.status, 200);
            let Body::Full(bytes) = whoami_res.body else {
                panic!("expected full body")
            };
            let whoami: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(whoami["share"]["scope"], "cwd");
            assert_eq!(whoami["share"]["perm"], if rw { "rw" } else { "r" });
            assert_eq!(whoami["share"]["readonly"], !rw);
            assert_eq!(whoami["share"]["patterns"], json!([synth_cwd_glob()]));

            let ver_res = scoped_handle(&scope, "GET", "/api/version", "").await;
            assert_eq!(ver_res.status, 200);
            let Body::Full(bytes) = ver_res.body else {
                panic!("expected full body")
            };
            let ver: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(ver["sendTargetGuard"], true);
        }
    }

    #[tokio::test]
    async fn presence_validates_agent_pid_in_both_agent_and_cwd_scopes() {
        let _env_guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let in_dir = dir.path().join("acme").join("tree").join("wt1");
        let out_dir = dir.path().join("other").join("secret");
        std::fs::create_dir_all(&in_dir).unwrap();
        std::fs::create_dir_all(&out_dir).unwrap();
        let pids = format!(
            "{}\n{}\n",
            json!({
                "pid": 901111u32, "cli": "claude", "cwd": in_dir.to_string_lossy(),
                "status": "active", "started_at": 1_000, "agent_id": "aaaa1111bbbb"
            }),
            json!({
                "pid": 902222u32, "cli": "claude", "cwd": out_dir.to_string_lossy(),
                "status": "active", "started_at": 2_000, "agent_id": "cccc2222dddd"
            }),
        );
        std::fs::write(dir.path().join("pids.jsonl"), pids).unwrap();

        let agent_rw = Scope::Agent {
            agent_id: "aaaa1111bbbb".into(),
            rw: true,
        };
        let pat_str = format!("{}/*", dir.path().join("acme").join("tree").display());
        let cwd_rw = Scope::Cwd {
            patterns: vec![CwdPattern::parse(&pat_str).unwrap()],
            raw_patterns: vec![pat_str],
            rw: true,
        };

        // Register an unscoped viewer on the OUT-OF-SCOPE agent 902222.
        let full_res = scoped_handle(
            &Scope::Full,
            "POST",
            "/api/presence",
            r#"{"viewer":"victim","agent":902222,"cap":{"cols":110,"rows":35}}"#,
        )
        .await;
        assert_eq!(full_res.status, 204);
        let victim_cap_dir = dir.path().join("caps").join("902222");
        assert!(
            std::fs::read_dir(&victim_cap_dir).unwrap().next().is_some(),
            "expected unscoped viewer cap file for 902222"
        );

        for scope in [&agent_rw, &cwd_rw] {
            // Missing or empty viewer is rejected.
            let no_viewer =
                scoped_handle(scope, "POST", "/api/presence", r#"{"agent":901111}"#).await;
            assert_eq!(no_viewer.status, 400);
            // Out-of-scope pid is rejected.
            let bad = scoped_handle(
                scope,
                "POST",
                "/api/presence",
                r#"{"viewer":"alice","agent":902222}"#,
            )
            .await;
            assert_eq!(bad.status, 403);
            // Overflowing u64 that would truncate to in-scope pid is rejected.
            let overflow_pid = (1u64 << 32) + 901111u64;
            let ovf = scoped_handle(
                scope,
                "POST",
                "/api/presence",
                &format!(r#"{{"viewer":"alice","agent":{overflow_pid}}}"#),
            )
            .await;
            assert_eq!(ovf.status, 403);
            // Scoped viewer using the SAME viewer name ("victim") cannot clear
            // or overwrite the unscoped viewer's entry or withdraw its cap on 902222.
            let hijack_clear = scoped_handle(
                scope,
                "POST",
                "/api/presence",
                r#"{"viewer":"victim","agent":null}"#,
            )
            .await;
            assert_eq!(hijack_clear.status, 204);
            let hijack_switch = scoped_handle(
                scope,
                "POST",
                "/api/presence",
                r#"{"viewer":"victim","agent":901111,"cap":{"cols":80,"rows":24}}"#,
            )
            .await;
            assert_eq!(hijack_switch.status, 204);

            let entries = crate::serve::nego::presence_get().await;
            let rows = entries.as_array().unwrap();
            assert!(
                rows.iter()
                    .any(|e| e["viewer"] == "victim" && e["agent"] == "902222"),
                "unscoped victim presence entry was hijacked: {rows:?}"
            );
            assert!(
                std::fs::read_dir(&victim_cap_dir).unwrap().next().is_some(),
                "unscoped victim cap on out-of-scope agent 902222 was withdrawn"
            );
            let expected_ns = namespace_viewer(scope, "victim");
            assert_ne!(expected_ns, "victim");
            assert!(expected_ns.chars().count() <= 64);
            assert!(
                rows.iter()
                    .any(|e| e["viewer"] == expected_ns && e["agent"] == "901111"),
                "namespaced scoped presence entry missing: {rows:?}"
            );

            // Clearing presence with null agent clears only the namespaced entry.
            let clear = scoped_handle(
                scope,
                "POST",
                "/api/presence",
                r#"{"viewer":"victim","agent":null}"#,
            )
            .await;
            assert_eq!(clear.status, 204);
            let after_clear = crate::serve::nego::presence_get().await;
            let rows_after = after_clear.as_array().unwrap();
            assert!(
                rows_after
                    .iter()
                    .any(|e| e["viewer"] == "victim" && e["agent"] == "902222"),
                "clearing scoped viewer removed unscoped victim: {rows_after:?}"
            );
            assert!(
                !rows_after.iter().any(|e| e["viewer"] == expected_ns),
                "clearing scoped viewer did not remove its namespaced entry"
            );
        }

        // Long viewer names stay <= 64 chars while preserving the full scope prefix.
        let long_name = "v".repeat(120);
        for scope in [&agent_rw, &cwd_rw] {
            let ns = namespace_viewer(scope, &long_name);
            assert!(ns.chars().count() <= 64, "{ns}");
            let prefix = scope_viewer_namespace(scope).unwrap();
            assert!(ns.starts_with(&prefix), "{ns} missing prefix {prefix}");
        }

        // Clean up unscoped viewer from global STATE.
        let _ = scoped_handle(
            &Scope::Full,
            "POST",
            "/api/presence",
            r#"{"viewer":"victim","agent":null}"#,
        )
        .await;

        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }
}
