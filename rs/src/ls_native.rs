//! Native `ay ls --json` — the machine path orchestrators poll.
//!
//! The TS `cmdLs` (ts/subcommands.ts) pays a Bun bundle load, a YAML parse of
//! the shared CLI defaults and an xterm-headless replay of every live agent's
//! log tail on each call. Scripts that map a cwd to its agent poll this path
//! several times a second, so it is reimplemented here and answered without
//! starting Bun at all.
//!
//! Output parity with the TS path is the contract: the same records, merged
//! from the same files in the same order, with the same `workdir*`, `state`
//! and `question` fields derived by the same rules (`listRecords`,
//! `withWorkDirs`, `deriveLiveStatus`, `deriveLiveState` in
//! ts/subcommands.ts), printed as `JSON.stringify(rows, null, 2)`.
//!
//! Anything this module does not reproduce exactly — human table output,
//! `--watch`, `--hosts`, `--waitFor`, `--all-remotes`, a keyword naming a
//! remote, an unfamiliar flag spelling, or a live stream-mode agent (whose
//! state comes from its event file) — returns `None`, and the caller falls
//! back to the TS implementation.

use std::collections::HashMap;
use std::fmt;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::de::{Deserializer, MapAccess, Visitor};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Quiet this long ⇒ `idle` (ts/subcommands.ts IDLE_THRESHOLD_MS).
const IDLE_THRESHOLD_MS: f64 = 60_000.0;
/// Default for `stuck` (ts/subcommands.ts STUCK_THRESHOLD_MS).
const STUCK_THRESHOLD_MS_DEFAULT: f64 = 300_000.0;
/// Log tail rendered for the screen checks (readLogTailBytes).
const TAIL_BYTES: u64 = 32 * 1024;
/// Rendered lines kept for the screen checks (renderLogTailLines(_, 40)).
const TAIL_LINES: usize = 40;
/// Reachability confirm window + poll gap (UNREACHABLE_CONFIRM_DISPLAY_MS / UNREACHABLE_POLL_MS).
const UNREACHABLE_CONFIRM_MS: u64 = 150;
const UNREACHABLE_POLL_MS: u64 = 100;

// ── ordered JSON object ──────────────────────────────────────────────────────

/// A JSON value whose objects keep JS key order at every depth (serde_json's
/// `Map` sorts keys unless the crate-wide `preserve_order` feature is on).
/// Only used to print nested values (e.g. `permissions`) exactly as read.
#[derive(Debug, Clone, PartialEq)]
pub enum OVal {
    Prim(Value),
    Arr(Vec<OVal>),
    Map(Vec<(String, OVal)>),
}

impl OVal {
    fn to_value(&self) -> Value {
        match self {
            OVal::Prim(v) => v.clone(),
            OVal::Arr(a) => Value::Array(a.iter().map(OVal::to_value).collect()),
            OVal::Map(m) => {
                Value::Object(m.iter().map(|(k, v)| (k.clone(), v.to_value())).collect())
            }
        }
    }
    fn from_value(v: &Value) -> OVal {
        match v {
            Value::Array(a) => OVal::Arr(a.iter().map(OVal::from_value).collect()),
            Value::Object(m) => OVal::Map(
                m.iter()
                    .map(|(k, v)| (k.clone(), OVal::from_value(v)))
                    .collect(),
            ),
            p => OVal::Prim(p.clone()),
        }
    }
}

/// JS object semantics for a key list: a re-set key keeps its slot, last value wins.
fn set_entry(m: &mut Vec<(String, OVal)>, k: String, v: OVal) {
    match m.iter_mut().find(|(key, _)| *key == k) {
        Some(slot) => slot.1 = v,
        None => m.push((k, v)),
    }
}

impl Serialize for OVal {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            OVal::Prim(v) => v.serialize(s),
            OVal::Arr(a) => a.serialize(s),
            OVal::Map(m) => {
                let mut map = s.serialize_map(Some(m.len()))?;
                for (k, v) in m {
                    map.serialize_entry(k, v)?;
                }
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for OVal {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = OVal;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_bool<E>(self, b: bool) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::Bool(b)))
            }
            fn visit_i64<E>(self, n: i64) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::from(n)))
            }
            fn visit_u64<E>(self, n: u64) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::from(n)))
            }
            fn visit_f64<E>(self, n: f64) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::from(n)))
            }
            fn visit_str<E>(self, s: &str) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::String(s.to_string())))
            }
            fn visit_string<E>(self, s: String) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::String(s)))
            }
            fn visit_unit<E>(self) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::Null))
            }
            fn visit_none<E>(self) -> Result<OVal, E> {
                Ok(OVal::Prim(Value::Null))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut a: A) -> Result<OVal, A::Error> {
                let mut out = vec![];
                while let Some(v) = a.next_element::<OVal>()? {
                    out.push(v);
                }
                Ok(OVal::Arr(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<OVal, A::Error> {
                let mut m = vec![];
                while let Some((k, v)) = a.next_entry::<String, OVal>()? {
                    set_entry(&mut m, k, v);
                }
                Ok(OVal::Map(m))
            }
        }
        d.deserialize_any(V)
    }
}

/// A JSON object that keeps key order the way a JS object does: a re-set key
/// keeps its slot, a new key goes to the end. `{...a, ...b}` is `merge`.
/// Each entry carries a `Value` for reading and an `OVal` for printing.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Obj(pub Vec<(String, Value, OVal)>);

