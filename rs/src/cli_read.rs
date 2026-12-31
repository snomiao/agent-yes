//! Native Tier 1 read-only local subcommands:
//! `ls`/`list`, `ps`, `status`, `cat`/`read`/`tail`/`head`, `result`, `note`,
//! `hist`, and `ay help`.
//!
//! Executes invocations directly in Rust (zero Bun startup) while cleanly
//! returning [`CliOutcome::HandBack`] whenever another machine has to be asked
//! or an interactive TTY picker is needed.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, IsTerminal, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{mpsc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};
use once_cell::sync::Lazy;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::cli_control::{
    ancestor_pids_from_table, pid_ownership_verdict, read_ancestry_table, stay_unreachable,
    PidOwnership,
};
use crate::git_look;
use crate::own_env::own_env;
use crate::pid_store::{is_process_alive, PidRecord};
use crate::serve::host_stats;
use crate::serve::meta::{match_badges, parse_porcelain_v2, GitInfo, TYPING_BADGE};
use crate::serve::nego::read_ptysize;
use crate::serve::procstats::{build_child_index, descendants_of, snapshot_procs, ProcSample};
use crate::terminal;

mod fleet;
mod follow;
mod hist;
pub(crate) mod js;
mod notify;
mod rows;
mod screen;
mod select;
mod todo;
mod watch;

use js::{Js, JsObj};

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

/// This invocation is one only the JavaScript CLI can answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OnlyJs;

/// Work that is either done here or left to the JavaScript CLI. Nothing may be
/// printed before the last `?` of a command, unless the JavaScript goes on from
/// there ([`Wait::or_hand_over`]).
pub(crate) type Native<T> = Result<T, OnlyJs>;

fn outcome(result: Native<i32>) -> CliOutcome {
    result.map_or(CliOutcome::HandBack, CliOutcome::Exit)
}

type Starter = Box<dyn Fn(&[String], Option<&Path>) -> bool + Send + Sync>;
static IN_BACKGROUND: OnceLock<Starter> = OnceLock::new();

/// Tells how to start this `ay` again with other arguments, here or in a directory,
/// to go on by itself after this command. Without it, a command that needs that is
/// JavaScript's.
pub fn set_background(start: impl Fn(&[String], Option<&Path>) -> bool + Send + Sync + 'static) {
    let _ = IN_BACKGROUND.set(Box::new(start));
}

const IDLE_THRESHOLD_MS: i64 = 60_000;
/// `STUCK_THRESHOLD_MS` in `ts/subcommands.ts`; `AGENT_YES_STUCK_MS` overrides it.
const STUCK_THRESHOLD_MS: f64 = 300_000.0;
/// `UNREACHABLE_CONFIRM_DISPLAY_MS` in `ts/subcommands.ts`.
const UNREACHABLE_CONFIRM_DISPLAY_MS: u64 = 150;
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
        "cat" | "read" => Some(outcome(read_log(sub, ReadMode::Cat, rest))),
        "tail" => Some(outcome(read_log(sub, ReadMode::Tail, rest))),
        "head" => Some(outcome(read_log(sub, ReadMode::Head, rest))),
        "result" => Some(run_result(rest)),
        "note" => Some(run_note(rest)),
        "hist" | "history" => Some(outcome(hist::hist(rest))),
        "help" => Some(outcome(help())),
        "notify" => Some(outcome(notify::notify(rest))),
        "notifyd" => Some(outcome(notify::notifyd(rest))),
        "todo" => Some(outcome(todo::todo(rest))),
        "select" => Some(outcome(select::select(rest))),
        // `cli_control` prints other times and another key order than
        // `ts/subcommands.ts` does, so only the help stays there.
        "msgs" if !wants_help(rest) => Some(CliOutcome::HandBack),
        _ => None,
    }
}

/// `helpText` in `ts/subcommands.ts`, written by `ts/frontDoor/corpus.ts`.
const HELP: &str = include_str!("ay-help.txt");

/// `ay help`. An agent reads about itself first, and that is the JavaScript's.
fn help() -> Native<i32> {
    if std::env::var_os("AGENT_YES_PID").is_some_and(|pid| !pid.is_empty()) {
        return Err(OnlyJs);
    }
    write_stdout(HELP);
    Ok(0)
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

/// `(await stat(path)).mtimeMs`: milliseconds, with the fraction.
fn file_mtime_ms(path: &str) -> Option<f64> {
    mtime_ms(&fs::metadata(path).ok()?)
}

fn mtime_ms(file: &fs::Metadata) -> Option<f64> {
    let at = file.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(at.as_secs() as f64 * 1000.0 + f64::from(at.subsec_nanos()) / 1e6)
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

fn humanize_age(ms: f64) -> String {
    let secs = (ms.max(0.0) / 1000.0).floor() as i64;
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

// ---------------------------------------------------------------------------
// Command lines
// ---------------------------------------------------------------------------

/// The options one command answers here, spelled with their dashes.
struct Shape<'a> {
    flags: &'a [&'static str],
    texts: &'a [&'static str],
    counts: &'a [&'static str],
}

struct Args {
    flags: HashSet<&'static str>,
    values: HashMap<&'static str, String>,
    lists: HashMap<&'static str, Vec<String>>,
    words: Vec<String>,
}

impl Args {
    fn has(&self, flag: &str) -> bool {
        self.flags.contains(flag)
    }

    fn text(&self, name: &str) -> Option<&str> {
        self.values.get(name).map(String::as_str)
    }

    fn count(&self, name: &str) -> Option<usize> {
        self.text(name).and_then(|v| v.parse().ok())
    }

    /// `path.resolve(argv.cwd)`
    fn cwd_scope(&self) -> Option<String> {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
        self.text("--cwd").map(|v| {
            lexical_resolve(&base, Path::new(v))
                .to_string_lossy()
                .into_owned()
        })
    }

    /// All words joined. The TypeScript only looks at the first; several words
    /// are a query of this port's own (`ay tail repo agy`).
    fn keyword(&self) -> Option<String> {
        (!self.words.is_empty()).then(|| self.words.join(" "))
    }
}

/// Read a command line whose meaning to yargs is beyond doubt. Everything else
/// (an unknown option, a missing or repeated value, a word yargs would turn
/// into another number, quotes it would strip, `--`) goes to the JavaScript.
fn read_args(args: &[String], shape: &Shape) -> Native<Args> {
    read_args_and_lists(args, shape, &[])
}

