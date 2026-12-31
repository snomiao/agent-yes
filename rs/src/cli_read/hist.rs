//! `ay hist`: the last turns of past Claude Code and Codex conversations, from
//! the transcripts those programs write. (`ts/hist.ts`, `ts/histStore.ts`.)

use super::js::{self, Js, JsObj, Parsed};
use super::{file_mtime_ms, read_args, write_stderr, write_stdout, Native, OnlyJs, Shape};
use chrono::{DateTime, Local, Utc};
use std::cell::Cell;
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{IsTerminal, Read, Seek, SeekFrom};
use std::path::Path;

const SHAPE: Shape = Shape {
    flags: &["--all", "--tools", "--sidechains", "--full", "--json"],
    texts: &["--cwd", "--source", "--role", "--before"],
    counts: &["-n"],
};
const DEFAULT_LIMIT: usize = 6;
const DEFAULT_SNIPPET: usize = 600;
/// Transcripts that are looked at, the latest ones.
const MAX_FILES: usize = 40;
const CHUNK: u64 = 64 * 1024;
const MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Source {
    Claude,
    Codex,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

struct Transcript {
    path: String,
    source: Source,
    session: String,
    mtime_ms: f64,
}

/// Where a record stands among all: by time, then session, then offset.
#[derive(Clone, PartialEq)]
struct Place {
    ts: String,
    session: String,
    offset: f64,
}

struct Record {
    place: Place,
    has_ts: bool,
    user: bool,
    text: String,
    source: Source,
    file: String,
}

struct Query<'a> {
    limit: usize,
    before: Option<&'a str>,
    cursor: Option<Place>,
    role: Option<&'a str>,
    tools: bool,
    sidechains: bool,
}

pub(super) fn hist(args: &[String]) -> Native<i32> {
    let argv = read_args(args, &SHAPE)?;
    let here = std::env::current_dir().map_err(|_| OnlyJs)?;
    let here = here.to_str().ok_or(OnlyJs)?;
    let cwd = (!argv.has("--all")).then(|| argv.text("--cwd").unwrap_or(here));
    let sources = match argv.text("--source") {
        None => [Source::Claude, Source::Codex].as_slice(),
        Some("claude") => &[Source::Claude],
        Some("codex") => &[Source::Codex],
        Some(_) => return Err(OnlyJs),
    };
    let role = argv.text("--role");
    if cwd == Some("") || !matches!(role, None | Some("user" | "assistant")) {
        return Err(OnlyJs);
    }
    let limit = argv.count("-n").unwrap_or(DEFAULT_LIMIT);
    let before = argv.text("--before").filter(|text| !text.is_empty());
    let query = Query {
        limit: if limit > 0 { limit + 1 } else { usize::MAX },
        before,
        cursor: before.map(cursor).transpose()?.flatten(),
        role,
        tools: argv.has("--tools"),
        sidechains: argv.has("--sidechains"),
    };

    let mut files = transcripts(cwd, sources)?;
    if files.len() > MAX_FILES {
        // Which of two equally old ones is looked at is up to the directory.
        if files[MAX_FILES - 1].mtime_ms == files[MAX_FILES].mtime_ms {
            return Err(OnlyJs);
        }
        files.truncate(MAX_FILES);
    }
    let mut records = Vec::new();
    for file in &files {
        last_records(file, &query, &mut records)?;
    }
    let unsure = Cell::new(false);
    records.sort_by(|a, b| {
        compare(&a.place, &b.place).unwrap_or_else(|OnlyJs| {
            unsure.set(true);
            Ordering::Equal
        })
    });
    if unsure.get() {
        return Err(OnlyJs);
    }
    let more = limit > 0 && records.len() > limit;
    if more {
        records.drain(..records.len() - limit);
    }

    if argv.has("--json") {
        let lines: String = records.iter().map(json_line).collect();
        write_stdout(&lines);
        return Ok(i32::from(records.is_empty()));
    }
    if records.is_empty() {
        let place = cwd.map_or("on this machine".into(), |cwd| format!("for {cwd}"));
        let (n, s) = (files.len(), if files.len() == 1 { "" } else { "s" });
        let hint = if cwd.is_some() {
            "try: ay hist --all\n"
        } else {
            ""
        };
        write_stderr(&format!(
            "no agent conversation history {place} (scanned {n} transcript{s}).\n{hint}"
        ));
        return Ok(1);
    }
    let look = Look {
        colour: std::io::stdout().is_terminal(),
        max: if argv.has("--full") {
            0
        } else {
            DEFAULT_SNIPPET
        },
        now: Utc::now().with_timezone(&local_zone()?),
    };
    let turns: Vec<String> = records
        .iter()
        .map(|record| look.render(record))
        .collect::<Native<_>>()?;
    write_stdout(&turns.concat());
    if more {
        let Place {
            ts,
            session,
            offset,
        } = &records[0].place;
        let (dim, off) = look.pair(DIM);
        write_stderr(&format!(
            "{dim}older: ay hist --before {ts}|{session}|{}{off}\n",
            js::number(*offset)
        ));
    }
    Ok(0)
}