impl Obj {
    pub fn get(&self, k: &str) -> Option<&Value> {
        self.0
            .iter()
            .find(|(key, _, _)| key == k)
            .map(|(_, v, _)| v)
    }
    pub fn set(&mut self, k: &str, v: Value) {
        let o = OVal::from_value(&v);
        self.set_both(k, v, o);
    }
    fn set_both(&mut self, k: &str, v: Value, o: OVal) {
        match self.0.iter_mut().find(|(key, _, _)| key == k) {
            Some(slot) => {
                slot.1 = v;
                slot.2 = o;
            }
            None => self.0.push((k.to_string(), v, o)),
        }
    }
    /// The value of `k` as read, nested key order intact.
    fn get_ordered(&self, k: &str) -> Option<(Value, OVal)> {
        self.0
            .iter()
            .find(|(key, _, _)| key == k)
            .map(|(_, v, o)| (v.clone(), o.clone()))
    }
    pub fn merge(&mut self, other: &Obj) {
        for (k, v, o) in &other.0 {
            self.set_both(k, v.clone(), o.clone());
        }
    }
    fn str(&self, k: &str) -> Option<&str> {
        self.get(k).and_then(Value::as_str)
    }
    fn num(&self, k: &str) -> Option<f64> {
        self.get(k).and_then(Value::as_f64)
    }
    /// JS truthiness of a field.
    fn truthy(&self, k: &str) -> bool {
        match self.get(k) {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        }
    }
    /// A non-empty string field (`if (!r.log_file)` in TS).
    fn nonempty_str(&self, k: &str) -> Option<&str> {
        self.str(k).filter(|s| !s.is_empty())
    }
}

impl Serialize for Obj {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut m = s.serialize_map(Some(self.0.len()))?;
        for (k, _, o) in &self.0 {
            m.serialize_entry(k, o)?;
        }
        m.end()
    }
}

impl<'de> Deserialize<'de> for Obj {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Obj;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Obj, A::Error> {
                let mut o = Obj::default();
                while let Some((k, v)) = a.next_entry::<String, OVal>()? {
                    // a duplicate key keeps its first slot, last value wins (JSON.parse)
                    o.set_both(&k, v.to_value(), v);
                }
                Ok(o)
            }
        }
        d.deserialize_map(V)
    }
}

// ── args ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Default, Clone, PartialEq)]
pub struct LsArgs {
    pub all: bool,
    pub active: bool,
    pub cwd: Option<String>,
    pub keyword: Option<String>,
}

/// yargs-parser's number test: a positional matching it reaches TS as a number.
fn yargs_numeric(s: &str) -> bool {
    static RE: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"^(?:0x[0-9a-fA-F]+|-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?)$").unwrap()
    });
    RE.is_match(s)
}

/// Parse the args after `ls`/`list`. `Some` only for invocations whose TS
/// result this module reproduces exactly: `--json` on, local rows, and only
/// flag spellings parsed identically here. Everything else → `None` (TS).
pub fn parse_args(args: &[String]) -> Option<LsArgs> {
    let mut out = LsArgs::default();
    let mut json = false;
    let mut i = 0;
    let mut positionals: Vec<&str> = vec![];
    while i < args.len() {
        let a = args[i].as_str();
        i += 1;
        if let Some(flag) = a.strip_prefix("--") {
            let (name, inline) = match flag.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (flag, None),
            };
            let as_bool = |v: Option<&str>| match v {
                None | Some("true") => Some(true),
                Some("false") => Some(false),
                _ => None,
            };
            match name {
                "json" => json = as_bool(inline)?,
                "all" => out.all = as_bool(inline)?,
                "active" => out.active = as_bool(inline)?,
                // The --json path is local-only either way.
                "local" | "latest" => {
                    as_bool(inline)?;
                }
                "cwd" => {
                    if out.cwd.is_some() {
                        return None; // yargs makes it an array
                    }
                    let v = match inline {
                        Some(v) => v.to_string(),
                        None => {
                            let v = args.get(i)?;
                            if v.starts_with('-') {
                                return None;
                            }
                            i += 1;
                            v.clone()
                        }
                    };
                    if v.is_empty() {
                        return None;
                    }
                    out.cwd = Some(v);
                }
                _ => return None, // --watch, --hosts, --waitFor, --all-remotes, --help, `--`, …
            }
        } else if a.starts_with('-') {
            return None; // -w, -h, negative numbers, …
        } else {
            positionals.push(a);
        }
    }
    if !json {
        return None;
    }
    for p in &positionals {
        // `--json true` hands yargs the boolean's value, not a keyword.
        if *p == "true" || *p == "false" {
            return None;
        }
    }
    if let Some(&kw) = positionals.first() {
        // A positional yargs turns into a number round-trips through String()
        // unchanged only when it is a plain, safe-range decimal integer.
        if yargs_numeric(kw) {
            let plain = kw.bytes().all(|b| b.is_ascii_digit())
                && (kw == "0" || !kw.starts_with('0'))
                && kw.len() <= 15;
            if !plain {
                return None;
            }
        }
        if kw.is_empty() {
            return None;
        }
        out.keyword = Some(kw.to_string());
    }
    Some(out)
}

/// Whether a keyword makes TS list a REMOTE instead (resolveRemoteSpec):
/// share links, `token@host:port`, or a saved alias (`alias[:kw]`).
fn keyword_names_remote(kw: &str, home: &Path) -> bool {
    if kw.starts_with("webrtc://") || kw.contains("://") || kw.contains('@') {
        return true;
    }
    let alias = kw.split(':').next().unwrap_or(kw);
    let Ok(raw) = std::fs::read_to_string(home.join("remotes.yaml")) else {
        return false;
    };
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(&raw) else {
        return true; // TS would throw on it; let TS report that
    };
    let Some(cfg) = doc.get("remotes").and_then(|r| r.get(alias)) else {
        return false;
    };
    cfg.get("url").is_some_and(|v| v.is_string()) && cfg.get("token").is_some_and(|v| v.is_string())
}

// ── paths (node's path.resolve / path.relative, lexically) ───────────────────

fn resolve_path(p: &str, cwd: &Path) -> PathBuf {
    let joined = if Path::new(p).is_absolute() {
        PathBuf::from(p)
    } else {
        cwd.join(p)
    };
    let mut out = PathBuf::from("/");
    for c in joined.components() {
        match c {
            Component::Prefix(p) => out = PathBuf::from(p.as_os_str()),
            Component::RootDir => out.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
        }
    }
    out
}

/// ts/workDir.ts isWithin: `path.relative(parent, child)` is "" or a plain
/// descent (not `..`-prefixed — which also excludes a child named `..x`).
fn is_within(child: &str, parent: &str, cwd: &Path) -> bool {
    let c = resolve_path(child, cwd);
    let p = resolve_path(parent, cwd);
    let Ok(rest) = c.strip_prefix(&p) else {
        return false;
    };
    match rest.components().next() {
        None => true,
        Some(first) => !first.as_os_str().to_string_lossy().starts_with(".."),
    }
}