/// With options that take every word up to the next option, and that can be
/// repeated.
fn read_args_and_lists(args: &[String], shape: &Shape, lists: &[&'static str]) -> Native<Args> {
    let find = |list: &[&'static str], a: &str| list.iter().copied().find(|n| *n == a);
    let mut out = Args {
        flags: HashSet::new(),
        values: HashMap::new(),
        lists: HashMap::new(),
        words: Vec::new(),
    };
    let mut it = args.iter().map(String::as_str).peekable();
    while let Some(a) = it.next() {
        if let Some(flag) = find(shape.flags, a) {
            if matches!(it.peek(), Some(&"true" | &"false")) {
                return Err(OnlyJs);
            }
            out.flags.insert(flag);
            continue;
        }
        if !a.starts_with('-') {
            if !plain_word(a) {
                return Err(OnlyJs);
            }
            out.words.push(a.to_string());
            continue;
        }
        let glued = a.strip_prefix("-n").filter(|v| is_count(v));
        let (name, value) = match (a.split_once('='), glued) {
            (Some((name, value)), _) => (name, value),
            (None, Some(value)) => ("-n", value),
            (None, None) => (a, it.next().filter(|v| !v.starts_with('-')).ok_or(OnlyJs)?),
        };
        if let Some(name) = find(lists, name) {
            let list = out.lists.entry(name).or_default();
            list.push(value.to_string());
            while let Some(more) = it.next_if(|v| !v.starts_with('-')) {
                list.push(more.to_string());
            }
            if list.iter().any(|v| v.starts_with(['"', '\''])) {
                return Err(OnlyJs);
            }
            continue;
        }
        let name = match find(shape.counts, name) {
            Some(name) if is_count(value) => name,
            Some(_) => return Err(OnlyJs),
            None => find(shape.texts, name).ok_or(OnlyJs)?,
        };
        if value.starts_with(['"', '\'']) || out.values.contains_key(name) {
            return Err(OnlyJs);
        }
        out.values.insert(name, value.to_string());
    }
    Ok(out)
}

fn is_count(v: &str) -> bool {
    (1..=15).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit())
}

/// A word `String(argv._[i])` gives back unchanged, and whose edges match no
/// white space rule.
fn plain_word(w: &str) -> bool {
    if w.is_empty() || w != w.trim() || w != js::trim(w) || w.starts_with(['"', '\'']) {
        return false;
    }
    if is_count(w) {
        return w == "0" || !w.starts_with('0');
    }
    let hex = w.starts_with("0x") || w.starts_with("0X");
    let numeric = w.starts_with(|c: char| c.is_ascii_digit() || c == '.')
        && w.contains(|c: char| c.is_ascii_digit())
        && w.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    !hex && !numeric
}

fn wants_help(args: &[String]) -> bool {
    args.iter().any(|a| a == "-h" || a == "--help")
}

/// The JavaScript talks to other machines: leave it anything that names one,
/// and a `remotes.yaml` it would stumble over.
fn stay_local(keyword: Option<&str>, aliases: &[String]) -> Native<()> {
    match fs::read_to_string(global_dir().join("remotes.yaml")) {
        Ok(raw) => {
            let doc: serde_yaml::Value = serde_yaml::from_str(&raw).map_err(|_| OnlyJs)?;
            // The two languages do not take the same for a number, such as `007`.
            let is_text = |value: &serde_yaml::Value| {
                let in_a_number = |b: u8| b.is_ascii_digit() || b"+-.eE_".contains(&b);
                value
                    .as_str()
                    .is_some_and(|text| !text.bytes().all(in_a_number))
            };
            let is_plain = |(alias, remote): (&serde_yaml::Value, &serde_yaml::Value)| {
                // `123:` is an alias there too: JavaScript's keys are all text.
                alias.is_string()
                    && ["url", "token"].iter().all(|key| {
                        let value = remote.get(key).filter(|value| !value.is_null());
                        value.is_none_or(is_text)
                    })
            };
            let remotes = doc.get("remotes").and_then(|r| r.as_mapping());
            // It says something about a tag (`!name`).
            if raw.contains('!') || !remotes.is_none_or(|map| map.iter().all(is_plain)) {
                return Err(OnlyJs);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(OnlyJs),
    }
    match keyword {
        Some(kw) if kw.contains("://") || is_remote_keyword(kw, aliases) => Err(OnlyJs),
        _ => Ok(()),
    }
}

/// A JSON file's object. None when there is none that JavaScript could read.
fn json_file(path: &Path) -> Native<Option<JsObj>> {
    let Ok(raw) = fs::read(path) else {
        return Ok(None);
    };
    match js::parse(&String::from_utf8_lossy(&raw)) {
        js::Parsed::Value(Js::Obj(doc)) => Ok(Some(doc)),
        js::Parsed::Value(_) | js::Parsed::Invalid => Ok(None),
        js::Parsed::OnlyJs => Err(OnlyJs),
    }
}

fn finite(doc: &JsObj, key: &str) -> Option<f64> {
    doc.get(key).and_then(Js::as_f64).filter(|n| n.is_finite())
}

/// A command's error, as `runSubcommand` prints what the command threw.
fn fail(sub: &str, message: &str) -> Native<i32> {
    write_stderr(&format!("ay {sub}: {message}\n"));
    Ok(1)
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

pub fn write_stdout(text: &str) {
    let _ = write_out(text.as_bytes());
}

pub(crate) fn write_stderr(text: &str) {
    let _ = write_all(&mut std::io::stderr(), 2, text.as_bytes());
}

pub(crate) fn write_out(bytes: &[u8]) -> io::Result<()> {
    write_all(&mut std::io::stdout(), 1, bytes)
}

/// stdout and stderr for `write!`, written in the same way.
pub(crate) struct Out;
pub(crate) struct ErrOut;

impl Write for Out {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        write_out(bytes).map(|()| bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Write for ErrOut {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        write_all(&mut io::stderr(), 2, bytes).map(|()| bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Writes all of it to `out`, whose descriptor is `fd`. A pipe can be one that does
/// not wait for its reader: a program that has it too decides that for all, as bun does.
fn write_all(out: &mut impl Write, fd: i32, mut bytes: &[u8]) -> io::Result<()> {
    loop {
        let written = match bytes {
            [] => out.flush().map(|()| 0),
            _ => out.write(bytes),
        };
        match written {
            Ok(_) if bytes.is_empty() => return Ok(()),
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(count) => bytes = &bytes[count..],
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => wait_for_room(fd),
            Err(e) => return Err(e),
        }
    }
}

#[cfg(unix)]
fn wait_for_room(fd: i32) {
    wait_for(fd, libc::POLLOUT);
}

#[cfg(unix)]
fn wait_for(fd: i32, events: i16) {
    let mut pipe = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    // SAFETY: it is given one entry, which outlives the call.
    unsafe { libc::poll(&mut pipe, 1, -1) };
}

#[cfg(not(unix))]
fn wait_for_room(_fd: i32) {
    std::thread::sleep(Duration::from_millis(10));
}

/// All that is piped in. The JavaScript cannot get it again, but by `unread_stdin`.
#[cfg(unix)]
fn read_stdin() -> Native<Vec<u8>> {
    let typed = io::stdin().is_terminal();
    let mut bytes = Vec::new();
    loop {
        match io::stdin().read_to_end(&mut bytes) {
            Ok(_) => return Ok(bytes),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => wait_for(0, libc::POLLIN),
            // It was closed, which is the end of what was typed.
            Err(_) if typed => return Ok(bytes),
            Err(_) => return Err(OnlyJs),
        }
    }
}

#[cfg(not(unix))]
fn read_stdin() -> Native<Vec<u8>> {
    Err(OnlyJs)
}

/// Whoever reads stdin next gets `bytes`: this process, or the JavaScript after it.
#[cfg(unix)]
fn unread_stdin(bytes: &[u8]) -> io::Result<()> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let name = format!("ay-stdin-{}-{}", std::process::id(), now_ms());
    let path = std::env::temp_dir().join(name);
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true).mode(0o600);
    let mut file = options.open(&path)?;
    fs::remove_file(&path)?;
    file.write_all(bytes)?;
    file.rewind()?;
    // SAFETY: both are open, and nothing else reads stdin meanwhile.
    match unsafe { libc::dup2(file.as_raw_fd(), 0) } {
        -1 => Err(io::Error::last_os_error()),
        _ => Ok(()),
    }
}

#[cfg(not(unix))]
fn unread_stdin(_bytes: &[u8]) -> io::Result<()> {
    Ok(())
}

/// False once nobody can read any more what goes to stdout.
#[cfg(unix)]
fn has_reader() -> bool {
    let mut out = libc::pollfd {
        fd: 1,
        // Asked for nothing, macOS says nothing of the reader either.
        events: libc::POLLRDBAND,
        revents: 0,
    };
    // SAFETY: it is given one entry, which outlives the call.
    unsafe { libc::poll(&mut out, 1, 0) };
    out.revents & (libc::POLLERR | libc::POLLHUP) == 0 || is_named_pipe()
}

/// Whether stdout is a pipe that another reader can open by its name. Those without
/// one are all on a device of their own.
#[cfg(unix)]
fn is_named_pipe() -> bool {
    use std::os::{fd::AsFd, unix::fs::FileTypeExt, unix::fs::MetadataExt};
    let of = |pipe: std::os::fd::BorrowedFd| -> std::io::Result<fs::Metadata> {
        fs::File::from(pipe.try_clone_to_owned()?).metadata()
    };
    let (Ok(out), Ok((unnamed, _))) = (of(std::io::stdout().as_fd()), std::io::pipe()) else {
        return false;
    };
    let is_elsewhere = of(unnamed.as_fd()).is_ok_and(|unnamed| unnamed.dev() != out.dev());
    out.file_type().is_fifo() && is_elsewhere
}

#[cfg(not(unix))]
fn has_reader() -> bool {
    true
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
    pub workdir_at: Option<f64>,
    /// The registry's own fields in the registry's own order, for `--json`.
    raw: JsObj,
}

impl EnrichedRecord {
    pub fn from_record(record: PidRecord) -> Self {
        let workdir = record.cwd.clone();
        let raw = serde_json::to_string(&record).map(|text| js::parse(&text));
        let raw = match raw {
            Ok(js::Parsed::Value(Js::Obj(raw))) => raw,
            _ => JsObj::new(),
        };
        Self {
            raw,
            record,
            workdir,
            workdir_source: "spawn",
            workdir_at: None,
        }
    }

    /// `record.log_file`, where an empty string counts as none.
    fn log_file(&self) -> Option<&str> {
        self.record.log_file.as_deref().filter(|f| !f.is_empty())
    }

    fn is_stream(&self) -> bool {
        self.record.mode.as_deref() == Some("stream")
    }

    fn is_alive(&self) -> bool {
        self.record.status != "exited" && is_process_alive(self.record.pid)
    }

    /// As `listRecords` gives it: the registry's fields, and where it works.
    fn listed(&self) -> JsObj {
        let row = self.raw.clone().with("workdir", self.workdir.as_str());
        row.with("workdir_source", self.workdir_source)
            .with("workdir_at", self.workdir_at)
    }
}

#[derive(Debug, Deserialize)]
struct WorkdirSampleFile {
    workdir: String,
    at: f64,
    agent_id: Option<String>,
}

fn resolve_workdir(record: &PidRecord) -> (String, &'static str, Option<f64>) {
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

/// The objects of a JSON lines text; lines that are not JSON are skipped.
fn json_lines(raw: &[u8]) -> Native<Vec<JsObj>> {
    let mut out = Vec::new();
    for line in String::from_utf8_lossy(raw).split('\n') {
        match js::parse(js::trim(line)) {
            js::Parsed::Value(Js::Obj(obj)) => out.push(obj),
            js::Parsed::Value(_) | js::Parsed::Invalid => {}
            js::Parsed::OnlyJs => return Err(OnlyJs),
        }
    }
    Ok(out)
}

/// A `Map` of records in which a later record is spread over an earlier one.
#[derive(Default)]
struct RecordMap {
    index: HashMap<String, usize>,
    rows: Vec<Option<JsObj>>,
}

impl RecordMap {
    fn merge(&mut self, key: &Js, doc: JsObj) {
        let at = *self.index.entry(key.stringify()).or_insert(self.rows.len());
        match self.rows.get_mut(at) {
            Some(Some(prev)) => prev.spread(doc),
            _ => self.rows.push(Some(doc)),
        }
    }

    fn delete(&mut self, key: &Js) {
        if let Some(at) = self.index.remove(&key.stringify()) {
            self.rows[at] = None;
        }
    }

    fn into_rows(self) -> impl Iterator<Item = JsObj> {
        self.rows.into_iter().flatten()
    }
}

/// `readGlobalPids`: the registry every runtime shares.
fn read_global_registry() -> Native<Vec<JsObj>> {
    let raw = match fs::read(global_dir().join("pids.jsonl")) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(OnlyJs),
    };
    let mut merged = RecordMap::default();
    for doc in json_lines(&raw)? {
        if let Some(pid @ Js::Num(_)) = doc.get("pid").cloned() {
            merged.merge(&pid, doc);
        }
    }
    Ok(merged
        .into_rows()
        .map(|mut doc| {
            if is_unmarked_stream(&doc) {
                doc.set("mode", "stream");
            }
            doc
        })
        .collect())
}

/// Older wrappers drop `mode` from the registry; a fresh event file tells.
fn is_unmarked_stream(doc: &JsObj) -> bool {
    if doc.get("mode").is_some_and(|m| *m != Js::Null) {
        return false;
    }
    let (Some(cwd), Some(started_at), Some(pid)) = (
        doc.get("cwd").and_then(Js::as_str),
        doc.get("started_at").and_then(Js::as_f64),
        doc.get("pid"),
    ) else {
        return false;
    };
    let log_file = doc.get("log_file").and_then(Js::as_str);
    let events = event_file(log_file, cwd, &pid.stringify());
    fs::metadata(&events).is_ok_and(|m| m.is_file())
        && file_mtime_ms(&events).is_some_and(|at| at >= started_at - 1000.0)
}

/// `eventFile` in `ts/stream/state.ts`.
fn event_file(log_file: Option<&str>, cwd: &str, pid: &str) -> String {
    match log_file {
        Some(log) => log
            .strip_suffix(".raw.log")
            .or_else(|| log.strip_suffix(".log"))
            .map_or_else(|| log.to_string(), |base| format!("{base}.events.jsonl")),
        None => Path::new(cwd)
            .join(".agent-yes")
            .join(format!("{pid}.events.jsonl"))
            .to_string_lossy()
            .into_owned(),
    }
}

/// What `JsonlStore` (ts/JsonlStore.ts) reads from its file.
fn json_documents(raw: &[u8]) -> Native<impl Iterator<Item = JsObj>> {
    let mut docs = RecordMap::default();
    for doc in json_lines(raw)? {
        let Some(id) = doc.get("_id").filter(|id| id.truthy()).cloned() else {
            continue;
        };
        if doc.get("$$deleted").is_some_and(Js::truthy) {
            docs.delete(&id);
        } else {
            docs.merge(&id, doc);
        }
    }
    Ok(docs.into_rows())
}

/// `readLocalTsPids`: a directory's own registry, which only the TypeScript
/// wrapper writes, under other names.
fn read_local_registry(dir: &Path) -> Native<Vec<JsObj>> {
    let Ok(raw) = fs::read(dir.join(".agent-yes").join("pid-records.jsonl")) else {
        return Ok(Vec::new());
    };
    Ok(json_documents(&raw)?
        .map(|d| {
            let or = |name: &str, default: Js| match d.get(name) {
                None | Some(Js::Null) => default,
                Some(v) => v.clone(),
            };
            JsObj::new()
                .with_copied("pid", &d, "pid")
                .with_copied("cli", &d, "cli")
                .with("prompt", or("prompt", Js::Null))
                .with_copied("cwd", &d, "cwd")
                .with("log_file", or("logFile", Js::Null))
                .with("fifo_file", or("fifoFile", Js::Null))
                .with("status", or("status", "active".into()))
                .with("exit_code", or("exitCode", Js::Null))
                .with("exit_reason", or("exitReason", Js::Null))
                .with("started_at", or("startedAt", Js::Num(0.0)))
                .with("title", or("title", Js::Null))
        })
        .collect())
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
    let kw = token.to_lowercase();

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
            .is_some_and(|id| id.to_lowercase().starts_with(&kw));
    }

    // 1a. 12–32 hex chars: identity selector (agent_id prefix only).
    if is_agent_id_shaped(token) {
        return rec
            .record
            .agent_id
            .as_deref()
            .is_some_and(|id| id.to_lowercase().starts_with(&kw));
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
    if rec.record.cwd.to_lowercase().contains(&kw) {
        return true;
    }
    if rec.workdir.to_lowercase().contains(&kw) {
        return true;
    }

    // 3. cli exact match (case-insensitive)
    if rec.record.cli.to_lowercase() == kw {
        return true;
    }

    // 4. prompt substring
    if rec
        .record
        .prompt
        .as_deref()
        .is_some_and(|p| p.to_lowercase().contains(&kw))
    {
        return true;
    }

    // 5. agent_id prefix
    if rec
        .record
        .agent_id
        .as_deref()
        .is_some_and(|id| id.to_lowercase().starts_with(&kw))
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
    let a_chars: Vec<u16> = a.encode_utf16().collect();
    let b_chars: Vec<u16> = b.encode_utf16().collect();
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

/// Closest live agents to a keyword that matched nothing (best first, up to
/// `max`), scored by cwd path segments and title words like `suggestAgents` in
/// `ts/subcommands.ts`.
pub fn suggest_agents<'a>(
    records: &'a [EnrichedRecord],
    keyword: &str,
    max: usize,
) -> Vec<&'a EnrichedRecord> {
    let kw = keyword.to_lowercase();
    if kw.is_empty() || kw.bytes().all(|b| b.is_ascii_digit()) {
        return Vec::new();
    }
    let mut scored: Vec<(&EnrichedRecord, f64)> = records
        .iter()
        .filter(|r| r.record.status != "exited")
        .filter_map(|r| {
            let title = r.record.title.as_deref().unwrap_or("");
            let score = format!("{} {title}", r.record.cwd)
                .to_lowercase()
                .split(|c: char| c.is_whitespace() || "/\\._:@[]-".contains(c))
                .filter(|t| js::len(t) >= 2)
                .map(|t| {
                    if t.contains(&kw) {
                        0.0
                    } else {
                        edit_distance(&kw, t) as f64 / js::len(&kw).max(js::len(t)) as f64
                    }
                })
                .fold(f64::INFINITY, f64::min);
            (score < 0.5).then_some((r, score))
        })
        .collect();
    scored.sort_by(|a, b| {
        a.1.total_cmp(&b.1)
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

pub fn list_records(keyword: Option<&str>, opts: &ListOpts) -> Result<Vec<EnrichedRecord>, OnlyJs> {
    let cwd = std::env::current_dir().ok();
    let mut merged = RecordMap::default();
    let dirs = [cwd.as_deref(), opts.cwd_scope.as_deref().map(Path::new)];
    let mut registries = Vec::new();
    for dir in dirs.into_iter().flatten() {
        registries.push(read_local_registry(dir)?);
    }
    registries.push(read_global_registry()?);
    for doc in registries.into_iter().flatten() {
        let pid = doc.get("pid").cloned().ok_or(OnlyJs)?;
        merged.merge(&pid, doc);
    }

    let mut enriched: Vec<EnrichedRecord> = Vec::new();
    for raw in merged.into_rows() {
        if !opts.all && raw.get("status").and_then(Js::as_str) == Some("exited") {
            continue;
        }
        // A record of a shape this port does not know is not dropped quietly.
        let record: PidRecord =
            serde_json::from_str(&Js::Obj(raw.clone()).stringify()).map_err(|_| OnlyJs)?;
        // Signal 0 to "process 0" reaches one's own group: alive, says JavaScript.
        if record.pid == 0 {
            return Err(OnlyJs);
        }
        if opts.active && !is_process_alive(record.pid) {
            continue;
        }
        // The JavaScript recovers such a row's CLI from the process list.
        if cfg!(windows) && record.cli == "unknown" && record.status != "exited" {
            return Err(OnlyJs);
        }
        let (workdir, workdir_source, workdir_at) = resolve_workdir(&record);
        enriched.push(EnrichedRecord {
            record,
            workdir,
            workdir_source,
            workdir_at,
            raw,
        });
    }

    if let Some(ref scope) = opts.cwd_scope {
        enriched.retain(|r| is_within(&r.record.cwd, scope) || is_within(&r.workdir, scope));
    }

    if let Some(kw) = keyword {
        enriched.retain(|r| match_keyword(r, kw, cwd.as_deref()));
    }

    enriched.sort_by(|a, b| b.record.started_at.cmp(&a.record.started_at));
    Ok(enriched)
}

pub(crate) enum ResolveError {
    HandBack,
    Message(String),
}

impl From<OnlyJs> for ResolveError {
    fn from(_: OnlyJs) -> Self {
        ResolveError::HandBack
    }
}

/// The error for a keyword that matches only exited agents (mirrors
/// `exitedAgentHint` in ts/subcommands.ts).
fn exited_agent_hint(kw: &str, pid: u32, cli: &str, count: usize) -> String {
    let more = if count > 1 {
        format!(" (and {} more; see `ay ls --all`)", count - 1)
    } else {
        String::new()
    };
    format!(
        "no agent matched \"{kw}\" among live agents: pid {pid} ({cli}) has exited{more}. Its log is still readable: ay cat --all {pid}"
    )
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
    // `123.0` is pid 123 to yargs.
    if !plain_word(kw) {
        return Err(ResolveError::HandBack);
    }

    let matches = list_records(Some(kw), opts)?;
    if matches.is_empty() {
        if is_agent_id_shaped(kw) {
            let gone = if opts.all {
                Vec::new()
            } else {
                let mut all_opts = opts.clone();
                all_opts.all = true;
                list_records(Some(kw), &all_opts)?
            };
            let suffix = gone
                .first()
                .map(|r| format!(" (pid {} exited)", r.record.pid))
                .unwrap_or_default();
            return Err(ResolveError::Message(format!(
                "no live agent has id \"{kw}\"{suffix} — it is unknown or stale: an agent whose wrapper restarted gets a new id. Find the current one with `ay ls`; nothing was sent."
            )));
        }
        // Live-only lookups (`ay tail`) miss an agent that has exited: name it
        // and where its log is still readable (mirrors resolveOne in ts/subcommands.ts).
        if !opts.all {
            let mut all_opts = opts.clone();
            all_opts.all = true;
            all_opts.active = false;
            let gone = list_records(Some(kw), &all_opts)?;
            if let Some(first) = gone.first() {
                return Err(ResolveError::Message(exited_agent_hint(
                    kw,
                    first.record.pid,
                    &first.record.cli,
                    gone.len(),
                )));
            }
        }
        let all_candidates = list_records(None, opts)?;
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
    let kw_lower = kw.to_lowercase();
    let by_id: Vec<&EnrichedRecord> = matches
        .iter()
        .filter(|r| {
            r.record
                .agent_id
                .as_deref()
                .is_some_and(|id| id.to_lowercase() == kw_lower)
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

pub fn read_notes() -> Native<HashMap<u32, String>> {
    Ok(notes_in_order()?.into_iter().collect())
}

/// The notes as the `Map` in `readNotes` holds them: a changed note keeps its
/// place, a cleared one loses it.
fn notes_in_order() -> Native<Vec<(u32, String)>> {
    let mut notes: Vec<(u32, String)> = Vec::new();
    let raw = fs::read(notes_path()).unwrap_or_default();
    for entry in json_lines(&raw)? {
        let Some(pid) = entry.get("pid").and_then(Js::as_f64) else {
            continue;
        };
        // No process has such a pid, but the rewritten file keeps its note.
        if pid.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&pid) {
            return Err(OnlyJs);
        }
        let pid = pid as u32;
        let at = notes.iter().position(|(p, _)| *p == pid);
        match (entry.get("note").filter(|n| n.truthy()), at) {
            (Some(Js::Str(note)), Some(at)) => notes[at].1 = note.clone(),
            (Some(Js::Str(note)), None) => notes.push((pid, note.clone())),
            // A note that is not text: the JavaScript prints it as it is.
            (Some(_), _) => return Err(OnlyJs),
            (None, Some(at)) => {
                notes.remove(at);
            }
            (None, None) => {}
        }
    }
    Ok(notes)
}

fn note_line(pid: u32, note: &str) -> String {
    let entry = JsObj::new()
        .with("pid", pid)
        .with("note", note)
        .with("updated_at", now_ms());
    format!("{}\n", Js::Obj(entry).stringify())
}

fn open_notes() -> std::io::Result<fs::File> {
    let p = notes_path();
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent)?;
    }
    OpenOptions::new().create(true).append(true).open(&p)
}

pub fn write_note(pid: u32, note: &str) -> std::io::Result<()> {
    open_notes()?.write_all(note_line(pid, note).as_bytes())
}

/// Writes only what counts. When something was just added that this cannot read, all of
/// it stays: the last line for a pid counts anyway.
fn compact_notes() -> std::io::Result<()> {
    let Ok(notes) = notes_in_order() else {
        return Ok(());
    };
    let line = |(pid, note): &(u32, String)| note_line(*pid, note);
    fs::write(notes_path(), notes.iter().map(line).collect::<String>())
}

/// What the JavaScript says when a write fails.
fn write_error(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::StorageFull => "ENOSPC: no space left on device, write".into(),
        std::io::ErrorKind::FileTooLarge => "EFBIG: file too large, write".into(),
        _ => error.to_string(),
    }
}

/// Who is reading, as `senderContext` names it: the agent registered for
/// `AGENT_YES_PID` or, failing that, the closest process above us that is a
/// registered agent. `ay send` looks its sender up under the same name.
fn reader_key() -> Native<String> {
    let (declared, above) = callers()?;
    let reader = declared.or_else(above);
    Ok(reader.map_or_else(|| "human".to_string(), |r| format!("agent:{}", r.pid)))
}

/// The agent that `AGENT_YES_PID` names, and what finds the nearest one above this
/// process: who runs this command.
pub(crate) fn callers() -> Native<(Option<PidRecord>, impl FnOnce() -> Option<PidRecord>)> {
    let all = ListOpts {
        all: true,
        ..Default::default()
    };
    let mut records = list_records(None, &all)?;
    // A shell, or a process that only a log names, is a person's.
    records.retain(|r| crate::pid_store::is_attributable_agent_cli(&r.record.cli));
    // `byPid`
    let by_pid = move |pid: u32| {
        let wrapped = records.iter().find(|r| r.record.wrapper_pid == Some(pid));
        let agent = wrapped.or_else(|| records.iter().find(|r| r.record.pid == pid));
        agent.map(|r| r.record.clone())
    };
    let declared = std::env::var("AGENT_YES_PID")
        .ok()
        .map(|s| js::to_number(&s))
        .filter(|p| *p > 0.0 && *p <= f64::from(u32::MAX) && p.fract() == 0.0)
        .and_then(|p| by_pid(p as u32));
    let above = move || {
        // `ps` for every process is slow; /proc says cheaply whether any
        // process above us is an agent at all.
        if own_ancestors().is_some_and(|pids| !pids.into_iter().any(|p| by_pid(p).is_some())) {
            return None;
        }
        let table = read_ancestry_table()?;
        ancestor_pids_from_table(std::process::id(), &table, 32)
            .into_iter()
            .find_map(|pid| {
                let r = by_pid(pid)?;
                let age = table.get(&pid).map(|row| row.age_secs);
                let verdict = pid_ownership_verdict(age, r.started_at, now_ms());
                (verdict == PidOwnership::Ours).then_some(r)
            })
    };
    Ok((declared, above))
}

/// The processes above this one, where /proc can tell.
fn own_ancestors() -> Option<Vec<u32>> {
    let mut out = Vec::new();
    let mut pid = std::process::id();
    while pid > 1 && out.len() < 64 {
        pid = parent_pid(pid)?;
        out.push(pid);
    }
    Some(out)
}

fn parent_pid(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, fields) = stat.rsplit_once(')')?;
    fields.split_whitespace().nth(1)?.parse().ok()
}

/// Best effort, like `recordRead`: `ay send` only warns without it.
fn record_read(by: &str, target_pid: u32) {
    let p = global_dir().join("reads.jsonl");
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let entry = JsObj::new()
        .with("by", by)
        .with("target", target_pid)
        .with("at", now_ms());
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&p) {
        let _ = f.write_all(format!("{}\n", Js::Obj(entry).stringify()).as_bytes());
    }
    compact_reads(&p);
}

/// Keep the last entry per reader and target once the log passes 200 lines.
fn compact_reads(path: &Path) {
    let Ok(raw) = fs::read(path) else {
        return;
    };
    let raw = String::from_utf8_lossy(&raw);
    if raw.split('\n').count() <= 200 {
        return;
    }
    let mut last: Vec<((String, String), JsObj)> = Vec::new();
    for line in raw.split('\n') {
        let js::Parsed::Value(Js::Obj(entry)) = js::parse(js::trim(line)) else {
            continue;
        };
        let (Some(by), Some(target @ Js::Num(_)), Some(at @ Js::Num(_))) = (
            entry.get("by").and_then(Js::as_str),
            entry.get("target"),
            entry.get("at"),
        ) else {
            continue;
        };
        let key = (by.to_string(), target.stringify());
        let kept = JsObj::new()
            .with("by", by)
            .with("target", target.clone())
            .with("at", at.clone());
        match last.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = kept,
            None => last.push((key, kept)),
        }
    }
    let lines: String = last
        .into_iter()
        .map(|(_, entry)| format!("{}\n", Js::Obj(entry).stringify()))
        .collect();
    let _ = fs::write(path, lines);
}

fn last_stdin_at(pid: u32) -> Option<f64> {
    activity_at(pid, "stdin")
}

/// Last AUTOMATED delivered input (`activity/<pid>.input`): idle clock only.
fn last_input_at(pid: u32) -> Option<f64> {
    activity_at(pid, "input")
}

fn activity_at(pid: u32, kind: &str) -> Option<f64> {
    let p = global_dir().join("activity").join(format!("{pid}.{kind}"));
    let ms = js::to_number(&fs::read_to_string(p).ok()?);
    (ms.is_finite() && ms > 0.0).then_some(ms)
}

fn is_user_typing(pid: u32) -> bool {
    last_stdin_at(pid).is_some_and(|t| now_ms() as f64 - t <= TYPING_WINDOW_MS as f64)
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

/// When the agent last wrote its log (stream sessions: its event file) or got
/// input, falling back to `started_at`. Mirrors `deriveLastActiveAt` in
/// `ts/subcommands.ts`.
fn derive_last_active_at(rec: &PidRecord) -> f64 {
    let log_mtime = || {
        rec.log_file
            .as_deref()
            .filter(|f| !f.is_empty())
            .and_then(file_mtime_ms)
    };
    let output_at = if rec.mode.as_deref() == Some("stream") {
        let events = event_file(rec.log_file.as_deref(), &rec.cwd, &rec.pid.to_string());
        file_mtime_ms(&events).or_else(log_mtime)
    } else {
        log_mtime()
    };
    [last_stdin_at(rec.pid), last_input_at(rec.pid)]
        .into_iter()
        .flatten()
        .chain(output_at)
        .fold(rec.started_at as f64, f64::max)
}

/// `last_active` (ISO UTC ms) and `idle_for_s` (whole non-negative seconds)
/// added to each `ay ls --json` row. Mirrors `idleFields` in `ts/lsIdle.ts`.
fn idle_fields(last_active_at: Option<f64>, now: i64) -> (Option<String>, Option<i64>) {
    let Some(at) = last_active_at else {
        return (None, None);
    };
    let Some(dt) = chrono::DateTime::from_timestamp_millis(at as i64) else {
        return (None, None);
    };
    let iso = dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let idle_for_s = ((now as f64 - at) / 1000.0).floor().max(0.0) as i64;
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
    let start = f.metadata()?.len().saturating_sub(max_bytes);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    Ok(buf)
}

/// The last `tail` rows of the screen that the end of a log leaves.
fn render_tail_lines(log_file: &str, max_bytes: u64, tail: usize) -> Option<Vec<String>> {
    let buf = read_file_tail(log_file, max_bytes).ok()?;
    let mut lines = terminal::render(&buf, 50, 200);
    lines.drain(..lines.len().saturating_sub(tail));
    (!buf.is_empty()).then_some(lines)
}

const STREAM_TAIL_BYTES: u64 = 256 * 1024;
/// `MOST_WINDOW_BYTES`
const STREAM_MOST_BYTES: u64 = 16 * 1024 * 1024;
const COST_CHUNK_BYTES: u64 = 1024 * 1024;
/// How far back a session's last cost is looked for here. Further back only the
/// JavaScript is quick: it keeps an index beside the event file.
const COST_SEARCH_BYTES: u64 = 32 * 1024 * 1024;

fn stream_events(rec: &EnrichedRecord) -> String {
    event_file(
        rec.record.log_file.as_deref(),
        &rec.record.cwd,
        &rec.record.pid.to_string(),
    )
}

/// `readState`: state and question by the last event of a stream session that
/// says something about them. The window grows until it is in it.
fn read_stream(rec: &EnrichedRecord) -> Native<(&'static str, Option<String>)> {
    let events = stream_events(rec);
    let mut window = STREAM_TAIL_BYTES;
    loop {
        // One byte more than the window tells whether it cuts a line off.
        let raw = read_file_tail(&events, window + 1).unwrap_or_default();
        let whole = raw.len() as u64 <= window;
        match stream_view(&raw, whole)? {
            None if !whole && window < STREAM_MOST_BYTES => window *= 4,
            view => return Ok(view.unwrap_or(("active", None))),
        }
    }
}

/// `streamSnapshot` of the end of an event file: `whole`, or cut off after its
/// first byte. None when no event in it says what the agent does.
fn stream_view(raw: &[u8], whole: bool) -> Native<Option<(&'static str, Option<String>)>> {
    let mut view = None;
    let newline = |b: &u8| *b == b'\n';
    let mut tail = raw;
    if !whole {
        tail = &raw[1..];
        tail = &tail[tail.iter().position(newline).map_or(0, |i| i + 1)..];
    }
    // An event counts once its line end is written.
    let tail = &tail[..tail.iter().rposition(newline).unwrap_or(0)];
    for event in json_lines(tail)? {
        let text = |name: &str| {
            let value = event.get(name).and_then(Js::as_str).map(str::to_string);
            value.map(Some).ok_or(OnlyJs)
        };
        let (state, question) = match event.get("type").and_then(Js::as_str) {
            Some("turn_start" | "text" | "tool_call" | "tool_result") => ("active", None),
            Some("needs_input") => ("needs_input", text("question")?),
            Some("needs_permission") => {
                let tool = text("tool")?.unwrap_or_default();
                let input = event.get("input").ok_or(OnlyJs)?.stringify();
                ("needs_input", Some(format!("{tool}: {input}")))
            }
            Some("turn_end") => ("idle", None),
            Some("error") => ("stuck", text("message")?),
            _ => continue,
        };
        view = Some((state, question));
    }
    Ok(view)
}

/// `readCumulativeCost`: each turn reports the session's cost so far, so the
/// last one is the total. Read from the end, a piece at a time.
fn stream_cost(events: &str, search: u64, chunk: u64) -> Native<Option<f64>> {
    static COST: Lazy<regex::bytes::Regex> =
        Lazy::new(|| regex::bytes::Regex::new("costUsd").expect("a literal"));
    let Ok(mut file) = fs::File::open(events) else {
        return Ok(None);
    };
    let size = file.metadata().map_err(|_| OnlyJs)?.len();
    let mut end = size;
    // The rest of the line that began before `end`; none yet while no line end
    // was seen, because what follows the last one does not count.
    let mut rest: Option<Vec<u8>> = None;
    while end > 0 {
        if size - end >= search {
            return Err(OnlyJs);
        }
        let from = end.saturating_sub(chunk);
        let mut piece = vec![0; (end - from) as usize];
        file.seek(SeekFrom::Start(from)).map_err(|_| OnlyJs)?;
        file.read_exact(&mut piece).map_err(|_| OnlyJs)?;
        end = from;
        match (rest.take(), piece.iter().rposition(|b| *b == b'\n')) {
            (Some(rest), _) => piece.extend(rest),
            (None, Some(last)) => piece.truncate(last),
            (None, None) => continue,
        }
        let cut = piece.iter().position(|b| *b == b'\n');
        let whole = match (from, cut) {
            (0, _) => &piece[..],
            (_, Some(cut)) => &piece[cut + 1..],
            (_, None) => {
                rest = Some(piece);
                continue;
            }
        };
        if COST.is_match(whole) {
            for line in whole.rsplit(|b| *b == b'\n').filter(|l| COST.is_match(l)) {
                let last = json_lines(line)?.pop();
                let turn = last.filter(|e| e.get("type") == Some(&"turn_end".into()));
                if let Some(cost) = turn.and_then(|e| e.get("costUsd").and_then(Js::as_f64)) {
                    return Ok(Some(cost));
                }
            }
        }
        rest = cut.map(|cut| piece[..cut].to_vec());
    }
    Ok(None)
}

/// Active or idle by output alone (`deriveLiveStatus`), for a live agent.
fn base_state(rec: &EnrichedRecord) -> Native<&'static str> {
    if rec.is_stream() {
        let idle = read_stream(rec)?.0 == "idle";
        return Ok(if idle { "idle" } else { "active" });
    }
    let mtime = rec.log_file().and_then(file_mtime_ms);
    Ok(quiet_state(rec, mtime))
}

/// `TURN_SETTLE_MS` (ts/turnState.ts).
const TURN_SETTLE_MS: f64 = 1500.0;

/// `quietState`: the wrapper saw the turn end (`activity/<pid>.turn`, see
/// ts/turnState.ts), or else the log has been quiet for a minute. The marker
/// only ever makes `idle` come sooner.
fn quiet_state(rec: &EnrichedRecord, mtime: Option<f64>) -> &'static str {
    if turn_says_idle(rec, mtime) {
        "idle"
    } else {
        state_by_mtime(mtime)
    }
}

/// `readTurnState`, which the TypeScript asks only where the agent has a log.
fn turn_of(rec: &EnrichedRecord) -> Option<crate::fifo::TurnState> {
    rec.log_file()?;
    let (agent_id, turn) = crate::fifo::read_turn_state(rec.record.pid)?;
    let ours = match (agent_id.as_deref(), rec.record.agent_id.as_deref()) {
        (Some(theirs), Some(mine)) if !theirs.is_empty() && !mine.is_empty() => theirs == mine,
        _ => turn.since_ms as f64 >= rec.record.started_at as f64,
    };
    ours.then_some(turn)
}

/// `turnSaysIdle`
fn turn_says_idle(rec: &EnrichedRecord, mtime: Option<f64>) -> bool {
    let now = now_ms() as f64;
    turn_of(rec).is_some_and(|turn| {
        turn.idle
            && now - turn.since_ms as f64 >= TURN_SETTLE_MS
            && mtime.is_none_or(|at| now - at >= TURN_SETTLE_MS)
    })
}

/// `endedSince`: a turn ended, and the next one began before anybody looked.
fn ended_since(rec: &EnrichedRecord, since: f64) -> bool {
    let idle = turn_of(rec).and_then(|turn| turn.last_idle);
    let ended = idle.is_some_and(|(start, end)| {
        start as f64 >= since && end as f64 - start as f64 >= TURN_SETTLE_MS
    });
    ended && !rec.is_stream()
}

fn state_by_mtime(mtime: Option<f64>) -> &'static str {
    match mtime {
        Some(at) if now_ms() as f64 - at > IDLE_THRESHOLD_MS as f64 => "idle",
        _ => "active",
    }
}

/// `reachabilityProbeApplies`: a young or busy agent may have no reader yet.
fn probe_applies(rec: &EnrichedRecord, base: &str) -> bool {
    now_ms() - rec.record.started_at > IDLE_THRESHOLD_MS
        && (base == "idle" || rec.log_file().is_none())
}

/// The live agents nothing can be sent to. The check waits a moment, once for
/// all of them.
fn find_unreachable(records: &[EnrichedRecord]) -> Native<HashSet<u32>> {
    let mut suspects = Vec::new();
    for rec in records.iter().filter(|r| r.is_alive()) {
        if probe_applies(rec, base_state(rec)?) {
            suspects.push((rec.record.pid, rec.record.fifo_file.as_deref()));
        }
    }
    let unreachable = stay_unreachable(suspects, UNREACHABLE_CONFIRM_DISPLAY_MS);
    Ok(unreachable.into_iter().map(|(pid, _)| pid).collect())
}

fn stuck_threshold_ms() -> f64 {
    std::env::var("AGENT_YES_STUCK_MS")
        .ok()
        .map(|v| js::to_number(&v))
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or(STUCK_THRESHOLD_MS)
}

fn was_quiet_long(mtime: Option<f64>) -> bool {
    mtime.is_some_and(|at| now_ms() as f64 - at >= stuck_threshold_ms())
}

/// `isAgentStuck`: long silent, with a busy marker still on screen.
fn is_stuck(rec: &EnrichedRecord, screen: Option<&[String]>, mtime: Option<f64>) -> bool {
    was_quiet_long(mtime)
        && screen.is_some_and(|lines| {
            screen::patterns(&rec.record.cli).is_some_and(|p| screen::is_working(lines, &p.working))
        })
}

fn pending_question(rec: &EnrichedRecord, screen: Option<&[String]>) -> Option<Vec<u16>> {
    screen::needs_input(screen?, &screen::patterns(&rec.record.cli)?)
}

type Drawn = (Option<f64>, u64, Option<Vec<String>>);

/// Drawn once for each state of the log: a watch or a wait asks again and again.
fn read_screen(rec: &EnrichedRecord) -> Option<Vec<String>> {
    thread_local! {
        static DRAWN: RefCell<HashMap<String, Drawn>> = RefCell::default();
    }
    let log = rec.log_file()?;
    let file = fs::metadata(log).ok()?;
    let (mtime, len) = (mtime_ms(&file), file.len());
    DRAWN.with(|drawn| {
        let mut drawn = drawn.borrow_mut();
        if let Some((at, of, screen)) = drawn.get(log) {
            if (*at, *of) == (mtime, len) {
                return screen.clone();
            }
        }
        let screen = render_tail_lines(log, SCREEN_TAIL_BYTES, SCREEN_TAIL_ROWS);
        if drawn.len() > 1000 {
            drawn.clear(); // Most of them are of agents that are gone.
        }
        drawn.insert(log.to_string(), (mtime, len, screen.clone()));
        screen
    })
}

#[derive(Debug, Clone)]
struct LiveStateInfo {
    state: &'static str,
    question: Js,
    /// The agent's rendered screen, for a live terminal agent.
    screen: Option<Vec<String>>,
}

/// `deriveLiveState`, for `ay ls` and `ay ps`.
fn derive_live_state(rec: &EnrichedRecord, unreachable: &HashSet<u32>) -> Native<LiveStateInfo> {
    let mut live = LiveStateInfo {
        state: "stopped",
        question: Js::Null,
        screen: None,
    };
    if !rec.is_alive() {
        return Ok(live);
    }
    let cut_off = unreachable.contains(&rec.record.pid);
    if rec.is_stream() {
        if cut_off {
            live.state = "unreachable";
        } else {
            let (state, question) = read_stream(rec)?;
            live.state = state;
            live.question = question.into();
        }
        return Ok(live);
    }
    let mtime = rec.log_file().and_then(file_mtime_ms);
    live.state = quiet_state(rec, mtime);
    live.screen = read_screen(rec);
    let screen = live.screen.as_deref();
    if cut_off {
        live.state = "unreachable";
    } else if rec.record.quota_wait.is_some() {
        live.state = "quota-wait";
    } else if rec.record.unresponsive {
        live.state = "stuck";
    } else if let Some(question) = pending_question(rec, screen) {
        live.state = "needs_input";
        live.question = Js::Units(question);
    } else if live.state == "idle" && is_stuck(rec, screen, mtime) {
        live.state = "stuck";
    }
    Ok(live)
}

// ---------------------------------------------------------------------------
// Agent forest (port of ts/agentTree.ts)
// ---------------------------------------------------------------------------

struct FlatRow<'a> {
    record: &'a EnrichedRecord,
    prefix: String,
    depth: usize,
}

fn flatten_forest(records: &[EnrichedRecord]) -> Vec<FlatRow<'_>> {
    let links = records.iter().map(|r| Link {
        wrapper: r.record.wrapper_pid,
        parent: r.record.parent_pid,
    });
    let branches = draw_forest(&links.collect::<Vec<_>>()).into_iter();
    let row = |branch: Branch| FlatRow {
        record: &records[branch.index],
        prefix: branch.prefix,
        depth: branch.depth,
    };
    branches.map(row).collect()
}

/// What makes an agent the child of another: its parent is that one's wrapper.
struct Link {
    wrapper: Option<u32>,
    parent: Option<u32>,
}

/// Where the agent `index` is in the drawing.
struct Branch {
    index: usize,
    prefix: String,
    depth: usize,
}

fn draw_forest(links: &[Link]) -> Vec<Branch> {
    let n = links.len();
    let mut by_wrapper: HashMap<u32, usize> = HashMap::new();
    for (idx, link) in links.iter().enumerate() {
        if let Some(w) = link.wrapper.filter(|&w| w > 0) {
            by_wrapper.insert(w, idx);
        }
    }

    let mut children: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut roots: Vec<usize> = Vec::new();
    for (idx, link) in links.iter().enumerate() {
        if let Some(p) = link.parent.filter(|&p| p > 0) {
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
    fn walk(
        idx: usize,
        ancestors_last: &[bool],
        children: &[Vec<usize>],
        visited: &mut [bool],
        rows: &mut Vec<Branch>,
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
        rows.push(Branch {
            index: idx,
            prefix,
            depth,
        });
        let kids = &children[idx];
        for (i, &c) in kids.iter().enumerate() {
            let mut next = ancestors_last.to_vec();
            next.push(i + 1 == kids.len());
            walk(c, &next, children, visited, rows);
        }
    }
    for r in roots {
        walk(r, &[], &children, &mut visited, &mut rows);
    }
    rows
}

// ---------------------------------------------------------------------------
// Git & badge helpers for `ay ls`
// ---------------------------------------------------------------------------

/// `gitStatusOnce` for each of the directories. Many are asked at the same time
/// and each git gets 2 s, so that a dead mount does not hold up the table.
fn git_status(workdirs: HashSet<String>) -> HashMap<String, GitInfo> {
    enum Place {
        BoxClone(GitInfo),
        Repository(String),
    }
    let places = ask_each(workdirs, |dir| {
        if let Some(known) = git_look::in_box_clone(Path::new(dir)) {
            return Some(Place::BoxClone(known));
        }
        let show_root = ["rev-parse", "--show-toplevel"];
        let root = git_look::git(&show_root, Path::new(dir), Some(GIT_TIMEOUT))?;
        let root = js::trim(&root);
        (!root.is_empty()).then(|| Place::Repository(root.to_string()))
    });
    let roots = places.values().filter_map(|place| match place {
        Place::Repository(root) => Some(root.clone()),
        Place::BoxClone(_) => None,
    });
    let infos = ask_each(roots.collect(), |root| {
        let status = ["status", "--porcelain=v2", "--branch"];
        let out = git_look::git(&status, Path::new(root), Some(GIT_TIMEOUT))?;
        Some(parse_porcelain_v2(&out))
    });
    places
        .into_iter()
        .filter_map(|(dir, place)| {
            let info = match place {
                Place::BoxClone(info) => info,
                Place::Repository(root) => infos.get(&root)?.clone(),
            };
            Some((dir, info))
        })
        .collect()
}

const GIT_TIMEOUT: Duration = Duration::from_secs(2);
/// How many run at the same time. Each needs a few open files and two threads,
/// and a process may be allowed no more than 256 files.
const MOST_GITS: usize = 16;

/// The answers for the directories, of a question that takes no longer than a
/// git does. One that takes longer all the same makes room for the next.
fn ask_each<T, F>(dirs: HashSet<String>, ask: F) -> HashMap<String, T>
where
    T: Send + 'static,
    F: Fn(&str) -> Option<T> + Clone + Send + 'static,
{
    let limit = GIT_TIMEOUT + Duration::from_millis(200);
    let (tx, answers) = mpsc::channel();
    let mut waiting: Vec<String> = dirs.into_iter().collect();
    let mut asked: HashMap<String, Instant> = HashMap::new();
    let mut found = HashMap::new();
    loop {
        while asked.len() < MOST_GITS {
            let Some(dir) = waiting.pop() else {
                break;
            };
            let (tx, ask, of) = (tx.clone(), ask.clone(), dir.clone());
            // Not joined: even starting a process in a dead mount can hang.
            let thread = std::thread::Builder::new().spawn(move || {
                let out = ask(&of);
                let _ = tx.send((of, out));
            });
            if thread.is_ok() {
                asked.insert(dir, Instant::now());
            } else if !asked.is_empty() {
                // No thread to be had: once one of the others has ended.
                waiting.push(dir);
                break;
            }
        }
        let Some(first) = asked.values().min() else {
            return found;
        };
        match answers.recv_timeout(limit.saturating_sub(first.elapsed())) {
            Ok((dir, out)) => {
                asked.remove(&dir);
                found.extend(out.map(|out| (dir, out)));
            }
            Err(_) => asked.retain(|_, since| since.elapsed() < limit),
        }
    }
}

/// `badgeLabel` in `ts/badges.ts`. Another machine can have some of its own.
fn badge_label(id: &str) -> &str {
    let (base, captured) = id.split_once(':').unwrap_or((id, ""));
    match base {
        "goal-active" => "goal",
        "session-limit" => "limit",
        "retrying" => "retry",
        "typing" => "typing",
        "shells" | "monitors" | "bg-agents" | "pr" => captured,
        _ => id,
    }
}

fn git_label(g: Option<&GitInfo>) -> String {
    let Some(g) = g else {
        return String::new();
    };
    let tags = [
        ("±", g.changed),
        ("⑂", g.pins),
        ("⊙", g.sub_dirty),
        ("↑", g.ahead),
        ("↓", g.behind),
    ];
    let there = tags.into_iter().filter(|(_, n)| *n > Some(0));
    let there = there.filter_map(|(mark, n)| Some(format!("{mark}{}", n?)));
    there.collect::<Vec<_>>().join(" ")
}

fn local_hhmm(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%H:%M").to_string(),
        None => "??:??".to_string(),
    }
}

fn pad_end(s: &str, width: usize) -> String {
    format!("{s}{}", " ".repeat(width.saturating_sub(js::len(s))))
}

fn pad_start(s: &str, width: usize) -> String {
    format!("{}{s}", " ".repeat(width.saturating_sub(js::len(s))))
}

/// The width of a column: its widest cell, at least `min`.
fn widest<'a>(min: usize, cells: impl Iterator<Item = &'a str>) -> usize {
    cells.map(js::len).fold(min, usize::max)
}

/// `s.length <= n ? s : s.slice(0, n - 1) + "…"`
fn truncate(units: &[u16], n: usize) -> String {
    if units.len() <= n {
        js::printed(units)
    } else {
        format!("{}…", js::printed(&units[..n - 1]))
    }
}

/// `process.stdout.columns ?? 120`
fn terminal_width() -> Native<usize> {
    if !std::io::stdout().is_terminal() {
        return Ok(120);
    }
    #[cfg(unix)]
    {
        // SAFETY: winsize is plain integers, and TIOCGWINSZ fills it in.
        let mut size: libc::winsize = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut size) };
        if rc == 0 && size.ws_col > 0 {
            return Ok(usize::from(size.ws_col));
        }
    }
    Err(OnlyJs)
}