/// JavaScript knows by itself the time zone that `TZ` names. chrono needs a file of
/// the system for that. Without one it takes the system's own zone, and on Windows
/// always.
pub fn local_zone() -> Native<Local> {
    let Some(zone) = std::env::var_os("TZ") else {
        return Ok(Local);
    };
    let has_file = Path::new(&zone).is_relative()
        && [
            "/usr/share/zoneinfo",
            "/share/zoneinfo",
            "/etc/zoneinfo",
            "/usr/share/lib/zoneinfo",
        ]
        .iter()
        .any(|dir| Path::new(dir).join(&zone).is_file());
    let is_utc = ["", "UTC", "Etc/UTC", "GMT"].iter().any(|utc| zone == *utc);
    if cfg!(windows) || !(has_file || is_utc) {
        return Err(OnlyJs);
    }
    if !has_file {
        std::env::set_var("TZ", ""); // UTC for both
    }
    Ok(Local)
}

// ---------------------------------------------------------------------------
// Which transcripts
// ---------------------------------------------------------------------------

/// `readdir(dir, { withFileTypes: true })`, empty where that fails.
fn entries(dir: &Path) -> Native<Vec<(String, fs::FileType)>> {
    let Ok(read) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    read.map(|entry| {
        let entry = entry.map_err(|_| OnlyJs)?;
        let name = entry.file_name().into_string().map_err(|_| OnlyJs)?;
        Ok((name, entry.file_type().map_err(|_| OnlyJs)?))
    })
    .collect()
}

fn add_files(dir: &Path, source: Source, depth: usize, out: &mut Vec<Transcript>) -> Native<()> {
    if depth > 4 {
        return Ok(());
    }
    for (name, kind) in entries(dir)? {
        let path = dir.join(&name);
        if kind.is_dir() {
            add_files(&path, source, depth + 1, out)?;
            continue;
        }
        let Some(session) = name.strip_suffix(".jsonl").filter(|_| kind.is_file()) else {
            continue;
        };
        if source == Source::Codex && !name.starts_with("rollout-") {
            continue;
        }
        if !fs::metadata(&path).is_ok_and(|meta| meta.len() > 0) {
            continue;
        }
        // `path.basename(".jsonl", ".jsonl")` is the whole name.
        if session.is_empty() {
            return Err(OnlyJs);
        }
        let path = path.into_os_string().into_string().map_err(|_| OnlyJs)?;
        out.push(Transcript {
            mtime_ms: file_mtime_ms(&path).ok_or(OnlyJs)?,
            path,
            source,
            session: session.to_string(),
        });
    }
    Ok(())
}