// ── record loading (listRecords) ─────────────────────────────────────────────

fn read_lines(file: &Path) -> Option<String> {
    std::fs::read_to_string(file).ok()
}

fn pid_key(v: Option<&Value>) -> Option<u64> {
    match v {
        Some(Value::Number(n)) => n.as_f64().map(f64::to_bits),
        _ => None,
    }
}

/// ts/globalPidIndex.ts readGlobalPidsRaw: last line per pid wins (merged).
fn read_global(file: &Path) -> Vec<Obj> {
    let Some(raw) = read_lines(file) else {
        return vec![];
    };
    let mut order: Vec<u64> = vec![];
    let mut map: HashMap<u64, Obj> = HashMap::new();
    for line in raw.split('\n') {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(doc) = serde_json::from_str::<Obj>(t) else {
            continue;
        };
        let Some(k) = pid_key(doc.get("pid")) else {
            continue;
        };
        match map.get_mut(&k) {
            Some(prev) => prev.merge(&doc),
            None => {
                order.push(k);
                map.insert(k, doc);
            }
        }
    }
    order.into_iter().filter_map(|k| map.remove(&k)).collect()
}

/// readGlobalPids: an older Rust rewrite drops `mode`; the session's event file
/// still says it was a stream-mode agent.
fn infer_mode(r: &mut Obj) {
    if !matches!(r.get("mode"), None | Some(Value::Null)) {
        return;
    }
    let (Some(cwd), Some(started), Some(pid)) = (r.str("cwd"), r.num("started_at"), r.get("pid"))
    else {
        return;
    };
    let events = Path::new(cwd)
        .join(".agent-yes")
        .join(format!("{}.events.jsonl", js_number(pid)));
    if let Ok(meta) = std::fs::metadata(&events) {
        if meta.is_file() && mtime_ms(&meta).is_some_and(|m| m >= started - 1000.0) {
            r.set("mode", Value::String("stream".into()));
        }
    }
}

/// readLocalTsPids: the per-cwd TS PidStore (`_id`-keyed, `$$deleted`
/// tombstones), mapped onto the global record shape.
fn read_local_ts(cwd: &Path) -> Vec<Obj> {
    let Some(raw) = read_lines(&cwd.join(".agent-yes").join("pid-records.jsonl")) else {
        return vec![];
    };
    let mut order: Vec<String> = vec![];
    let mut docs: HashMap<String, Obj> = HashMap::new();
    for line in raw.split('\n') {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(doc) = serde_json::from_str::<Obj>(t) else {
            continue;
        };
        if !doc.truthy("_id") {
            continue;
        }
        let id = match doc.get("_id") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => continue,
        };
        if doc.truthy("$$deleted") {
            docs.remove(&id);
            order.retain(|o| o != &id);
            continue;
        }
        match docs.get_mut(&id) {
            Some(prev) => prev.merge(&doc),
            None => {
                order.push(id.clone());
                docs.insert(id, doc);
            }
        }
    }
    // `d.src ?? fallback`; with no fallback a missing key stays missing.
    let copy = |o: &mut Obj, d: &Obj, dst: &str, src: &str, fallback: Option<Value>| match (
        d.get_ordered(src),
        fallback,
    ) {
        (Some((v, _)), Some(f)) if v.is_null() => o.set(dst, f),
        (Some((v, ov)), _) => o.set_both(dst, v, ov),
        (None, Some(f)) => o.set(dst, f),
        (None, None) => {}
    };
    order
        .into_iter()
        .filter_map(|id| docs.remove(&id))
        .filter_map(|d| {
            // A doc without a numeric pid can't be merged or listed meaningfully.
            pid_key(d.get("pid"))?;
            let mut o = Obj::default();
            let null = || Some(Value::Null);
            copy(&mut o, &d, "pid", "pid", None);
            copy(&mut o, &d, "cli", "cli", None);
            copy(&mut o, &d, "prompt", "prompt", null());
            copy(&mut o, &d, "cwd", "cwd", None);
            copy(&mut o, &d, "log_file", "logFile", null());
            copy(&mut o, &d, "fifo_file", "fifoFile", null());
            copy(
                &mut o,
                &d,
                "status",
                "status",
                Some(Value::String("active".into())),
            );
            copy(&mut o, &d, "exit_code", "exitCode", null());
            copy(&mut o, &d, "exit_reason", "exitReason", null());
            copy(&mut o, &d, "started_at", "startedAt", Some(Value::from(0)));
            copy(&mut o, &d, "title", "title", null());
            Some(o)
        })
        .collect()
}

/// mergeRecords: by pid, later buckets win (`{...prev, ...r}`).
fn merge_records(buckets: Vec<Vec<Obj>>) -> Vec<Obj> {
    let mut order: Vec<u64> = vec![];
    let mut map: HashMap<u64, Obj> = HashMap::new();
    for bucket in buckets {
        for r in bucket {
            let Some(k) = pid_key(r.get("pid")) else {
                continue;
            };
            match map.get_mut(&k) {
                Some(prev) => prev.merge(&r),
                None => {
                    order.push(k);
                    map.insert(k, r);
                }
            }
        }
    }
    order.into_iter().filter_map(|k| map.remove(&k)).collect()
}