// ---------------------------------------------------------------------------
// 1. `ay ls` / `ay list`
// ---------------------------------------------------------------------------

const LS: Shape = Shape {
    flags: &[
        "--all",
        "--active",
        "--json",
        "--latest",
        "--local",
        "--all-remotes",
        "--watch",
        "-w",
    ],
    texts: &["--idle-over", "--cwd", "--interval"],
    counts: &[],
};

fn ls_json_row(
    r: &EnrichedRecord,
    live: &LiveStateInfo,
    cost_usd: Option<f64>,
    last_active_at: Option<f64>,
    now: i64,
) -> JsObj {
    let (last_active, idle_for_s) = idle_fields(last_active_at, now);
    let mut row = r
        .listed()
        .with("state", live.state)
        .with("question", live.question.clone())
        .with("last_active", last_active)
        .with("idle_for_s", idle_for_s);
    if r.is_stream() {
        row.set("cost_usd", cost_usd);
    }
    row
}

fn filter_idle_over_records(
    records: Vec<EnrichedRecord>,
    last_active: &HashMap<u32, f64>,
    min_ms: i64,
    now: i64,
) -> Vec<EnrichedRecord> {
    records
        .into_iter()
        .filter(|r| {
            r.is_alive()
                && last_active
                    .get(&r.record.pid)
                    .is_some_and(|&at| now as f64 - at >= min_ms as f64)
        })
        .collect()
}