/// The transcripts of a directory, or all, the latest first.
fn transcripts(cwd: Option<&str>, sources: &[Source]) -> Native<Vec<Transcript>> {
    let home = dirs::home_dir().ok_or(OnlyJs)?;
    let mut found = Vec::new();
    if sources.contains(&Source::Claude) {
        let root = home.join(".claude/projects");
        // Claude Code names a project's directory after its path.
        let dash = |c: char| {
            if c.is_ascii_alphanumeric() {
                c.to_string()
            } else {
                "-".repeat(c.len_utf16())
            }
        };
        let wanted: Option<String> = cwd.map(|cwd| cwd.chars().map(dash).collect());
        for (name, kind) in entries(&root)? {
            if kind.is_dir() && wanted.as_ref().map_or(true, |wanted| *wanted == name) {
                add_files(&root.join(name), Source::Claude, 0, &mut found)?;
            }
        }
    }
    if sources.contains(&Source::Codex) {
        add_files(&home.join(".codex/sessions"), Source::Codex, 0, &mut found)?;
    }
    found.sort_by(|a, b| b.mtime_ms.total_cmp(&a.mtime_ms));
    let Some(cwd) = cwd else {
        return Ok(found);
    };
    let mut kept = Vec::new();
    for file in found {
        if file.source == Source::Claude || codex_cwd(&file.path)?.as_deref() == Some(cwd) {
            kept.push(file);
        }
    }
    Ok(kept)
}

/// The directory of a Codex session, which its first record has.
fn codex_cwd(path: &str) -> Native<Option<String>> {
    let mut start = Vec::new();
    let read = File::open(path).and_then(|file| file.take(CHUNK).read_to_end(&mut start));
    if read.is_err() {
        return Ok(None);
    }
    let end = start.iter().position(|b| *b == b'\n');
    let line = String::from_utf8_lossy(&start[..end.unwrap_or(start.len())]);
    let cwd = parse(&line)?.and_then(|record| {
        let payload = record.as_obj()?.get("payload")?;
        Some(payload.as_obj()?.get("cwd")?.as_str()?.to_string())
    });
    Ok(cwd)
}

fn parse(text: &str) -> Native<Option<Js>> {
    match js::parse(text) {
        Parsed::Value(value) => Ok(Some(value)),
        Parsed::Invalid => Ok(None),
        Parsed::OnlyJs => Err(OnlyJs),
    }
}

// ---------------------------------------------------------------------------
// Which records
// ---------------------------------------------------------------------------

/// A cursor that this command printed; `None` for a time.
fn cursor(text: &str) -> Native<Option<Place>> {
    let parts: Vec<&str> = text.split('|').collect();
    let place = match parts[..] {
        [ts, session, offset] => Some(Place {
            ts: time(ts)?.to_string(),
            session: session.to_string(),
            offset: js::to_number(offset),
        }),
        _ if text.is_ascii() => None,
        _ => return Err(OnlyJs),
    };
    Ok(place.filter(|place| place.offset.is_finite()))
}

/// A time as both programs write it, or none: `localeCompare`, `<` and an order
/// by bytes agree on these.
fn time(text: &str) -> Native<&str> {
    let shape: String = text
        .chars()
        .map(|c| if c.is_ascii_digit() { '0' } else { c })
        .collect();
    let known = text.is_empty() || shape == "0000-00-00T00:00:00.000Z";
    known.then_some(text).ok_or(OnlyJs)
}

/// `compareRecords`. Session ids are compared as `localeCompare` does.
fn compare(a: &Place, b: &Place) -> Native<Ordering> {
    let by_time = a.ts.cmp(&b.ts);
    if by_time.is_ne() {
        return Ok(by_time);
    }
    if a.session == b.session {
        let by_offset = a.offset.total_cmp(&b.offset);
        return if by_offset.is_eq() {
            Err(OnlyJs)
        } else {
            Ok(by_offset)
        };
    }
    let plain = |id: &str| id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let by_letters = a
        .session
        .to_ascii_lowercase()
        .cmp(&b.session.to_ascii_lowercase());
    if by_letters.is_eq() || !plain(&a.session) || !plain(&b.session) {
        return Err(OnlyJs);
    }
    Ok(by_letters)
}