/// ts/workDir.ts resolveWorkDir (+ the exited branch of withWorkDirs).
fn stamp_workdir(r: &mut Obj, home: &Path, cwd: &Path) {
    let spawn = |r: &mut Obj| {
        // `workdir: r.cwd` — an absent cwd stays absent (JSON drops undefined).
        if let Some((v, o)) = r.get_ordered("cwd") {
            r.set_both("workdir", v, o);
        }
        r.set("workdir_source", Value::String("spawn".into()));
        r.set("workdir_at", Value::Null);
    };
    if r.str("status") == Some("exited") {
        return spawn(r);
    }
    let sample = pid_num(r).and_then(|pid| {
        let raw = std::fs::read_to_string(home.join("workdir").join(format!("{pid}.json"))).ok()?;
        serde_json::from_str::<Value>(&raw).ok()
    });
    let picked = sample.as_ref().and_then(|j| {
        let w = j.get("workdir")?.as_str()?;
        let at = j.get("at").filter(|v| v.is_number())?;
        let id = r.nonempty_str("agent_id")?;
        if j.get("agent_id").and_then(Value::as_str) != Some(id) {
            return None;
        }
        if w.is_empty() {
            return None;
        }
        let rc = r.str("cwd").unwrap_or("");
        if is_within(rc, w, cwd) {
            return None;
        }
        if !Path::new(w).is_dir() {
            return None;
        }
        Some((w.to_string(), at.clone()))
    });
    match picked {
        Some((w, at)) => {
            r.set("workdir", Value::String(w));
            r.set("workdir_source", Value::String("observed".into()));
            r.set("workdir_at", at);
        }
        None => spawn(r),
    }
}

/// ts/subcommands.ts matchKeyword.
fn match_keyword(r: &Obj, keyword: &str, cwd: &Path) -> bool {
    if keyword.is_empty() {
        return true;
    }
    let kw = keyword.to_lowercase();
    let agent_id_prefix = || {
        r.nonempty_str("agent_id")
            .is_some_and(|id| id.to_lowercase().starts_with(&kw))
    };
    if keyword.bytes().all(|b| b.is_ascii_digit()) {
        if r.num("pid") == keyword.parse::<f64>().ok() {
            return true;
        }
        return agent_id_prefix();
    }
    let id_shaped =
        (12..=32).contains(&keyword.len()) && keyword.bytes().all(|b| b.is_ascii_hexdigit());
    if id_shaped {
        return agent_id_prefix();
    }
    if kw == "." || kw == "./" {
        let here = resolve_path(".", cwd);
        let rc = r.str("cwd").unwrap_or("");
        return resolve_path(rc, cwd) == here
            || r.nonempty_str("workdir")
                .is_some_and(|w| resolve_path(w, cwd) == here);
    }
    let has = |k: &str| {
        r.nonempty_str(k)
            .is_some_and(|v| v.to_lowercase().contains(&kw))
    };
    if r.str("cwd").is_some_and(|c| c.to_lowercase().contains(&kw)) {
        return true;
    }
    if has("workdir") {
        return true;
    }
    if r.str("cli").is_some_and(|c| c.to_lowercase() == kw) {
        return true;
    }
    if has("prompt") {
        return true;
    }
    agent_id_prefix()
}

// ── live state (deriveLiveStatus / deriveLiveState) ──────────────────────────

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn mtime_ms(meta: &std::fs::Metadata) -> Option<f64> {
    let d = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(d.as_secs_f64() * 1000.0)
}

fn pid_num(r: &Obj) -> Option<i64> {
    let f = r.num("pid")?;
    (f.fract() == 0.0).then_some(f as i64)
}

/// `String(n)` for a JSON number (integers print without a fraction).
fn js_number(v: &Value) -> String {
    match v.as_f64() {
        Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i64),
        _ => v.to_string(),
    }
}