pub fn run_ls(args: &[String]) -> CliOutcome {
    outcome(list(args))
}

fn list(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &LS)?;
    let json_out = argv.has("--json");
    let latest = argv.has("--latest");

    // A plain duration is read here; the `ms` package knows more spellings.
    let idle_over_ms = match argv.text("--idle-over") {
        None => None,
        Some(raw) => {
            let number = raw.trim_end_matches(|c: char| c.is_ascii_lowercase());
            let plain = matches!(
                &raw[number.len()..],
                "" | "ms" | "s" | "m" | "h" | "d" | "w"
            ) && number.starts_with(|c: char| c.is_ascii_digit())
                && number.ends_with(|c: char| c.is_ascii_digit())
                && number.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                && number.matches('.').count() <= 1;
            if !plain {
                return Err(OnlyJs);
            }
            match parse_idle_over(raw) {
                Some(ms) => Some(ms),
                None => {
                    write_stderr(&format!(
                        "ay ls: --idle-over wants a duration like 90m, 3h or 7d, got \"{raw}\"\n"
                    ));
                    return Ok(2);
                }
            }
        }
    };

    let watches = argv.has("--watch") || argv.has("-w");
    if idle_over_ms.is_some() && watches {
        write_stderr("ay ls: --idle-over does not combine with --hosts or --watch\n");
        return Ok(2);
    }

    let keyword = argv.keyword();
    let aliases = configured_remote_aliases();
    stay_local(keyword.as_deref(), &aliases)?;
    let opts = ListOpts {
        all: argv.has("--all"),
        active: argv.has("--active"),
        latest,
        cwd_scope: argv.cwd_scope(),
    };
    if watches {
        return watch::watch(keyword.as_deref(), &opts, &argv);
    }
    let here = matches!(keyword.as_deref(), Some("." | "./"));
    let only_here = here || latest || argv.has("--local");
    let all_machines = argv.has("--all-remotes");
    if !only_here && (all_machines || !json_out) {
        let remotes = fleet::saved()?;
        if all_machines || !remotes.is_empty() {
            let asked = fleet::Asked {
                keyword: keyword.as_deref(),
                all: opts.all,
                active: opts.active,
                idle_over_ms,
                json: json_out,
            };
            return fleet::list(&remotes, &asked);
        }
    }

    let now = now_ms();
    let mut records = list_records(keyword.as_deref(), &opts)?;
    let last_active: HashMap<u32, f64> = records
        .iter()
        .map(|r| (r.record.pid, derive_last_active_at(&r.record)))
        .collect();
    if let Some(min_ms) = idle_over_ms {
        records = filter_idle_over_records(records, &last_active, min_ms, now);
    }
    // The TypeScript only honours --latest together with --idle-over; its help
    // promises what is done here.
    if latest {
        records.truncate(1);
    }

    if records.is_empty() && !json_out {
        write_stderr(&match (idle_over_ms, keyword) {
            (Some(ms), _) => {
                format!(
                    "no running agents idle for {} or more\n",
                    humanize_age(ms as f64)
                )
            }
            (None, Some(kw)) => format!("no running agents matched \"{kw}\"\n"),
            (None, None) => "no running agents\n".to_string(),
        });
        return Ok(0);
    }

    let cost_usd = |r: &EnrichedRecord| {
        if r.is_stream() {
            stream_cost(&stream_events(r), COST_SEARCH_BYTES, COST_CHUNK_BYTES)
        } else {
            Ok(None)
        }
    };
    let unreachable = find_unreachable(&records)?;
    if json_out {
        // Whether this may be printed is for the JavaScript to say. For now it
        // does print it; PR #763 brings the field and takes it out there.
        if records
            .iter()
            .any(|r| r.raw.get("sender_token_hash").is_some())
        {
            return Err(OnlyJs);
        }
        let mut rows = Vec::with_capacity(records.len());
        for r in &records {
            let live = derive_live_state(r, &unreachable)?;
            let at = last_active.get(&r.record.pid).copied();
            rows.push(ls_json_row(r, &live, cost_usd(r)?, at, now));
        }
        write_stdout(&format!("{}\n", Js::from(rows).stringify_pretty()));
        return Ok(0);
    }

    struct Row<'a> {
        record: &'a EnrichedRecord,
        prefix: String,
        live: LiveStateInfo,
        cells: [String; 6],
    }
    let mut rows = Vec::with_capacity(records.len());
    for flat in flatten_forest(&records) {
        let r = flat.record;
        let mut live = derive_live_state(r, &unreachable)?;
        if live.state != "stopped" && r.is_stream() {
            live.screen = read_screen(r);
        }
        let at = last_active.get(&r.record.pid).copied();
        let age = now as f64 - at.unwrap_or(r.record.started_at as f64);
        let cost =
            cost_usd(r)?.map_or_else(|| "-".to_string(), |c| format!("${}", js::to_fixed(c, 4)));
        rows.push(Row {
            cells: [
                r.record.pid.to_string(),
                match &r.record.codex_profile {
                    Some(alias) => format!("{}@{alias}", r.record.cli),
                    None => r.record.cli.clone(),
                },
                live.state.to_string(),
                humanize_age(age),
                cost,
                cwd_label(r),
            ],
            record: r,
            prefix: flat.prefix,
            live,
        });
    }

    const HEADER: [&str; 6] = ["PID", "CLI", "STATUS", "IDLE", "COST", "CWD"];
    let mut widths: [usize; 6] =
        std::array::from_fn(|c| widest(HEADER[c].len(), rows.iter().map(|r| r.cells[c].as_str())));
    // The text column gets what the others leave, with STATUS as wide as the
    // stored states; the table then makes room for the live ones too.
    let stored = widest(6, records.iter().map(|r| r.record.status.as_str()));
    let fixed: usize = widths.iter().sum::<usize>() - widths[2] + stored + 6 * 2;
    let text_width = terminal_width()?.saturating_sub(fixed + 1).max(20);
    widths[2] = widths[2].max(stored);

    let notes = read_notes()?;
    let live_rows = rows.iter().filter(|r| r.live.state != "stopped");
    let git = git_status(live_rows.map(|r| r.record.workdir.clone()).collect());
    let line = |cells: [&str; 6], label: &str| {
        let padded: Vec<String> = cells
            .iter()
            .zip(widths)
            .map(|(cell, width)| pad_end(cell, width))
            .collect();
        format!("{}  {label}\n", padded.join("  "))
    };
    let mut out = line(HEADER, "NOTE/PROMPT");
    for row in &rows {
        let r = row.record;
        let alive = row.live.state != "stopped";
        let deco = if alive {
            let badges = badges(r, &row.live);
            decorations(task_counts(r), &badges, git.get(&r.workdir))
        } else {
            String::new()
        };
        let budget = text_width
            .saturating_sub(js::len(&row.prefix) + js::len(&deco))
            .max(8);
        let note = notes.get(&r.record.pid);
        let text: Vec<u16> = match (note, &r.record.quota_wait) {
            (Some(note), _) => note.encode_utf16().collect(),
            (None, Some(wait)) if row.live.state == "quota-wait" => {
                quota_wait_label(wait).encode_utf16().collect()
            }
            _ => {
                let doing = row.live.screen.as_deref().and_then(screen::activity);
                let prompt = r.record.prompt.as_deref().filter(|p| !p.is_empty());
                doing.unwrap_or_else(|| {
                    prompt
                        .map(|p| format!("→ {p}").encode_utf16().collect())
                        .unwrap_or_default()
                })
            }
        };
        let label = format!(
            "{}{}{deco}{}",
            row.prefix,
            if note.is_some() { "* " } else { "" },
            truncate(&text, budget)
        );
        out.push_str(&line(
            std::array::from_fn(|c| row.cells[c].as_str()),
            &label,
        ));
    }
    write_stdout(&out);

    let mut hints = String::from("\n");
    if let Some(row) = rows.iter().find(|r| r.live.state != "stopped") {
        let pid = &row.cells[0];
        hints.push_str(&format!(
            "  ay status {pid}                # JSON status snapshot (+ question)\n\
             \x20 ay status {pid} --watch        # stream state changes as JSON\n\
             \x20 ay status {pid} --wait         # block until it needs you (needs_input|idle|stopped)\n\
             \x20 ay tail {pid}                  # view latest output\n\
             \x20 ay tail -f {pid}               # follow live output\n\
             \x20 ay send {pid} \"next: ...\"      # send a prompt (keyword: pid, cwd, or prompt substring)\n\
             \x20 ay send {pid} \"\" --code=ctrl-c # interrupt\n\
             \x20 ay note {pid} \"what it's doing\" # set a note\n\
             \x20 ay ls --json                           # machine-readable list for scripts/agents\n",
        ));
    }
    if let Some(row) = rows.iter().find(|r| r.live.state == "stopped") {
        hints.push_str(&format!(
            "  ay restart {}             # restart stopped agent\n",
            row.cells[0]
        ));
    }
    write_stderr(&hints);
    Ok(0)
}