/// Adds the last records of a transcript that the query wants.
fn last_records(file: &Transcript, query: &Query, out: &mut Vec<Record>) -> Native<()> {
    let mut wanted = query.limit;
    let read = lines_backward(&file.path, |offset, line| {
        let Some((ts, user, text)) = turn(line, file.source, query)? else {
            return Ok(true);
        };
        if query
            .role
            .is_some_and(|role| role != if user { "user" } else { "assistant" })
        {
            return Ok(true);
        }
        let place = Place {
            ts: time(ts.as_deref().unwrap_or(""))?.to_string(),
            session: file.session.clone(),
            offset: offset as f64,
        };
        let too_late = match (&query.cursor, query.before) {
            // The cursor's own record is the one that equals it.
            (Some(cursor), _) => *cursor == place || compare(&place, cursor)?.is_ge(),
            (None, Some(before)) => !place.ts.is_empty() && place.ts.as_str() >= before,
            (None, None) => false,
        };
        if too_late {
            return Ok(true);
        }
        out.push(Record {
            place,
            has_ts: ts.is_some(),
            user,
            text,
            source: file.source,
            file: file.path.clone(),
        });
        wanted -= 1;
        Ok(wanted > 0)
    })?;
    // The JavaScript has an error for a transcript it cannot read.
    read.ok_or(OnlyJs)
}

/// Calls `each` with the offset and text of every whole line, the last first,
/// until it says stop. `None` if the file cannot be read.
fn lines_backward(
    path: &str,
    mut each: impl FnMut(u64, &str) -> Native<bool>,
) -> Native<Option<()>> {
    let open = || {
        let file = File::open(path).ok()?;
        let size = file.metadata().ok()?.len();
        Some((file, size))
    };
    let Some((mut file, size)) = open() else {
        return Ok(None);
    };
    let mut at = size;
    // What is left of a line that begins further ahead.
    let mut pending: Vec<u8> = Vec::new();
    while at > 0 {
        let len = CHUNK.min(at);
        let first = at == size;
        at -= len;
        let mut bytes = vec![0; len as usize];
        let read = file
            .seek(SeekFrom::Start(at))
            .and_then(|_| file.read_exact(&mut bytes));
        if read.is_err() {
            return Ok(None);
        }
        bytes.append(&mut pending);
        let newline = |part: &[u8]| part.iter().rposition(|b| *b == b'\n');
        // Nothing after the last newline: that line is still being written.
        let mut end = if first {
            newline(&bytes).unwrap_or(0)
        } else {
            bytes.len()
        };
        while end > 0 {
            // There is none in what was left.
            let Some(before) = newline(&bytes[..end.min(len as usize)]) else {
                break;
            };
            let text = String::from_utf8_lossy(&bytes[before + 1..end]);
            if !js::trim(&text).is_empty() && !each(at + before as u64 + 1, &text)? {
                return Ok(Some(()));
            }
            end = before;
        }
        bytes.truncate(end);
        // No transcript has such a record: go on without it.
        if bytes.len() > MAX_RECORD_BYTES {
            bytes.clear();
        }
        pending = bytes;
    }
    let text = String::from_utf8_lossy(&pending);
    if !js::trim(&text).is_empty() {
        each(0, &text)?;
    }
    Ok(Some(()))
}

type Turn = (Option<String>, bool, String);

/// `projectRecord`: the time, whether the user said it, and the text of a line
/// that is a turn of the conversation.
fn turn(line: &str, source: Source, query: &Query) -> Native<Option<Turn>> {
    let Some(Js::Obj(record)) = parse(line)? else {
        return Ok(None);
    };
    let kind = record.get("type").and_then(Js::as_str);
    let within = |name: &str| record.get(name).and_then(Js::as_obj);
    let ts = record
        .get("timestamp")
        .and_then(Js::as_str)
        .map(str::to_string);
    let (user, text) = match (source, kind) {
        (Source::Claude, Some("user" | "assistant")) => {
            if !query.sidechains && record.get("isSidechain").is_some_and(Js::truthy) {
                return Ok(None);
            }
            let message = within("message");
            let role = message.and_then(|m| m.get("role")).and_then(Js::as_str);
            let content = message.and_then(|m| m.get("content"));
            (
                role != Some("assistant"),
                claude_text(content, query.tools)?,
            )
        }
        (Source::Codex, Some("event_msg")) => {
            let payload = within("payload");
            let text = |name: &str| payload.and_then(|p| p.get(name)).and_then(Js::as_str);
            let user = match text("type") {
                Some("user_message") => true,
                Some("agent_message") => false,
                _ => return Ok(None),
            };
            (user, js::trim(text("message").unwrap_or("")).to_string())
        }
        _ => return Ok(None),
    };
    Ok((!text.is_empty()).then_some((ts, user, text)))
}