/// isPidAlive: `process.kill(pid, 0)` — EPERM counts as dead there too.
fn pid_alive(r: &Obj) -> bool {
    let Some(pid) = pid_num(r) else {
        return false;
    };
    #[cfg(unix)]
    {
        // pid 0 / negative signal a process group; node throws on non-positive-ish
        // edge cases differently, but a registry pid is always a real positive pid.
        if pid <= 0 || pid > i32::MAX as i64 {
            return false;
        }
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        pid > 0 && pid <= u32::MAX as i64 && crate::pid_store::is_process_alive(pid as u32)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Base {
    Exited,
    Active,
    Idle,
}

/// The per-CLI `(needsInput, working)` patterns, from the SAME shipped
/// default.config.yaml TS's cliDefaults() parses (no user overrides there).
fn cli_patterns(cli: &str) -> Option<&'static (Vec<Regex>, Vec<Regex>)> {
    use crate::config_loader::{compile_regex_list, ConfigFile};
    type Pats = HashMap<String, (Vec<Regex>, Vec<Regex>)>;
    static PATS: once_cell::sync::Lazy<Pats> = once_cell::sync::Lazy::new(|| {
        let cfg: ConfigFile =
            serde_yaml::from_str(include_str!("../default.config.yaml")).unwrap_or_default();
        cfg.clis
            .into_iter()
            .map(|(name, raw)| {
                let ni = compile_regex_list(raw.needs_input).unwrap_or_default();
                let wk = compile_regex_list(raw.working).unwrap_or_default();
                (name, (ni, wk))
            })
            .collect()
    });
    PATS.get(cli)
}

/// renderLogTailLines(log, 40): the last 32 KB through a 200x50 terminal, the
/// rendered buffer (scrollback + screen, or the alt screen) with trailing
/// blank lines dropped, last 40 lines. `None` on a read error or empty log.
/// `size` is the length the caller stat'ed: the window ends there even if the
/// log grew since, so the render matches the cache key it is stored under.
pub fn render_tail_lines(log_file: &str, size: u64) -> Option<Vec<String>> {
    let mut f = std::fs::File::open(log_file).ok()?;
    if size == 0 {
        return None;
    }
    let start = size.saturating_sub(TAIL_BYTES);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity((size - start) as usize);
    f.take(size - start).read_to_end(&mut buf).ok()?;
    Some(render_lines(&buf))
}

pub fn render_lines(buf: &[u8]) -> Vec<String> {
    let mut vt = crate::vterm::VTermProxy::new(50, 200);
    vt.process(buf);
    let rendered = if vt.alternate_screen() {
        vt.contents()
    } else {
        vt.dump_scrollback()
    };
    let mut lines: Vec<String> = rendered
        .split('\n')
        .map(|l| l.trim_end().to_string())
        .collect();
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    if lines.len() > TAIL_LINES {
        lines.drain(..lines.len() - TAIL_LINES);
    }
    // TS joins the window and splits it again: an empty render is [""].
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

/// The FIFO a send would open (probeStdinReachable): the record's, else the
/// conventional `<home>/fifo/<pid>.stdin`.
fn fifo_path(r: &Obj, home: &Path) -> Option<PathBuf> {
    match r.get("fifo_file") {
        Some(Value::String(s)) => Some(PathBuf::from(s)),
        None | Some(Value::Null) => {
            pid_num(r).map(|p| home.join("fifo").join(format!("{p}.stdin")))
        }
        Some(_) => None,
    }
}

/// probeStdinReachable → true only for "unreachable" (ENXIO / ENOENT).
#[cfg(unix)]
fn fifo_unreachable(path: &Path) -> bool {
    use std::os::unix::fs::OpenOptionsExt;
    match std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    {
        Ok(_) => false,
        Err(e) => matches!(e.raw_os_error(), Some(libc::ENXIO) | Some(libc::ENOENT)),
    }
}
#[cfg(not(unix))]
fn fifo_unreachable(_: &Path) -> bool {
    false // TS returns "unknown" on Windows
}

fn stuck_threshold_ms() -> f64 {
    std::env::var("AGENT_YES_STUCK_MS")
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(STUCK_THRESHOLD_MS_DEFAULT)
}

struct Row {
    rec: Obj,
    base: Base,
    log_mtime: Option<f64>,
    /// Gated in for the reachability probe and unreachable on the first look.
    probe: Option<PathBuf>,
}

/// Fill `state` / `question` for every row, exactly as deriveLiveState does.
/// `None` when a live stream-mode row needs the TS event-file reader.
fn derive_states(rows: Vec<Obj>, home: &Path) -> Option<Vec<Obj>> {
    let now = now_ms();
    let mut work: Vec<Row> = Vec::with_capacity(rows.len());
    for rec in rows {
        let exited = rec.str("status") == Some("exited") || !pid_alive(&rec);
        if !exited && rec.str("mode") == Some("stream") {
            return None;
        }
        let log = rec.nonempty_str("log_file");
        let log_mtime = log
            .and_then(|l| std::fs::metadata(l).ok())
            .and_then(|m| mtime_ms(&m));
        let base = if exited {
            Base::Exited
        } else if log.is_none() {
            Base::Active
        } else {
            match log_mtime {
                Some(m) if now - m > IDLE_THRESHOLD_MS => Base::Idle,
                _ => Base::Active,
            }
        };
        // reachabilityProbeApplies: past the grace period AND quiet (or no log).
        let applies = base != Base::Exited
            && rec
                .num("started_at")
                .is_some_and(|s| now - s > IDLE_THRESHOLD_MS)
            && (base == Base::Idle || log.is_none());
        let probe = if applies {
            fifo_path(&rec, home).filter(|p| fifo_unreachable(p))
        } else {
            None
        };
        work.push(Row {
            rec,
            base,
            log_mtime,
            probe,
        });
    }

    // confirmStdinUnreachable: an unreachable row must STAY unreachable across
    // the confirm window. TS waits per row in parallel; one shared wait here.
    if work.iter().any(|w| w.probe.is_some()) {
        let deadline = Instant::now() + Duration::from_millis(UNREACHABLE_CONFIRM_MS);
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(UNREACHABLE_POLL_MS));
            for w in work.iter_mut() {
                if let Some(p) = &w.probe {
                    if !fifo_unreachable(p) {
                        w.probe = None;
                    }
                }
            }
        }
    }

    let stuck_ms = stuck_threshold_ms();
    let mut cache = RenderCache::new(home);
    let mut out = Vec::with_capacity(work.len());
    for w in work {
        let Row {
            mut rec,
            base,
            log_mtime,
            probe,
        } = w;
        let (state, question): (&str, Value) = if base == Base::Exited {
            ("stopped", Value::Null)
        } else if probe.is_some() {
            ("unreachable", Value::Null)
        } else if rec.truthy("unresponsive") {
            ("stuck", Value::Null)
        } else {
            screen_state(&rec, base, log_mtime, now, stuck_ms, &mut cache)
        };
        rec.set("state", Value::String(state.into()));
        rec.set("question", question);
        out.push(rec);
    }
    cache.save();
    Some(out)
}

/// Cross-run cache of rendered log tails, keyed by (path, size, mtime) — the
/// same idea as TS's `ls-render.json` (enableRenderDiskCache): most agents are
/// idle between two polls, so their tails need no replay. Only this run's
/// entries are written back, so entries of changed or gone logs drop out.
struct RenderCache {
    file: PathBuf,
    old: Option<HashMap<String, Value>>,
    used: serde_json::Map<String, Value>,
    dirty: bool,
}

impl RenderCache {
    fn new(home: &Path) -> Self {
        Self {
            file: home.join("cache").join("ls-native-render.json"),
            old: None,
            used: serde_json::Map::new(),
            dirty: false,
        }
    }

    fn lines(&mut self, log: &str) -> Option<Vec<String>> {
        let meta = std::fs::metadata(log).ok()?;
        let size = meta.len();
        let mtime_ns = meta
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos()
            .to_string();
        let file = &self.file;
        let old = self.old.get_or_insert_with(|| {
            std::fs::read_to_string(file)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        });
        let hit = old.get(log).and_then(|e| {
            // A render from another build may differ: only reuse our own.
            if e.get("v")?.as_str()? != env!("CARGO_PKG_VERSION")
                || e.get("size")?.as_u64()? != size
                || e.get("mtime_ns")?.as_str()? != mtime_ns
            {
                return None;
            }
            serde_json::from_value::<Vec<String>>(e.get("lines")?.clone()).ok()
        });
        let lines = match hit {
            Some(l) => l,
            None => {
                // A failed read is not remembered: the next run retries.
                let l = render_tail_lines(log, size)?;
                self.dirty = true;
                l
            }
        };
        self.used.insert(
            log.to_string(),
            serde_json::json!({
                "v": env!("CARGO_PKG_VERSION"),
                "size": size,
                "mtime_ns": mtime_ns,
                "lines": lines,
            }),
        );
        Some(lines)
    }