/// `extractTaskCounts`: how many are done, of how many.
fn task_counts(r: &EnrichedRecord) -> Option<(usize, usize)> {
    let raw = read_file_tail(r.log_file()?, TASKS_TAIL_BYTES).ok()?;
    let rows = screen::may_hold_tasks(&raw).then(|| terminal::render(&raw, 50, 200))?;
    screen::task_counts(&rows)
}

/// The status flags on an agent's screen, and whether its user is typing.
fn badges(r: &EnrichedRecord, live: &LiveStateInfo) -> Vec<String> {
    let mut badges = live.screen.as_deref().map(match_badges).unwrap_or_default();
    if is_user_typing(r.record.pid) {
        badges.push(TYPING_BADGE.to_string());
    }
    badges
}

/// Task progress, status flags, branch and git counts, each with a space after.
fn decorations(tasks: Option<(usize, usize)>, badges: &[String], git: Option<&GitInfo>) -> String {
    let mut parts = Vec::new();
    parts.extend(tasks.map(|(done, total)| format!("{done}/{total}")));
    parts.extend(badges.iter().map(|b| badge_label(b).to_string()));
    let branch = git.and_then(|g| g.branch.as_deref());
    parts.extend(branch.map(|b| format!("⎇{b}")));
    parts.push(git_label(git));
    let parts = parts.iter().filter(|p| !p.is_empty());
    parts.map(|p| format!("{p} ")).collect()
}

/// `quotaWaitLabel`
fn quota_wait_label(wait: &crate::pid_store::QuotaWaitRecord) -> String {
    let tries = if wait.attempt > 0 {
        format!(", {} failed", wait.attempt)
    } else {
        String::new()
    };
    format!(
        "⏳ quota cap, back ~{} (next resend {}{tries})",
        local_hhmm(wait.until),
        local_hhmm(wait.next_at),
    )
}

// ---------------------------------------------------------------------------
// 2. `ay ps`
// ---------------------------------------------------------------------------

const PS: Shape = Shape {
    flags: &["--all", "--json", "--tree"],
    texts: &["--sort", "--interval", "--cwd"],
    counts: &[],
};

fn human_bytes(bytes: Option<f64>) -> String {
    let Some(bytes) = bytes else {
        return "-".to_string();
    };
    // `Math.round`
    let round = |v: f64| js::number((v + 0.5).floor());
    for (scale, suffix) in [
        (1024.0 * 1024.0 * 1024.0, "Gi"),
        (1024.0 * 1024.0, "Mi"),
        (1024.0, "Ki"),
    ] {
        if bytes >= scale {
            let v = bytes / scale;
            let v = if v >= 100.0 {
                round(v)
            } else {
                js::to_fixed(v, 1)
            };
            return format!("{v}{suffix}");
        }
    }
    format!("{}B", round(bytes))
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

/// `systemStats` in `ts/procStats.ts`.
struct SystemSnapshot {
    ncpu: usize,
    load: Option<[f64; 3]>,
    mem_total: f64,
    mem_available: f64,
    swap_total: Option<f64>,
    swap_free: Option<f64>,
    zombies: usize,
}

fn read_loadavg() -> Option<[f64; 3]> {
    if let Ok(raw) = fs::read_to_string("/proc/loadavg") {
        let mut fields = raw.split_whitespace().map(|f| f.parse::<f64>().ok());
        let mut next = || fields.next().flatten();
        if let (Some(a), Some(b), Some(c)) = (next(), next(), next()) {
            return Some([a, b, c]);
        }
    }
    #[cfg(unix)]
    {
        let mut avg = [0.0f64; 3];
        // SAFETY: getloadavg writes at most 3 doubles into avg.
        let n = unsafe { libc::getloadavg(avg.as_mut_ptr(), 3) };
        if n == 3 && avg.iter().any(|v| *v > 0.0) {
            return Some(avg);
        }
    }
    None
}

/// `os.cpus().length`: every CPU the machine has online, not just the ones
/// this process may use.
fn cpu_count() -> usize {
    let listed = fs::read_to_string("/proc/stat").map_or(0, |raw| {
        raw.lines()
            .filter_map(|l| l.strip_prefix("cpu"))
            .filter(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
            .count()
    });
    #[cfg(unix)]
    if listed == 0 {
        // SAFETY: sysconf only reads a configuration value.
        let n = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
        return usize::try_from(n).unwrap_or(1).max(1);
    }
    if listed > 0 {
        return listed;
    }
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

fn count_zombies() -> usize {
    if cfg!(target_os = "linux") {
        let Ok(entries) = fs::read_dir("/proc") else {
            return 0;
        };
        return entries
            .flatten()
            .filter(|e| {
                let name = e.file_name();
                name.as_encoded_bytes().iter().all(u8::is_ascii_digit)
                    && fs::read(e.path().join("stat")).is_ok_and(|stat| {
                        let close = stat.iter().rposition(|b| *b == b')');
                        close.is_some_and(|i| stat.get(i + 2) == Some(&b'Z'))
                    })
            })
            .count();
    }
    own_env(&mut Command::new("ps"))
        .args(["-eo", "pid=,state="])
        .output()
        .map_or(0, |out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|l| l.split_whitespace().nth(1) == Some("Z"))
                .count()
        })
}

fn collect_system_snapshot() -> SystemSnapshot {
    let meminfo = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let kib = |name: &str| {
        let line = meminfo.lines().find_map(|l| l.strip_prefix(name))?;
        let digits = line.strip_prefix(':')?.split_whitespace().next()?;
        digits.parse::<f64>().ok().map(|n| n * 1024.0)
    };
    let os = host_stats::mem_stats();
    SystemSnapshot {
        ncpu: cpu_count(),
        load: read_loadavg(),
        mem_total: kib("MemTotal").unwrap_or(os.total as f64),
        mem_available: kib("MemAvailable").unwrap_or(os.free as f64),
        swap_total: kib("SwapTotal"),
        swap_free: kib("SwapFree"),
        zombies: count_zombies(),
    }
}

fn format_system_line(sys: &SystemSnapshot) -> String {
    let mut bits = Vec::new();
    if let Some([one, five, fifteen]) = sys.load {
        bits.push(format!(
            "load {} {} {} ({} cpu, {}x)",
            js::to_fixed(one, 2),
            js::to_fixed(five, 2),
            js::to_fixed(fifteen, 2),
            sys.ncpu,
            js::to_fixed(one / sys.ncpu.max(1) as f64, 1)
        ));
    }
    bits.push(format!(
        "mem {}/{}",
        human_bytes(Some(sys.mem_total - sys.mem_available)),
        human_bytes(Some(sys.mem_total))
    ));
    if let Some(total) = sys.swap_total.filter(|t| *t > 0.0) {
        // A full swap is one allocation away from the OOM killer.
        let full = sys.swap_free.is_some_and(|f| f <= 0.0);
        bits.push(format!(
            "swap {}/{}{}",
            human_bytes(sys.swap_free.map(|f| total - f)),
            human_bytes(Some(total)),
            if full { " FULL" } else { "" }
        ));
    }
    if sys.zombies > 0 {
        bits.push(format!("zombies {}", sys.zombies));
    }
    bits.join("   ")
}

/// A snapshot and the middle of the time it took.
fn timed_snapshot(epoch: Instant) -> (HashMap<u32, ProcSample>, f64) {
    let start = epoch.elapsed().as_secs_f64();
    let procs = snapshot_procs();
    (procs, (start + epoch.elapsed().as_secs_f64()) / 2.0)
}

pub fn run_ps(args: &[String]) -> CliOutcome {
    outcome(usage_by_agent(args))
}

fn usage_by_agent(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &PS)?;
    let json_out = argv.has("--json");
    let tree = argv.has("--tree");
    let sort_key = argv.text("--sort").unwrap_or("rss");
    if !["rss", "cpu", "procs", "pid"].contains(&sort_key) {
        return Err(OnlyJs);
    }
    let interval_secs: f64 = match argv.text("--interval") {
        None => 1.0,
        Some(v) if v.len() <= 15 && v.bytes().all(|b| b.is_ascii_digit() || b == b'.') => {
            v.parse().map_err(|_| OnlyJs)?
        }
        Some(_) => return Err(OnlyJs),
    };

    let keyword = argv.keyword();
    let records = list_records(
        keyword.as_deref(),
        &ListOpts {
            all: argv.has("--all"),
            active: false,
            latest: false,
            cwd_scope: argv.cwd_scope(),
        },
    )?;

    if records.is_empty() {
        write_stderr(&match keyword {
            Some(kw) => format!("no agents matched \"{kw}\"\n"),
            None => "no running agents\n".to_string(),
        });
        return Ok(0);
    }

    let flat = flatten_forest(&records);
    let unreachable = find_unreachable(&records)?;

    let epoch = Instant::now();
    let (first, first_at) = timed_snapshot(epoch);
    std::thread::sleep(Duration::from_secs_f64(interval_secs.max(0.1)));
    let (second, second_at) = timed_snapshot(epoch);
    let elapsed = (second_at - first_at).max(0.001);

    let kids = build_child_index(&second);
    let mut claimed: HashSet<u32> = HashSet::new();
    let mut tree_map: HashMap<u32, RolledTree> = HashMap::new();

    // Claim deepest-first so a parent does not swallow a nested subagent.
    for f in flat.iter().rev() {
        let pid = f.record.record.pid;
        let members = descendants_of(pid, &kids, &claimed);
        tree_map.insert(pid, rollup_members(&members, &first, &second, elapsed));
        claimed.extend(members);
    }

    let unattributed_pids: HashSet<u32> = second
        .keys()
        .copied()
        .filter(|p| !claimed.contains(p))
        .collect();
    let unattributed = rollup_members(&unattributed_pids, &first, &second, elapsed);

    // The trees this very command runs in (Linux only, as in `isSelfTree`).
    let mut own_pids = vec![std::process::id()];
    own_pids.extend(own_ancestors().unwrap_or_default());

    struct PsRow<'a> {
        record: &'a PidRecord,
        status: &'static str,
        stats: RolledTree,
        own: bool,
        prefix: String,
        depth: usize,
        subtree: Option<RolledTree>,
    }

    let mut rows: Vec<PsRow> = Vec::with_capacity(flat.len());
    for f in &flat {
        let record = &f.record.record;
        rows.push(PsRow {
            record,
            status: derive_live_state(f.record, &unreachable)?.state,
            stats: tree_map.get(&record.pid).cloned().unwrap_or_default(),
            own: record.pid > 1 && own_pids.contains(&record.pid),
            prefix: f.prefix.clone(),
            depth: f.depth,
            subtree: None,
        });
    }

    if tree {
        for i in 0..rows.len() {
            let below = rows[i + 1..]
                .iter()
                .take_while(|r| r.depth > rows[i].depth)
                .count();
            if below > 0 {
                let mut sum = rows[i].stats.clone();
                for r in &rows[i + 1..=i + below] {
                    sum.rss += r.stats.rss;
                    sum.cpu_percent += r.stats.cpu_percent;
                    sum.procs += r.stats.procs;
                }
                rows[i].subtree = Some(sum);
            }
        }
    } else {
        match sort_key {
            "cpu" => rows.sort_by(|a, b| b.stats.cpu_percent.total_cmp(&a.stats.cpu_percent)),
            "procs" => rows.sort_by_key(|r| std::cmp::Reverse(r.stats.procs)),
            "pid" => rows.sort_by_key(|r| r.record.pid),
            _ => rows.sort_by_key(|r| std::cmp::Reverse(r.stats.rss)),
        }
    }

    let sys = collect_system_snapshot();

    if json_out {
        let round2 = |v: f64| js::to_fixed(v, 2).parse::<f64>().unwrap_or(0.0);
        let agents: Vec<JsObj> = rows
            .iter()
            .map(|r| {
                JsObj::new()
                    .with("pid", r.record.pid)
                    .with("cli", r.record.cli.as_str())
                    .with("status", r.status)
                    .with("cwd", r.record.cwd.as_str())
                    .with("rssBytes", r.stats.rss as f64)
                    .with("cpuPercent", round2(r.stats.cpu_percent))
                    .with("procs", r.stats.procs)
                    .with("self", r.own)
            })
            .collect();
        let payload = JsObj::new()
            .with(
                "system",
                JsObj::new()
                    .with("load", sys.load.map(|l| l.to_vec()))
                    .with("ncpu", sys.ncpu)
                    .with("memTotalBytes", sys.mem_total)
                    .with("memAvailableBytes", sys.mem_available)
                    .with("swapTotalBytes", sys.swap_total)
                    .with("swapFreeBytes", sys.swap_free)
                    .with("zombies", sys.zombies),
            )
            .with("agents", agents)
            .with(
                "unattributed",
                JsObj::new()
                    .with("rssBytes", unattributed.rss as f64)
                    .with("cpuPercent", round2(unattributed.cpu_percent))
                    .with("procs", unattributed.procs),
            );
        write_stdout(&format!("{}\n", Js::Obj(payload).stringify_pretty()));
        return Ok(0);
    }

    // One line per agent: PID, CLI, STATUS, then numbers (with --tree also the
    // sums over each agent's subagents), REPO, and the path last, unpadded.
    let numbers = |s: &RolledTree| {
        [
            js::to_fixed(s.cpu_percent, 1),
            human_bytes(Some(s.rss as f64)),
            s.procs.to_string(),
        ]
    };
    let cells = |names: [String; 3], own: [String; 3], sums: [String; 3], repo: String| {
        let sums = if tree { sums.to_vec() } else { Vec::new() };
        [names.to_vec(), own.to_vec(), sums, vec![repo]].concat()
    };
    let text = |words: [&str; 3]| words.map(str::to_string);
    let mut table = vec![(
        cells(
            text(["PID", "CLI", "STATUS"]),
            text([" CPU%", "  RSS", "PROCS"]),
            text(["ΣCPU%", " ΣRSS", "ΣPROCS"]),
            "REPO".to_string(),
        ),
        "CWD".to_string(),
    )];
    for r in &rows {
        let rails = if tree { r.prefix.as_str() } else { "" };
        table.push((
            cells(
                [
                    format!("{rails}{}", r.record.pid),
                    r.record.cli.clone(),
                    r.status.to_string(),
                ],
                numbers(&r.stats),
                r.subtree.as_ref().map(numbers).unwrap_or_default(),
                repo_label(&r.record.cwd),
            ),
            format!(
                "{}{}",
                shorten_path(&r.record.cwd),
                if r.own { "  ← this session" } else { "" }
            ),
        ));
    }
    if unattributed.procs > 0 {
        table.push((
            cells(
                text(["-", "unmanaged", "-"]),
                numbers(&unattributed),
                Default::default(),
                "-".to_string(),
            ),
            "-".to_string(),
        ));
    }
    let columns = table[0].0.len();
    let widths: Vec<usize> = (0..columns)
        .map(|c| widest(0, table.iter().map(|(cells, _)| cells[c].as_str())))
        .collect();
    let mut out = format!(" {}\n\n", format_system_line(&sys));
    for (cells, path) in &table {
        for (c, cell) in cells.iter().enumerate() {
            let names = c < 3 || c + 1 == columns;
            let pad = if names { pad_end } else { pad_start };
            out.push_str(&pad(cell, widths[c]));
            out.push_str("  ");
        }
        out.push_str(path);
        out.push('\n');
    }
    write_stdout(&out);
    Ok(0)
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