fn claude_text(content: Option<&Js>, tools: bool) -> Native<String> {
    let blocks = match content {
        Some(Js::Str(text)) => return Ok(text.clone()),
        Some(Js::Arr(blocks)) => blocks,
        _ => return Ok(String::new()),
    };
    let mut parts: Vec<String> = Vec::new();
    for block in blocks.iter().filter_map(Js::as_obj) {
        let text = |name: &str| block.get(name).and_then(Js::as_str);
        match text("type") {
            Some("text") => parts.extend(text("text").map(str::to_string)),
            Some("thinking") if tools => {
                parts.extend(text("thinking").map(|text| format!("(thinking) {text}")));
            }
            Some("tool_use") if tools => match block.get("name") {
                None | Some(Js::Null) => parts.push("[tool: ?]".into()),
                Some(Js::Str(name)) => parts.push(format!("[tool: {name}]")),
                Some(_) => return Err(OnlyJs),
            },
            Some("tool_result") if tools => parts.push("[tool result]".into()),
            _ => {}
        }
    }
    Ok(js::trim(&parts.join("\n")).to_string())
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const DIM: &str = "\x1b[2m";
const CYAN: &str = "\x1b[36m";
const GREEN: &str = "\x1b[32m";

fn json_line(record: &Record) -> String {
    let ts = record.has_ts.then(|| record.place.ts.clone());
    let line = JsObj::new()
        .with("ts", ts)
        .with("role", if record.user { "user" } else { "assistant" })
        .with("text", record.text.as_str())
        .with("source", record.source.name())
        .with("sessionId", record.place.session.as_str())
        .with("file", record.file.as_str())
        .with("offset", record.place.offset);
    Js::Obj(line).stringify() + "\n"
}

struct Look {
    colour: bool,
    max: usize,
    now: DateTime<Local>,
}

impl Look {
    fn pair(&self, tint: &'static str) -> (&'static str, &'static str) {
        if self.colour {
            (tint, "\x1b[0m")
        } else {
            ("", "")
        }
    }

    fn render(&self, record: &Record) -> Native<String> {
        let (who, tint) = if record.user {
            ("user", CYAN)
        } else {
            (record.source.name(), GREEN)
        };
        let ((tint, off), (dim, _)) = (self.pair(tint), self.pair(DIM));
        let when = self.short_time(&record.place.ts)?;
        let id = js::printed(&js::head(&record.place.session, 8));
        let body: Vec<String> = self
            .snippet(&record.text)
            .split('\n')
            .map(|line| format!("  {line}"))
            .collect();
        Ok(format!(
            "{tint}{who}{off} {dim}{when} {id}{off}\n{}\n\n",
            body.join("\n")
        ))
    }

    /// `HH:MM`, with the day (that of Greenwich, as the TypeScript has it) if it
    /// is not today.
    fn short_time(&self, ts: &str) -> Native<String> {
        if ts.is_empty() {
            return Ok("??:??".into());
        }
        // A day or a second that does not exist has rules of its own there.
        let at: DateTime<Utc> = ts.parse().map_err(|_| OnlyJs)?;
        if at.timestamp_subsec_millis() >= 1000 {
            return Err(OnlyJs);
        }
        let local = at.with_timezone(&self.now.timezone());
        let clock = local.format("%H:%M").to_string();
        Ok(if local.date_naive() == self.now.date_naive() {
            clock
        } else {
            format!("{} {clock}", at.format("%m-%d"))
        })
    }

    fn snippet(&self, text: &str) -> String {
        let text = js::trim(text);
        let units: Vec<u16> = text.encode_utf16().collect();
        if self.max == 0 || units.len() <= self.max {
            return text.to_string();
        }
        let (head, rest) = units.split_at(self.max);
        let lines = 1 + rest
            .iter()
            .filter(|unit| **unit == u16::from(b'\n'))
            .count();
        let (dim, off) = self.pair(DIM);
        format!(
            "{}… {dim}(+{} chars, {lines} more lines){off}",
            js::printed(head),
            rest.len()
        )
    }
}