    fn save(&self) {
        let shrank = self
            .old
            .as_ref()
            .is_some_and(|o| o.len() != self.used.len());
        if !self.dirty && !shrank {
            return;
        }
        let res = (|| -> std::io::Result<()> {
            let dir = self.file.parent().unwrap_or(Path::new("."));
            std::fs::create_dir_all(dir)?;
            let tmp = self
                .file
                .with_extension(format!("json.{}.tmp", std::process::id()));
            let mut f = {
                let mut o = std::fs::OpenOptions::new();
                o.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    o.mode(0o600);
                }
                o.open(&tmp)?
            };
            f.write_all(
                serde_json::to_string(&self.used)
                    .unwrap_or_default()
                    .as_bytes(),
            )?;
            drop(f);
            std::fs::rename(&tmp, &self.file)
        })();
        // A cache: losing it only costs the next run a replay.
        let _ = res;
    }
}

/// The log-tail half of deriveLiveState: needs_input, then stuck, else base.
fn screen_state(
    rec: &Obj,
    base: Base,
    log_mtime: Option<f64>,
    now: f64,
    stuck_ms: f64,
    cache: &mut RenderCache,
) -> (&'static str, Value) {
    let base_str = if base == Base::Idle { "idle" } else { "active" };
    let Some(log) = rec.nonempty_str("log_file") else {
        return (base_str, Value::Null);
    };
    let Some((ni, working)) = rec.str("cli").and_then(cli_patterns) else {
        return (base_str, Value::Null);
    };
    let mut lines: Option<Option<Vec<String>>> = None;
    let mut screen = || lines.get_or_insert_with(|| cache.lines(log)).clone();
    if !ni.is_empty() {
        if let Some(l) = screen() {
            if let Some(q) = crate::needs_input::classify_needs_input(&l, ni, working) {
                return ("needs_input", Value::String(q));
            }
        }
    }
    if base == Base::Idle && !working.is_empty() && log_mtime.is_some_and(|m| now - m >= stuck_ms) {
        if let Some(l) = screen() {
            if crate::needs_input::is_working_screen(&l, working) {
                return ("stuck", Value::Null);
            }
        }
    }
    (base_str, Value::Null)
}

// ── entry point ──────────────────────────────────────────────────────────────

fn home_dir_path(cwd: &Path) -> Option<PathBuf> {
    match std::env::var("AGENT_YES_HOME") {
        Ok(h) => Some(resolve_path(&h, cwd)),
        Err(_) => dirs::home_dir().map(|h| h.join(".agent-yes")),
    }
}

/// Compute the `ay ls --json` rows, or `None` when TS must answer instead.
pub fn list_json(args: &LsArgs, cwd: &Path, home: &Path) -> Option<Vec<Obj>> {
    if let Some(kw) = &args.keyword {
        if keyword_names_remote(kw, home) {
            return None;
        }
    }
    let scope = args.cwd.as_deref().map(|c| resolve_path(c, cwd));
    let local = read_local_ts(cwd);
    let scope_local = scope.as_deref().map(read_local_ts).unwrap_or_default();
    let mut global = read_global(&home.join("pids.jsonl"));
    for r in global.iter_mut() {
        infer_mode(r);
    }
    let mut records = merge_records(vec![local, scope_local, global]);
    if !args.all {
        records.retain(|r| r.str("status") != Some("exited"));
    }
    if args.active {
        records.retain(pid_alive);
    }
    for r in records.iter_mut() {
        stamp_workdir(r, home, cwd);
    }
    if let Some(scope) = &scope {
        let s = scope.to_string_lossy();
        records.retain(|r| {
            is_within(r.str("cwd").unwrap_or(""), &s, cwd)
                || r.nonempty_str("workdir")
                    .is_some_and(|w| is_within(w, &s, cwd))
        });
    }
    if let Some(kw) = &args.keyword {
        records.retain(|r| match_keyword(r, kw, cwd));
    }
    // newest first; stable like Array.prototype.sort
    records.sort_by(|a, b| {
        let (x, y) = (a.num("started_at"), b.num("started_at"));
        match (x, y) {
            (Some(x), Some(y)) => y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal),
            _ => std::cmp::Ordering::Equal,
        }
    });
    derive_states(records, home)
}

/// `JSON.stringify(rows, null, 2) + "\n"`.
pub fn to_json(rows: &[Obj]) -> String {
    let mut s = serde_json::to_string_pretty(rows).unwrap_or_else(|_| "[]".into());
    s.push('\n');
    s
}