/// `snapshotStatus`. Its rules are close to `derive_live_state`, not the same:
/// a question outlives a state that is put over it.
fn status_snapshot(rec: &EnrichedRecord) -> Native<JsObj> {
    let mut state = "stopped";
    let mut question = Js::Null;
    let mut activity = Js::Null;
    let mut mtime = None;
    if rec.is_alive() {
        let unreachable = find_unreachable(std::slice::from_ref(rec))?;
        let cut_off = unreachable.contains(&rec.record.pid);
        if rec.is_stream() {
            let live = derive_live_state(rec, &unreachable)?;
            state = live.state;
            question = live.question;
            mtime = file_mtime_ms(&stream_events(rec));
        } else {
            mtime = rec.log_file().and_then(file_mtime_ms);
            state = quiet_state(rec, mtime);
            let screen = read_screen(rec);
            let screen = screen.as_deref();
            if let Some(units) = screen.and_then(screen::activity) {
                activity = Js::Units(units);
            }
            if let Some(units) = pending_question(rec, screen) {
                state = "needs_input";
                question = Js::Units(units);
            } else if state == "idle" && is_stuck(rec, screen, mtime) {
                state = "stuck";
            }
            if rec.record.unresponsive {
                state = "stuck";
            }
        }
        if rec.record.quota_wait.is_some() {
            state = "quota-wait";
        }
        if cut_off && !rec.is_stream() {
            state = "unreachable";
            question = Js::Null;
        }
    }
    Ok(JsObj::new()
        .with("pid", rec.record.pid)
        .with("agent_id", rec.record.agent_id.clone())
        .with("cli", rec.record.cli.as_str())
        .with("cwd", rec.record.cwd.as_str())
        .with("workdir", rec.workdir.as_str())
        .with("workdir_source", rec.workdir_source)
        .with("state", state)
        .with("activity", activity)
        .with("question", question)
        .with("note", read_notes()?.remove(&rec.record.pid))
        .with("log_mtime_ms", mtime)
        .with("started_at", rec.record.started_at)
        .with("age_ms", now_ms() - rec.record.started_at)
        .with_copied("exit_code", &rec.raw, "exit_code")
        .with_copied("exit_reason", &rec.raw, "exit_reason")
        .with("log_file", rec.record.log_file.clone()))
}

const STATUS: Shape = Shape {
    flags: &[
        "-h",
        "--help",
        "--json",
        "--all",
        "--latest",
        "--wait",
        "--wait-idle",
        "--watch",
        "-w",
    ],
    texts: &["--cwd", "--timeout", "--interval"],
    counts: &[],
};

/// A command that looks again and again, as `--interval` and `--timeout` say.
struct Wait {
    interval_ms: f64,
    timeout_ms: Option<f64>,
    began: f64,
    waited: Option<Waited>,
}

/// What an `ay` before this one did of a wait. (`takeWaited` in ts/subcommands.ts.)
struct Waited {
    /// The agent that it looks at.
    pid: String,
    ms: f64,
    /// What a watch printed last.
    printed: Option<JsObj>,
}

impl Waited {
    /// It stays in the environment, for the JavaScript if that has to go on.
    fn read() -> Native<Option<Self>> {
        let Ok(text) = std::env::var("AGENT_YES_WAITED") else {
            return Ok(None);
        };
        match js::parse(&text) {
            js::Parsed::Value(waited) => Ok(waited.as_obj().and_then(Self::from)),
            js::Parsed::Invalid => Ok(None),
            js::Parsed::OnlyJs => Err(OnlyJs),
        }
    }

    fn from(waited: &JsObj) -> Option<Self> {
        let number = |key| waited.get(key).and_then(Js::as_f64);
        Some(Self {
            pid: number("pid").filter(|pid| *pid > 0.0).map(js::number)?,
            ms: number("ms").filter(|ms| *ms >= 0.0)?,
            printed: waited.get("printed").and_then(Js::as_obj).cloned(),
        })
    }
}

impl Wait {
    fn begin(argv: &Args) -> Native<Self> {
        let seconds = argv.text("--interval").map_or(Ok(2.0), decimal)?;
        let waited = Waited::read()?;
        Ok(Self {
            interval_ms: (seconds * 1000.0).max(500.0),
            timeout_ms: argv.text("--timeout").map(milliseconds).transpose()?,
            began: now_ms() as f64 - waited.as_ref().map_or(0.0, |waited| waited.ms),
            waited,
        })
    }

    /// The agent that is waited for already, or the one that is asked for.
    fn agent<'a>(&'a self, keyword: &'a str) -> &'a str {
        self.waited.as_ref().map_or(keyword, |waited| &waited.pid)
    }

    /// By the clock: the time that a computer sleeps counts too.
    fn ms(&self) -> f64 {
        now_ms() as f64 - self.began
    }

    fn is_over(&self) -> bool {
        self.timeout_ms.is_some_and(|limit| self.ms() >= limit)
    }

    fn sleep(&self) {
        std::thread::sleep(Duration::from_secs_f64(self.interval_ms / 1000.0));
    }

    /// What was looked up. Where only the JavaScript can tell, it gets the rest
    /// of the wait, not a new one: the agent, the time that is over, and what a
    /// watch printed last. (`takeWaited` in ts/subcommands.ts.)
    fn or_hand_over<T>(&self, found: Native<T>, pid: u32, printed: Option<&JsObj>) -> Native<T> {
        if found.is_err() {
            // Not less than nothing, though the clock can have been set back.
            let mut so_far = JsObj::new().with("pid", pid).with("ms", self.ms().max(0.0));
            if let Some(printed) = printed {
                so_far.set("printed", printed.clone());
            }
            std::env::set_var("AGENT_YES_WAITED", Js::Obj(so_far).stringify());
        }
        found
    }
}

/// Digits, with a fraction or without: every reader of numbers agrees on these.
fn decimal(text: &str) -> Native<f64> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, "0"));
    if !is_count(whole) || !is_count(fraction) {
        return Err(OnlyJs);
    }
    text.parse().map_err(|_| OnlyJs)
}

/// What the package `ms` makes of a plain time: `500`, `30s`, `1.5m`.
fn milliseconds(text: &str) -> Native<f64> {
    let unit = text.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
    let each = match unit {
        "" | "ms" => 1.0,
        "s" => 1e3,
        "m" => 6e4,
        "h" => 3.6e6,
        "d" => 8.64e7,
        _ => return Err(OnlyJs),
    };
    Ok(decimal(&text[..text.len() - unit.len()])? * each)
}

/// Ctrl-C is how a watch ends, and not an error.
fn end_on_ctrl_c() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    if let Ok(runtime) = runtime {
        std::thread::spawn(move || {
            if runtime.block_on(tokio::signal::ctrl_c()).is_ok() {
                std::process::exit(0);
            }
        });
    }
}

/// `resolveOne`, with its complaint printed: `Err` of the exit code.
fn find_agent(
    sub: &str,
    keyword: Option<&str>,
    opts: &ListOpts,
) -> Native<Result<EnrichedRecord, i32>> {
    match resolve_one(keyword, opts) {
        Ok(record) => Ok(Ok(record)),
        Err(ResolveError::HandBack) => Err(OnlyJs),
        Err(ResolveError::Message(msg)) => fail(sub, &msg).map(Err),
    }
}

pub fn run_status(args: &[String]) -> CliOutcome {
    outcome(status(args))
}

fn status(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &STATUS)?;
    if wants_help(args) {
        write_stdout(STATUS_HELP);
        return Ok(0);
    }
    let wait = Wait::begin(&argv)?;
    let Some(keyword) = argv.keyword() else {
        return fail("status", "usage: ay status <keyword> [--watch | --wait | --wait-idle] [--timeout=Ns] [--cwd=DIR] [--latest]");
    };
    stay_local(Some(&keyword), &configured_remote_aliases())?;
    let opts = ListOpts {
        all: true,
        active: false,
        latest: argv.has("--latest"),
        cwd_scope: argv.cwd_scope(),
    };
    let record = match find_agent("status", Some(wait.agent(&keyword)), &opts)? {
        Ok(record) => record,
        Err(code) => return Ok(code),
    };
    let pid = record.record.pid;
    let print = |snapshot: JsObj| write_stdout(&format!("{}\n", Js::Obj(snapshot).stringify()));
    let (any, idle) = (argv.has("--wait"), argv.has("--wait-idle"));
    if any || idle {
        loop {
            let snapshot = wait.or_hand_over(status_snapshot(&record), pid, None)?;
            let code = match snapshot.get("state").and_then(Js::as_str) {
                Some("idle" | "stuck" | "unreachable") => Some(0),
                Some("active") if ended_since(&record, wait.began) => Some(0),
                Some("needs_input") if any => Some(0),
                Some("stopped") => Some(i32::from(!any)),
                _ => wait.is_over().then_some(2),
            };
            if let Some(code) = code {
                print(snapshot);
                return Ok(code);
            }
            wait.sleep();
        }
    }
    if !argv.has("--watch") && !argv.has("-w") {
        print(status_snapshot(&record)?);
        return Ok(0);
    }

    // What it prints a new line for.
    let view = |of: &JsObj| {
        ["state", "activity", "question", "exit_code"]
            .iter()
            .fold(JsObj::new(), |view, key| view.with_copied(key, of, key))
    };
    let waited = wait.waited.as_ref();
    let mut printed = waited.and_then(|waited| waited.printed.as_ref().map(view));
    let mut first = true;
    loop {
        let snapshot = wait.or_hand_over(status_snapshot(&record), pid, printed.as_ref())?;
        if printed.is_none() {
            let every = js::number(wait.interval_ms / 1000.0);
            write_stderr(&format!(
                "watching pid {pid} every {every}s… (Ctrl-C to stop)\n"
            ));
        }
        let view = view(&snapshot);
        let text = |view: &JsObj| Js::Obj(view.clone()).stringify();
        if printed.as_ref().map(text) != Some(text(&view)) {
            printed = Some(view);
            let mut line = JsObj::new().with("ts", now_ms());
            line.spread(snapshot);
            follow::print(&format!("{}\n", Js::Obj(line).stringify()), None);
        }
        if std::mem::take(&mut first) {
            end_on_ctrl_c();
        }
        wait.sleep();
    }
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

Wait for output (exit 0 matched / 1 agent exited / 2 no match / 3 --fail-on hit):
  --until TEXT [--timeout 10m] follow, and return as soon as TEXT is printed
  --fail-on TEXT              give up early if TEXT shows up first
  --count N                   require N lines with the --until text (default 1)
  --match-backlog             look at the lines before the wait as well
  --regex | -i | -q           regex / case-insensitive / only print the match

Options:
  -f, --follow       Follow log output (Ctrl-C to stop)
      --plain        Line-buffered plain text for pipes/scripts: each row once,
                     when it is complete. Where an agent draws, that is after
                     1.5s without a change, or once it scrolls away
      --all          Include exited agents
      --latest       Use most recent match when multiple match
      --cwd <dir>    Restrict to agents under this dir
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
    is_rule(line, ['╭', '┌'])
}