/// Handle `ay ls …` natively. `Some(exit_code)` when answered, `None` to
/// fall back to the TS implementation (nothing has been written then).
pub fn try_run(args: &[String]) -> Option<i32> {
    if std::env::var_os("AGENT_YES_NO_NATIVE_LS").is_some() {
        return None;
    }
    let parsed = parse_args(args)?;
    let cwd = std::env::current_dir().ok()?;
    let home = home_dir_path(&cwd)?;
    let rows = list_json(&parsed, &cwd, &home)?;
    let out = to_json(&rows);
    let mut stdout = std::io::stdout().lock();
    // A closed pipe (`| head`) is the reader's choice, not an error worth a panic.
    let _ = stdout.write_all(out.as_bytes());
    let _ = stdout.flush();
    Some(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn args_accept_the_json_query_path() {
        let a = parse_args(&s(&["--json"])).unwrap();
        assert_eq!(a, LsArgs::default());
        let a = parse_args(&s(&["repo", "--json", "--all", "--local", "--cwd", "/x"])).unwrap();
        assert!(a.all);
        assert_eq!(a.keyword.as_deref(), Some("repo"));
        assert_eq!(a.cwd.as_deref(), Some("/x"));
        let a = parse_args(&s(&["--json=true", "--active", "--cwd=/y", "1111"])).unwrap();
        assert!(a.active);
        assert_eq!(a.cwd.as_deref(), Some("/y"));
        assert_eq!(a.keyword.as_deref(), Some("1111"));
    }

    #[test]
    fn args_leave_everything_else_to_ts() {
        for v in [
            &["ls"][..0],
            &["--all"],
            &["--json", "--watch"],
            &["--json", "-w"],
            &["--json", "--hosts"],
            &["--json", "--waitFor=all"],
            &["--json", "--all-remotes"],
            &["--json", "--help"],
            &["--json", "--no-json"],
            &["--json", "--json=maybe"],
            &["--json", "--cwd"],
            &["--json", "--cwd", "--all"],
            &["--json", "--cwd", "/a", "--cwd", "/b"],
            &["--json", "true"],
            &["--json", "0123"],
            &["--json", "1e3"],
            &["--json", "0x1f"],
            &["--json", "--"],
        ] {
            assert_eq!(parse_args(&s(v)), None, "{v:?}");
        }
    }

    #[test]
    fn obj_keeps_js_key_order_on_merge() {
        let mut a: Obj = serde_json::from_str(r#"{"pid":1,"status":"active","b":2}"#).unwrap();
        let b: Obj = serde_json::from_str(r#"{"status":"exited","c":3,"pid":1}"#).unwrap();
        a.merge(&b);
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            r#"{"pid":1,"status":"exited","b":2,"c":3}"#
        );
        let dup: Obj = serde_json::from_str(r#"{"a":1,"b":2,"a":3}"#).unwrap();
        assert_eq!(serde_json::to_string(&dup).unwrap(), r#"{"a":3,"b":2}"#);
    }

    #[test]
    fn paths_follow_node_semantics() {
        let cwd = Path::new("/repo/alpha");
        assert_eq!(
            resolve_path("../beta/./x/", cwd),
            PathBuf::from("/repo/beta/x")
        );
        assert!(is_within("/repo/alpha/sub", "/repo/alpha", cwd));
        assert!(is_within("/repo/alpha", "/repo/alpha/", cwd));
        assert!(!is_within("/repo/alphabet", "/repo/alpha", cwd));
        assert!(!is_within("/repo", "/repo/alpha", cwd));
        assert!(!is_within("/repo/alpha/..x", "/repo/alpha", cwd));
        assert!(is_within("sub", "/repo/alpha", cwd));
    }

    #[test]
    fn keyword_matching_mirrors_match_keyword() {
        let cwd = Path::new("/repo/alpha");
        let r: Obj = serde_json::from_str(
            r#"{"pid":1111,"cli":"claude","cwd":"/repo/alpha","prompt":"Fix the Parser","agent_id":"abcdef012345","workdir":"/repo/beta"}"#,
        )
        .unwrap();
        assert!(match_keyword(&r, "1111", cwd));
        assert!(!match_keyword(&r, "111", cwd)); // numeric = identity, not substring
        assert!(match_keyword(&r, "abcdef012345", cwd));
        assert!(!match_keyword(&r, "abcdef999999", cwd)); // id-shaped never falls through
        assert!(match_keyword(&r, ".", cwd));
        assert!(match_keyword(&r, "ALPHA", cwd));
        assert!(match_keyword(&r, "beta", cwd));
        assert!(match_keyword(&r, "Claude", cwd));
        assert!(match_keyword(&r, "parser", cwd));
        assert!(match_keyword(&r, "abc", cwd)); // agent_id prefix
        assert!(!match_keyword(&r, "gamma", cwd));
    }

    #[test]
    fn global_index_merges_last_line_per_pid() {
        let dir = tempfile_dir("global");
        let f = dir.join("pids.jsonl");
        std::fs::write(
            &f,
            "{\"pid\":1111,\"cli\":\"claude\",\"status\":\"active\",\"started_at\":1}\n\
             garbage\n\
             {\"pid\":2222,\"cli\":\"codex\",\"status\":\"active\",\"started_at\":2}\n\
             {\"pid\":1111,\"status\":\"exited\",\"exit_code\":0}\n",
        )
        .unwrap();
        let recs = read_global(&f);
        assert_eq!(recs.len(), 2);
        assert_eq!(recs[0].str("status"), Some("exited"));
        assert_eq!(recs[0].get("exit_code"), Some(&json!(0)));
        assert_eq!(recs[1].str("cli"), Some("codex"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn local_ts_store_maps_to_global_shape() {
        let dir = tempfile_dir("local");
        std::fs::create_dir_all(dir.join(".agent-yes")).unwrap();
        std::fs::write(
            dir.join(".agent-yes/pid-records.jsonl"),
            "{\"_id\":\"a\",\"pid\":1111,\"cli\":\"claude\",\"cwd\":\"/repo/alpha\",\"logFile\":\"/l\",\"startedAt\":5}\n\
             {\"_id\":\"b\",\"pid\":2222,\"cli\":\"claude\",\"cwd\":\"/repo/alpha\"}\n\
             {\"_id\":\"b\",\"$$deleted\":true}\n",
        )
        .unwrap();
        let recs = read_local_ts(&dir);
        assert_eq!(recs.len(), 1);
        assert_eq!(
            serde_json::to_string(&recs[0]).unwrap(),
            r#"{"pid":1111,"cli":"claude","prompt":null,"cwd":"/repo/alpha","log_file":"/l","fifo_file":null,"status":"active","exit_code":null,"exit_reason":null,"started_at":5,"title":null}"#
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn exited_rows_are_stopped_and_keep_their_spawn_dir() {
        let home = tempfile_dir("exited");
        std::fs::write(
            home.join("pids.jsonl"),
            "{\"pid\":1111,\"cli\":\"claude\",\"prompt\":null,\"cwd\":\"/repo/alpha\",\"log_file\":null,\"status\":\"exited\",\"exit_code\":0,\"exit_reason\":\"done\",\"started_at\":10}\n\
             {\"pid\":2222,\"cli\":\"claude\",\"prompt\":null,\"cwd\":\"/repo/beta\",\"log_file\":null,\"status\":\"exited\",\"exit_code\":1,\"exit_reason\":null,\"started_at\":20}\n",
        )
        .unwrap();
        let cwd = Path::new("/nonexistent-cwd");
        let none = list_json(&LsArgs::default(), cwd, &home).unwrap();
        assert!(none.is_empty());
        let all = LsArgs {
            all: true,
            ..Default::default()
        };
        let rows = list_json(&all, cwd, &home).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("pid"), Some(&json!(2222))); // newest first
        let v: Value = serde_json::from_str(&to_json(&rows)).unwrap();
        assert_eq!(v[1]["state"], "stopped");
        assert_eq!(v[1]["workdir"], "/repo/alpha");
        assert_eq!(v[1]["workdir_source"], "spawn");
        assert_eq!(v[1]["question"], Value::Null);
        let scoped = LsArgs {
            all: true,
            cwd: Some("/repo/beta".into()),
            ..Default::default()
        };
        assert_eq!(list_json(&scoped, cwd, &home).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn live_stream_rows_fall_back_to_ts() {
        let home = tempfile_dir("stream");
        let me = std::process::id();
        std::fs::write(
            home.join("pids.jsonl"),
            format!("{{\"pid\":{me},\"cli\":\"claude\",\"cwd\":\"/repo/alpha\",\"log_file\":null,\"status\":\"active\",\"started_at\":1,\"mode\":\"stream\"}}\n"),
        )
        .unwrap();
        assert!(list_json(&LsArgs::default(), Path::new("/"), &home).is_none());
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn live_row_without_log_is_active_or_unreachable() {
        let home = tempfile_dir("live");
        let me = std::process::id();
        let now = now_ms() as i64;
        // Fresh: inside the grace period → active, never probed.
        std::fs::write(
            home.join("pids.jsonl"),
            format!("{{\"pid\":{me},\"cli\":\"claude\",\"cwd\":\"/repo/alpha\",\"log_file\":null,\"status\":\"active\",\"started_at\":{now}}}\n"),
        )
        .unwrap();
        let rows = list_json(&LsArgs::default(), Path::new("/"), &home).unwrap();
        assert_eq!(rows[0].str("state"), Some("active"));
        // Old with no FIFO reader (no file at all) → unreachable.
        std::fs::write(
            home.join("pids.jsonl"),
            format!("{{\"pid\":{me},\"cli\":\"claude\",\"cwd\":\"/repo/alpha\",\"log_file\":null,\"status\":\"active\",\"started_at\":1}}\n"),
        )
        .unwrap();
        let rows = list_json(&LsArgs::default(), Path::new("/"), &home).unwrap();
        assert_eq!(rows[0].str("state"), Some("unreachable"));
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn screen_checks_find_a_menu_in_the_rendered_tail() {
        let home = tempfile_dir("screen");
        let me = std::process::id();
        let log = home.join("1111.raw.log");
        std::fs::write(
            &log,
            "Do you want to proceed?\r\n\x1b[1m\u{276f} 1. Yes\x1b[0m\r\n  2. No\r\n",
        )
        .unwrap();
        let now = now_ms() as i64;
        std::fs::write(
            home.join("pids.jsonl"),
            format!(
                "{{\"pid\":{me},\"cli\":\"claude\",\"cwd\":\"/repo/alpha\",\"log_file\":{},\"status\":\"active\",\"started_at\":{now}}}\n",
                json!(log.to_string_lossy())
            ),
        )
        .unwrap();
        let rows = list_json(&LsArgs::default(), Path::new("/"), &home).unwrap();
        assert_eq!(rows[0].str("state"), Some("needs_input"));
        let q = rows[0].str("question").unwrap();
        assert!(
            q.contains("Do you want to proceed?") && q.contains("\u{276f} 1. Yes"),
            "{q}"
        );
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn render_cache_reuses_an_unchanged_log_and_drops_gone_ones() {
        let home = tempfile_dir("cache");
        let log = home.join("1111.raw.log");
        std::fs::write(&log, "hello\r\n").unwrap();
        let l = log.to_string_lossy().to_string();
        let mut c = RenderCache::new(&home);
        assert_eq!(c.lines(&l), Some(vec!["hello".to_string()]));
        c.save();
        // Same (size, mtime): the stored render is used, not a replay.
        let file = home.join("cache/ls-native-render.json");
        let mut stored: Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        stored[&l]["lines"] = json!(["from cache"]);
        std::fs::write(&file, stored.to_string()).unwrap();
        let mut c = RenderCache::new(&home);
        assert_eq!(c.lines(&l), Some(vec!["from cache".to_string()]));
        // The log changed: replayed again.
        std::fs::write(&log, "hello world\r\n").unwrap();
        let mut c = RenderCache::new(&home);
        assert_eq!(c.lines(&l), Some(vec!["hello world".to_string()]));
        c.save();
        // An entry no run used any more is dropped on the next write.
        let other = home.join("2222.raw.log");
        std::fs::write(&other, "other\r\n").unwrap();
        let mut c = RenderCache::new(&home);
        assert!(c.lines(&other.to_string_lossy()).is_some());
        c.save();
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        let keys: Vec<&String> = stored.as_object().unwrap().keys().collect();
        assert_eq!(keys, vec![&other.to_string_lossy().to_string()]);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn render_drops_trailing_blank_rows_before_taking_the_tail() {
        let mut body = String::new();
        for i in 0..60 {
            body.push_str(&format!("line {i}\r\n"));
        }
        let lines = render_lines(body.as_bytes());
        assert_eq!(lines.len(), TAIL_LINES);
        assert_eq!(lines.last().unwrap(), "line 59");
        assert_eq!(render_lines(b""), vec![String::new()]);
    }

    #[test]
    fn json_matches_js_stringify_layout() {
        let r: Obj =
            serde_json::from_str(r#"{"pid":1,"permissions":{"yolo":true},"q":null,"e":{}}"#)
                .unwrap();
        assert_eq!(
            to_json(&[r]),
            "[\n  {\n    \"pid\": 1,\n    \"permissions\": {\n      \"yolo\": true\n    },\n    \"q\": null,\n    \"e\": {}\n  }\n]\n"
        );
        assert_eq!(to_json(&[]), "[]\n");
        // Nested objects keep their key order too (serde_json's Map would sort).
        let r: Obj = serde_json::from_str(r#"{"p":{"z":1,"a":[{"y":2,"b":3}]}}"#).unwrap();
        assert_eq!(
            serde_json::to_string(&r).unwrap(),
            r#"{"p":{"z":1,"a":[{"y":2,"b":3}]}}"#
        );
        assert_eq!(r.get("p").unwrap()["a"][0]["b"], json!(3));
    }

    fn tempfile_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "ay-ls-native-{tag}-{}-{}",
            std::process::id(),
            now_ms() as u64
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}