/// A line that is drawn, perhaps from one of the `corners`.
fn is_rule(line: &str, corners: [char; 2]) -> bool {
    let line = line.trim_start();
    let line = line.strip_prefix(corners).unwrap_or(line);
    let begin = line.chars().take(3);
    begin.filter(|c| matches!(c, '─' | '━')).count() == 3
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

/// Below a rule: Claude shows `!` for a shell command, and others an arrow. A hint has two
/// blanks.
fn is_boxed_prompt_row(line: &str) -> bool {
    let row = line.strip_prefix(char::is_whitespace).unwrap_or(line);
    let row = row.strip_prefix('│').map_or(row, str::trim_start);
    let after = row.strip_prefix(['!', '→']);
    after.is_some_and(|after| after.chars().next().is_none_or(char::is_whitespace))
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
            let below = &lines[i + 1];
            let is_prompt = is_composer_prompt_row(below) || is_boxed_prompt_row(below);
            if is_composer_top_rule(&lines[i]) && is_prompt {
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

const READ: Shape = Shape {
    flags: &[
        "-h",
        "--help",
        "--plain",
        "--all",
        "--latest",
        "-f",
        "--follow",
        "--match-backlog",
        "-i",
        "--ignore-case",
        "-q",
        "--quiet",
    ],
    texts: &["--range", "--cwd", "--until", "--fail-on", "--timeout"],
    counts: &[
        "-n",
        "--last",
        "--head",
        "--before-line",
        "--limit",
        "--count",
    ],
};

/// The size of the terminal an agent draws on, if it is known: rows and columns.
fn terminal_size(record: &EnrichedRecord) -> Option<(usize, usize)> {
    let of_wrapper = || record.record.wrapper_pid.and_then(read_ptysize);
    let size = read_ptysize(record.record.pid).or_else(of_wrapper);
    size.map(|(cols, rows)| (rows as usize, cols as usize))
}

/// Of a terminal whose size is not known.
const WIDE: (usize, usize) = (50, 200);

/// Whose output it is: `[pid 1111  ~/alpha  * a note]`.
fn header(record: &EnrichedRecord) -> Native<String> {
    let pid = record.record.pid;
    let note = read_notes()?.remove(&pid);
    let note = note.map_or_else(String::new, |note| format!("  * {note}"));
    let cwd = shorten_path(&record.record.cwd);
    Ok(format!("[pid {pid}  {cwd}{note}]\n"))
}

/// `sub` is the name the command was typed as: errors carry it.
fn read_log(sub: &str, mode: ReadMode, args: &[String]) -> Native<i32> {
    let argv = read_args(args, &READ)?;
    if wants_help(args) {
        write_stdout(READ_HELP);
        return Ok(0);
    }
    // `ay tail --all` prints every live match, one after the other.
    if mode == ReadMode::Tail && argv.has("--all") {
        return Err(OnlyJs);
    }
    let until = match follow::Until::read(sub, &argv)? {
        Ok(until) => until,
        Err(code) => return Ok(code),
    };
    let keyword = argv.keyword();
    stay_local(keyword.as_deref(), &configured_remote_aliases())?;
    let opts = ListOpts {
        all: argv.has("--all"),
        active: mode == ReadMode::Tail,
        latest: argv.has("--latest"),
        cwd_scope: argv.cwd_scope(),
    };
    let record = match find_agent(sub, keyword.as_deref(), &opts)? {
        Ok(record) => record,
        Err(code) => return Ok(code),
    };
    let pid = record.record.pid;
    let Some(log_path) = record.log_file() else {
        return fail(sub, &format!("pid {pid}: no log_file recorded"));
    };

    let reader = reader_key()?;
    // The JavaScript records the read too, so nothing may be left to it after that.
    let header = header(&record)?;
    let missing = match fs::metadata(log_path) {
        Ok(meta) if meta.is_file() => None,
        Ok(_) => Some(format!("pid {pid}: log path is not a file: {log_path}")),
        Err(_) => Some(format!("pid {pid}: log file not found at {log_path}")),
    };
    if let Some(problem) = missing {
        record_read(&reader, pid);
        return fail(sub, &problem);
    }

    if until.is_some() || argv.has("-f") || argv.has("--follow") {
        let mut log = follow::Log::open(log_path).map_err(|_| OnlyJs)?;
        let so_far = log.so_far(MAX_RENDER_BYTES).map_err(|_| OnlyJs)?;
        record_read(&reader, pid);
        return follow::follow(&record, &header, log, so_far, mode, &argv, &reader, until);
    }
    let buf = read_file_tail(log_path, MAX_RENDER_BYTES).map_err(|_| OnlyJs)?;
    record_read(&reader, pid);
    let all_lines: Vec<String> = if record.is_stream() {
        let text = String::from_utf8_lossy(&buf);
        js::trim_end(&text)
            .split('\n')
            .map(str::to_string)
            .collect()
    } else {
        let (rows, cols) = terminal_size(&record).unwrap_or(WIDE);
        terminal::render(&buf, rows, cols)
    };

    let total = all_lines.len();
    let win = resolve_read_window(&WindowOpts {
        total,
        lines: Some(&all_lines),
        mode: Some(mode),
        n: argv.count("-n"),
        last: argv.count("--last"),
        head: argv.count("--head"),
        range: argv.text("--range"),
        before_line: argv.count("--before-line"),
        limit: argv.count("--limit"),
    });

    write_stderr(&header);

    // `slice` of an empty window is an empty text.
    let shown = win.end.saturating_sub(win.start);
    let mut rendered = all_lines[win.start..win.start + shown].join("\n");
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    write_stdout(&rendered);

    let mut hints = String::from("\n  ay ls                                 # list all agents\n");
    if win.start > 0 {
        let page = if shown > 0 { shown } else { READ_PAGE_DEFAULT };
        hints.push_str(&format!(
            "  ay read {pid} --before-line {} --limit {page}   # older lines (page up)\n",
            win.start + 1
        ));
    }
    hints.push_str(&format!(
        "  ay read {pid} --range A:B            # lines A..B of {total}\n\
         \x20 ay tail -f {pid}              # follow live output\n\
         \x20 ay send {pid} \"next: ...\"      # send a prompt\n"
    ));
    write_stderr(&hints);
    Ok(0)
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

const RESULT: Shape = Shape {
    flags: &["-h", "--help", "--json", "--all", "--latest", "--wait"],
    texts: &["--cwd", "--timeout", "--interval"],
    counts: &[],
};

const RESULT_SET: Shape = Shape {
    flags: &[],
    texts: &[],
    counts: &["--pid"],
};

/// The envelope an agent deposited, as `loadStoredResult` finds it.
fn load_stored_result(pid: u32) -> Native<Option<Js>> {
    let Ok(raw) = fs::read(global_dir().join("results").join(format!("{pid}.json"))) else {
        return Ok(None);
    };
    match js::parse(&String::from_utf8_lossy(&raw)) {
        js::Parsed::Value(v) => Ok(Some(v).filter(Js::truthy)),
        js::Parsed::Invalid => Ok(None),
        js::Parsed::OnlyJs => Err(OnlyJs),
    }
}

pub fn run_result(args: &[String]) -> CliOutcome {
    outcome(result(args))
}

/// `ay result set [<text> | -]`: the agent deposits its own envelope.
fn set_result(args: &[String]) -> Native<i32> {
    if args.windows(2).any(|two| two == ["--pid", "-"]) {
        return Err(OnlyJs);
    }
    let (dashes, args): (Vec<_>, Vec<_>) = args.iter().cloned().partition(|a| a == "-");
    let argv = read_args(&args, &RESULT_SET)?;
    let own = std::env::var("AGENT_YES_PID").unwrap_or_default();
    let pid = argv.text("--pid").unwrap_or(&own);
    let pid = Some(pid).filter(|pid| is_count(pid));
    let pid = pid.and_then(|pid| pid.parse().ok()).filter(|pid| *pid > 0);
    let pid = pid.ok_or(OnlyJs)?;
    match argv.words.first() {
        Some(text) if dashes.is_empty() => deposit(pid, text),
        // Which of the two counts, the JavaScript knows.
        Some(_) => Err(OnlyJs),
        None => {
            let piped = read_stdin()?;
            let stored = deposit(pid, &String::from_utf8_lossy(&piped));
            match stored.is_err().then(|| unread_stdin(&piped)) {
                Some(Err(e)) => fail("result", &e.to_string()),
                _ => stored,
            }
        }
    }
}

fn deposit(pid: u32, text: &str) -> Native<i32> {
    let text = js::trim(text);
    let envelope = match js::parse(text) {
        js::Parsed::Value(value) => value,
        js::Parsed::Invalid if text.is_empty() => Js::Null,
        js::Parsed::Invalid => Js::Obj(JsObj::new().with("summary", text)),
        js::Parsed::OnlyJs => return Err(OnlyJs),
    };
    if matches!(envelope, Js::Null) {
        let empty = "empty input — pass a JSON object, text, or pipe via stdin";
        return fail("result", &format!("ay result set: {empty}"));
    }
    let stored = JsObj::new()
        .with("pid", pid)
        .with("written_at", now_ms())
        .with("result", envelope);
    let dir = global_dir().join("results");
    fs::create_dir_all(&dir)
        .and_then(|()| {
            let text = format!("{}\n", Js::Obj(stored).stringify());
            fs::write(dir.join(format!("{pid}.json")), text)
        })
        .map_err(|_| OnlyJs)?;
    write_stdout(&format!("result envelope written for pid {pid}\n"));
    Ok(0)
}

fn result(args: &[String]) -> Native<i32> {
    if args.first().map(String::as_str) == Some("set") {
        return set_result(&args[1..]);
    }
    let argv = read_args(args, &RESULT)?;
    if wants_help(args) {
        write_stdout(RESULT_HELP);
        return Ok(0);
    }
    let wait = Wait::begin(&argv)?;
    let Some(keyword) = argv.keyword() else {
        return fail(
            "result",
            "usage: ay result <keyword> [--wait] | ay result set '<json>'",
        );
    };
    stay_local(Some(&keyword), &configured_remote_aliases())?;
    let opts = ListOpts {
        all: true,
        active: false,
        latest: argv.has("--latest"),
        cwd_scope: argv.cwd_scope(),
    };
    let record = match find_agent("result", Some(wait.agent(&keyword)), &opts)? {
        Ok(record) => record,
        Err(code) => return Ok(code),
    };
    let pid = record.record.pid;
    let answer = |found: bool| {
        JsObj::new()
            .with("pid", pid)
            .with("cli", record.record.cli.as_str())
            .with("cwd", record.record.cwd.as_str())
            .with("found", found)
    };
    let print = |answer: JsObj| write_stdout(&format!("{}\n", Js::Obj(answer).stringify()));
    let deposited = || -> Native<Option<JsObj>> {
        let none = JsObj::new();
        Ok(load_stored_result(pid)?.map(|stored| {
            let stored = stored.as_obj().unwrap_or(&none);
            answer(true)
                .with_copied("written_at", stored, "written_at")
                .with_copied("result", stored, "result")
        }))
    };

    loop {
        if let Some(found) = wait.or_hand_over(deposited(), pid, None)? {
            print(found);
            return Ok(0);
        }
        let snapshot = wait.or_hand_over(status_snapshot(&record), pid, None)?;
        let state = snapshot.get("state").and_then(Js::as_str).unwrap_or("");
        let over = state == "stopped" || state == "unreachable";
        // It may have written its result on the way out.
        let last = if over { deposited() } else { Ok(None) };
        if let Some(found) = wait.or_hand_over(last, pid, None)? {
            print(found);
            return Ok(0);
        }
        if over || !argv.has("--wait") || wait.is_over() {
            print(answer(false).with("state", state));
            return Ok(if over { 1 } else { 2 });
        }
        wait.sleep();
    }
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

const NOTE: Shape = Shape {
    flags: &["-h", "--help", "--clear", "--json", "--latest"],
    texts: &["--cwd"],
    counts: &[],
};

pub fn run_note(args: &[String]) -> CliOutcome {
    outcome(annotate(args))
}

fn annotate(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &NOTE)?;
    if wants_help(args) {
        write_stdout(NOTE_HELP);
        return Ok(0);
    }
    let Some((keyword, text)) = argv.words.split_first() else {
        return fail(
            "note",
            "usage: ay note <keyword> [\"note text\"]  (omit text to clear)",
        );
    };
    stay_local(Some(keyword), &configured_remote_aliases())?;
    let opts = ListOpts {
        all: true,
        active: false,
        latest: argv.has("--latest"),
        cwd_scope: argv.cwd_scope(),
    };
    let record = match find_agent("note", Some(keyword), &opts)? {
        Ok(record) => record,
        Err(code) => return Ok(code),
    };
    let pid = record.record.pid;
    let text = if argv.has("--clear") {
        String::new()
    } else {
        text.join(" ")
    };

    // Only the JavaScript can rewrite notes that this cannot read, and says why a store
    // cannot be opened. Later it would write a second time.
    if text.is_empty() {
        notes_in_order()?;
    }
    let mut store = open_notes().map_err(|_| OnlyJs)?;
    let mut written = store.write_all(note_line(pid, &text).as_bytes());
    if text.is_empty() {
        written = written.and_then(|()| compact_notes());
    }
    if let Err(error) = written {
        return fail("note", &write_error(&error));
    }
    if argv.has("--json") {
        let answer = if text.is_empty() {
            json!({ "pid": pid, "note": Value::Null, "cleared": true })
        } else {
            json!({ "pid": pid, "note": text })
        };
        write_stdout(&format!("{answer}\n"));
    } else if text.is_empty() {
        write_stdout(&format!("cleared note for pid {pid}\n"));
    } else {
        write_stdout(&format!("note set for pid {pid}: {text}\n"));
        write_stderr("\n  ay ls   # see updated note in list\n");
    }
    Ok(0)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    #[test]
    fn exited_agent_hint_matches_the_typescript_text() {
        assert_eq!(
            super::exited_agent_hint("1111", 1111, "claude", 1),
            "no agent matched \"1111\" among live agents: pid 1111 (claude) has exited. Its log is still readable: ay cat --all 1111"
        );
        assert!(super::exited_agent_hint("alpha", 1111, "claude", 2)
            .contains("(and 1 more; see `ay ls --all`)"));
    }

    use super::*;
    use crate::log_files::ENV_LOCK;

    #[cfg(unix)]
    #[test]
    fn all_is_written_to_a_pipe_that_does_not_wait() {
        use std::os::fd::AsRawFd;
        let (mut reader, mut writer) = io::pipe().unwrap();
        let fd = writer.as_raw_fd();
        // SAFETY: the flags of a descriptor that `writer` holds open.
        unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) };
        let text = "a row of text\n".repeat(50_000);
        let got = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            let mut got = String::new();
            reader.read_to_string(&mut got).unwrap();
            got
        });
        write_all(&mut writer, fd, text.as_bytes()).unwrap();
        drop(writer);
        assert!(got.join().unwrap() == text);

        let (reader, mut writer) = io::pipe().unwrap();
        drop(reader);
        let fd = writer.as_raw_fd();
        let closed = write_all(&mut writer, fd, b"x").unwrap_err();
        assert_eq!(closed.kind(), io::ErrorKind::BrokenPipe);
    }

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
                title: None,
                permissions: None,
                codex_profile: None,
                quota_wait: None,
            },
            workdir: cwd.to_string(),
            workdir_source: "spawn",
            workdir_at: None,
            raw: JsObj::new(),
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
    fn quiet_state_reads_the_wrappers_turn_marker() {
        with_temp_home(|_| {
            use crate::fifo::{write_turn_state, TurnState};
            let mut rec = sample_record(4646, "claude", "/repo/alpha", None, Some("a1"), "active");
            rec.record.log_file = Some("/repo/alpha/4646.raw.log".into());
            rec.record.started_at = 0;
            let now = now_ms() as u64;
            let quiet = Some(now as f64 - 3_000.0);
            let idle = |since_ms| TurnState {
                idle: true,
                since_ms,
                last_idle: None,
            };
            assert_eq!(
                quiet_state(&rec, quiet),
                "active",
                "no marker: a minute of quiet"
            );
            write_turn_state(4646, Some("a1"), &idle(now - 3_000));
            assert_eq!(quiet_state(&rec, quiet), "idle", "the turn is over");
            assert_eq!(
                quiet_state(&rec, Some(now as f64 - 100.0)),
                "active",
                "the log is not quiet yet"
            );
            write_turn_state(4646, Some("a1"), &idle(now - 100));
            assert_eq!(
                quiet_state(&rec, quiet),
                "active",
                "the end has not settled"
            );
            write_turn_state(4646, Some("b2"), &idle(now - 3_000));
            assert_eq!(quiet_state(&rec, quiet), "active", "another agent's marker");
            rec.record.started_at = now as i64;
            write_turn_state(4646, None, &idle(now - 3_000));
            assert_eq!(quiet_state(&rec, quiet), "active", "older than the record");
            let working = TurnState {
                idle: false,
                since_ms: now - 600_000,
                last_idle: None,
            };
            write_turn_state(4646, Some("a1"), &working);
            assert_eq!(
                quiet_state(&rec, Some(now as f64 - 120_000.0)),
                "idle",
                "a marker never holds a quiet agent active"
            );
        });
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
    fn suggest_agents_scores_path_and_title_like_typescript() {
        let mut records = vec![
            sample_record(
                2001,
                "claude",
                "/tmp/demo/lumen",
                None,
                Some("111111111111"),
                "active",
            ),
            sample_record(2002, "codex", "/tmp/demo/beta", None, None, "active"),
        ];
        records[1].record.title = Some("Fix the parser".to_string());
        let pids = |kw: &str| -> Vec<u32> {
            let near = suggest_agents(&records, kw, 3);
            near.iter().map(|r| r.record.pid).collect()
        };
        assert_eq!(pids("lumne"), [2001]);
        assert_eq!(pids("parsr"), [2002]);
        // Not by CLI name: `ts/subcommands.ts` does not look at it either.
        assert_eq!(pids("claud"), [0u32; 0]);
        assert_eq!(pids("2003"), [0u32; 0]);

        let formatted = format_suggestions(&suggest_agents(&records, "lumne", 3));
        assert_eq!(
            formatted,
            " — closest live agents:\n  2001  claude  111111111111  /tmp/demo/lumen"
        );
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
            // yargs lays its help out by terminal width and locale
            assert_eq!(run_ls(&["--help".into()]), CliOutcome::HandBack);

            // What asks another machine is handed back, and so is what goes on
            // in the background: a plain runner has no `ay` to start for it.
            assert_eq!(
                run_ls(&["--watch".into(), "--interval=soon".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(run_ls(&["--hosts".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--all-remotes".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--all-hosts".into()]), CliOutcome::HandBack);
            assert_eq!(run_ls(&["--waitFor=all".into()]), CliOutcome::HandBack);
            assert_eq!(
                run_ls(&["--remote".into(), "host-a".into()]),
                CliOutcome::HandBack
            );

            // The same with a remote. `ay ls --local` does not look at it.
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
                run_ls(&["--idle-over".into(), "0m".into()]),
                CliOutcome::Exit(2)
            );
            assert_eq!(
                run_ls(&["--idle-over".into(), "soon".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(run_ls(&["--idle-over".into()]), CliOutcome::HandBack);
            assert_eq!(
                run_ls(&["--idle-over".into(), "1h".into(), "--hosts".into()]),
                CliOutcome::HandBack
            );
            assert_eq!(
                run_ls(&["--idle-over".into(), "1h".into(), "--watch".into()]),
                CliOutcome::Exit(2)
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
            idle_fields(Some(at as f64 + 0.25), at + 3 * H + 999),
            (Some("2030-01-01T00:00:00.000Z".to_string()), Some(3 * 3600))
        );
        assert_eq!(idle_fields(Some(2000.0), 1000).1, Some(0));
        assert_eq!(idle_fields(None, 1000), (None, None));

        // ls_json_row includes last_active and idle_for_s, and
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
                title: None,
                permissions: None,
                codex_profile: None,
                quota_wait: None,
            };
            assert_eq!(derive_last_active_at(&rec), stdin_at as f64);

            // A fresh FIFO file (viewer terminal auto-replies bump its mtime)
            // must not count as activity: the stdin marker alone decides.
            let fifo = home.join("fake.fifo");
            fs::write(&fifo, b"").unwrap();
            let mut with_fifo = rec.clone();
            with_fifo.fifo_file = Some(fifo.to_string_lossy().into_owned());
            assert_eq!(derive_last_active_at(&with_fifo), stdin_at as f64);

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
            assert_eq!(derive_last_active_at(&rec), input_at as f64);
            assert!(!is_user_typing(pid), ".input must not trip is_user_typing");
            assert_eq!(last_stdin_at(pid), Some(1000.0), ".stdin stays human-only");
            fs::remove_file(home.join("activity").join(format!("{pid}.input"))).unwrap();
            fs::write(
                home.join("activity").join(format!("{pid}.stdin")),
                stdin_at.to_string(),
            )
            .unwrap();

            let enriched = EnrichedRecord::from_record(rec.clone());
            let live = LiveStateInfo {
                state: "idle",
                question: Js::Null,
                screen: None,
            };
            let row = ls_json_row(
                &enriched,
                &live,
                None,
                Some(stdin_at as f64),
                stdin_at + 90_500,
            );
            assert!(Js::Obj(row).stringify().ends_with(
                r#""workdir":"/tmp/demo/idle","workdir_source":"spawn","workdir_at":null,"state":"idle","question":null,"last_active":"2030-01-01T02:00:00.000Z","idle_for_s":90}"#
            ));

            // filter_idle_over_records keeps live idle >= threshold and drops exited/recent
            let mut stopped = rec.clone();
            stopped.pid = 999_999;
            stopped.status = "exited".to_string();
            let mut map = HashMap::new();
            map.insert(pid, stdin_at as f64);
            map.insert(stopped.pid, started as f64);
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
            assert_eq!(run_ps(&["--help".into()]), CliOutcome::HandBack);
            assert_eq!(run_ps(&["--sort=size".into()]), CliOutcome::HandBack);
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
                title: None,
                permissions: None,
                codex_profile: None,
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
            for (limit, expected) in [("0", CliOutcome::Exit(2)), ("soon", CliOutcome::HandBack)] {
                let line = format!("{pid} --wait --timeout {limit}");
                assert_eq!(run_status(&words(&line)), expected);
            }

            // cat/read/tail/head work natively on static reads
            assert_eq!(
                read_log(
                    "tail",
                    ReadMode::Tail,
                    &[
                        "project-alpha".into(),
                        "agy".into(),
                        "-n".into(),
                        "2".into()
                    ]
                ),
                Ok(0)
            );
            assert_eq!(read_log("head", ReadMode::Head, &["--help".into()]), Ok(0));
            let regex = words(&format!("{pid} --until done --regex"));
            assert_eq!(read_log("tail", ReadMode::Tail, &regex), Err(OnlyJs));

            // note set and clear
            assert_eq!(
                run_note(&[pid.to_string(), "working".into(), "on".into(), "pr3".into()]),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                read_notes().unwrap().get(&pid).map(String::as_str),
                Some("working on pr3")
            );
            assert_eq!(
                run_note(&[pid.to_string(), "--clear".into(), "--json".into()]),
                CliOutcome::Exit(0)
            );
            assert!(!read_notes().unwrap().contains_key(&pid));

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
                run_result(&words(&format!("{pid} --wait"))),
                CliOutcome::Exit(0)
            );
            assert_eq!(
                run_result(&words(&format!("set --pid {pid} ok"))),
                CliOutcome::Exit(0)
            );
            let stored = fs::read(home.join("results").join(format!("{pid}.json"))).unwrap();
            let stored: serde_json::Value = serde_json::from_slice(&stored).unwrap();
            assert_eq!(stored["result"], serde_json::json!({ "summary": "ok" }));
        });
    }

    #[test]
    fn what_only_the_javascript_can_read_is_left_to_it_before_anything_is_written() {
        with_temp_home(|home| {
            fs::write(home.join("a.raw.log"), "a line\r\n").unwrap();
            let agents = [1111, 2222].map(|pid| {
                let log = home.join("a.raw.log");
                let agent = json!({
                    "pid": pid, "cli": "claude", "prompt": null, "cwd": "/repo/alpha",
                    "log_file": log, "fifo_file": null, "status": "exited", "exit_code": 0,
                    "exit_reason": null, "started_at": 1_700_000_000_000_i64 + pid,
                    "wrapper_pid": null,
                });
                format!("{agent}\n")
            });
            fs::write(home.join("pids.jsonl"), agents.concat()).unwrap();
            // A note that is not text: the JavaScript prints it as it is.
            let odd = "{\"pid\":1111,\"note\":\"text\"}\n{\"pid\":7,\"note\":5}\n";
            fs::write(notes_path(), odd).unwrap();
            let notes = || fs::read_to_string(notes_path()).unwrap();

            for read in ["1111 --all", "1111 --all --until x --timeout 1s"] {
                let cat = read_log("cat", ReadMode::Cat, &words(read));
                assert_eq!(cat, Err(OnlyJs));
                assert!(!home.join("reads.jsonl").exists());
            }
            for clear in ["1111", "1111 --clear"] {
                assert_eq!(run_note(&words(clear)), CliOutcome::HandBack);
                assert_eq!(notes(), odd);
            }
            // Nor is anything written when it is not clear whose note is meant.
            assert_ne!(run_note(&words("alpha --clear")), CliOutcome::Exit(0));
            assert_eq!(notes(), odd);
            // A new one is only added.
            assert_eq!(run_note(&words("1111 new")), CliOutcome::Exit(0));
            assert!(notes().starts_with(odd) && notes().lines().count() == 3);
            // If such a note comes in after that was checked, they all stay.
            compact_notes().unwrap();
            assert!(notes().starts_with(odd));
        });
    }

    fn words(line: &str) -> Vec<String> {
        line.split(' ').map(str::to_string).collect()
    }

    #[test]
    fn only_a_command_line_beyond_doubt_is_answered_here() {
        for line in [
            "a",
            "12 -n 5",
            "-n5 a",
            "-n=5 a",
            "--last=3 a",
            "--cwd /tmp a b",
            "a.b 0",
        ] {
            assert!(read_args(&words(line), &READ).is_ok(), "{line}");
        }
        for line in [
            "a --lines 5",
            "a -n",
            "a -n x",
            "a -n 1.5",
            "a -n 1 -n 2",
            "a --cwd",
            "a --cwd --latest",
            "a --latest true",
            "a --no-latest",
            "a -- b",
            "007",
            "1e3",
            "0x10",
            "1.50",
            "\"a\"",
            "",
        ] {
            assert!(read_args(&words(line), &READ).is_err(), "{line}");
        }
    }

    #[test]
    fn registries_merge_like_objects() {
        with_temp_home(|home| {
            let me = std::process::id();
            fs::write(
                home.join("pids.jsonl"),
                format!(
                    "{}\nnot json\n{}\n{}\n",
                    r#"{"pid":ME,"cli":"claude","cwd":"/a","status":"active","started_at":5,"extra":1}"#,
                    r#"{"status":"idle","pid":ME,"title":"t"}"#,
                    r#"{"pid":4000000,"cli":"codex","cwd":"/b","status":"exited","started_at":6}"#,
                )
                .replace("ME", &me.to_string()),
            )
            .unwrap();
            let live = list_records(None, &ListOpts::default()).unwrap();
            assert_eq!(live.len(), 1);
            assert_eq!(live[0].record.status, "idle");
            assert_eq!(
                Js::Obj(live[0].raw.clone()).stringify(),
                format!(
                    r#"{{"pid":{me},"cli":"claude","cwd":"/a","status":"idle","started_at":5,"extra":1,"title":"t"}}"#
                )
            );
            // Fields that were never recorded stay out of the answer.
            let snapshot = status_snapshot(&live[0]).unwrap();
            assert_eq!(snapshot.get("exit_code"), None);
            assert_eq!(snapshot.get("agent_id"), Some(&Js::Null));

            // A row of another shape is the JavaScript's business.
            fs::write(home.join("pids.jsonl"), "{\"pid\":1,\"cli\":\"claude\"}\n").unwrap();
            assert_eq!(list_records(None, &ListOpts::default()).err(), Some(OnlyJs));
            assert_eq!(run_status(&["x".into()]), CliOutcome::HandBack);
        });
    }

    #[test]
    fn a_stream_session_is_read_from_its_events() {
        let dir = tempfile::tempdir().unwrap();
        let mut rec = sample_record(1, "claude", "/tmp", None, None, "active");
        let log = dir.path().join("1.raw.log");
        rec.record.log_file = Some(log.to_string_lossy().into_owned());
        let events = dir.path().join("1.events.jsonl");
        let read = |text: &str| {
            fs::write(&events, text).unwrap();
            let cost = stream_cost(&events.to_string_lossy(), 1000, 100)?;
            read_stream(&rec).map(|(state, question)| (state, question, cost))
        };
        let asked = r#"{"type":"needs_permission","tool":"Bash","input":{"z":1,"a":2}}"#;
        assert_eq!(
            read(&format!(
                "{{\"type\":\"turn_end\",\"costUsd\":0.5}}\n{asked}\n"
            )),
            Ok((
                "needs_input",
                Some(r#"Bash: {"z":1,"a":2}"#.into()),
                Some(0.5)
            ))
        );
        // An event without its line end is not there yet.
        assert_eq!(read(asked), Ok(("active", None, None)));
        assert_eq!(read("{\"type\":\"error\"}\n"), Err(OnlyJs));

        // A question of any length, whatever was queued after it.
        let long = "x".repeat(300 * 1024);
        let ask = |text: &str| format!("{{\"type\":\"needs_input\",\"question\":\"{text}\"}}\n");
        let queued = format!("{{\"type\":\"user\",\"text\":\"{long}\"}}\n").repeat(5);
        for (question, after) in [(&*long, ""), ("Color?", &*queued)] {
            fs::write(&events, format!("{{}}\n{}{after}", ask(question))).unwrap();
            assert_eq!(
                read_stream(&rec),
                Ok(("needs_input", Some(question.to_string())))
            );
        }
        // None, or too far back.
        for before in [String::new(), ask("Color?")] {
            fs::write(&events, before + &queued.repeat(12)).unwrap();
            assert_eq!(read_stream(&rec), Ok(("active", None)));
        }
    }

    #[test]
    fn the_last_cost_is_found_in_pieces_of_any_size() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let path = file.path().to_string_lossy().into_owned();
        let cost = |text: &str, search, chunk| {
            fs::write(&path, text).unwrap();
            stream_cost(&path, search, chunk)
        };
        let turn = |c: &str| format!("{{\"type\":\"turn_end\",\"costUsd\":{c}}}\n");
        let other = "{\"type\":\"text\",\"text\":\"costUsd\"}\n";
        let text = format!(
            "{}{}{}{}{}",
            turn("0.5"),
            turn("1.25"),
            turn("null"),
            other.repeat(3),
            turn("9").trim_end()
        );
        for chunk in 1..text.len() as u64 + 2 {
            assert_eq!(cost(&text, 10_000, chunk), Ok(Some(1.25)), "{chunk}");
            assert_eq!(cost(other, 10_000, chunk), Ok(None), "{chunk}");
            assert_eq!(cost(turn("2").trim_end(), 10_000, chunk), Ok(None));
        }
        // Too far back: the JavaScript has an index.
        assert_eq!(cost(&text, 100, 50), Err(OnlyJs));
        assert_eq!(cost("", 100, 50), Ok(None));
        assert_eq!(stream_cost("/no/such/file", 100, 50), Ok(None));
    }

    #[cfg(unix)]
    #[test]
    fn git_is_asked_in_every_directory() {
        let dir = tempfile::tempdir().unwrap();
        let here = dir.path().to_string_lossy().into_owned();
        let ok = std::process::Command::new("git")
            .args(["init", "-q", "-b", "topic", &here])
            .status();
        assert!(ok.unwrap().success());
        let found = git_status([here.clone(), "/no/such/dir".into()].into());
        assert_eq!(found.len(), 1);
        assert_eq!(found[&here].branch.as_deref(), Some("topic"));
    }

    #[test]
    fn many_directories_are_asked_a_few_at_a_time() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        static NOW: AtomicUsize = AtomicUsize::new(0);
        static MOST: AtomicUsize = AtomicUsize::new(0);
        let dirs: HashSet<String> = (0..120).map(|i| i.to_string()).collect();
        let found = ask_each(dirs.clone(), |dir| {
            MOST.fetch_max(NOW.fetch_add(1, SeqCst) + 1, SeqCst);
            std::thread::sleep(Duration::from_millis(2));
            NOW.fetch_sub(1, SeqCst);
            Some(dir.to_string())
        });
        assert_eq!(found.into_keys().collect::<HashSet<_>>(), dirs);
        assert!(MOST.load(SeqCst) <= MOST_GITS);
        // As many as run at the same time never answer: the others still do.
        let found = ask_each(dirs, |dir| {
            if dir.parse::<usize>().unwrap() < MOST_GITS {
                std::thread::sleep(Duration::from_secs(60));
            }
            Some(dir.to_string())
        });
        assert_eq!(found.len(), 120 - MOST_GITS);
    }

    #[test]
    fn sizes_print_like_human_bytes() {
        let kib = 1024.0;
        for (n, want) in [
            (0.0, "0B"),
            (1023.0, "1023B"),
            (1.5 * kib, "1.5Ki"),
            (100.5 * kib, "101Ki"),
            (15.6 * kib * kib * kib, "15.6Gi"),
        ] {
            assert_eq!(human_bytes(Some(n)), want);
        }
        assert_eq!(human_bytes(None), "-");
    }
}
