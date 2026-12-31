//! `ay tail -f` and `--until`: what an agent prints from now on, until the user
//! ends it or a line decides. (`cmdRead` and what it follows with in
//! ts/subcommands.ts, and ts/untilMatch.ts.)

use super::js::{self, Js};
use super::rows::{Rows, KEPT, PAUSE};
use super::{
    fail, milliseconds, read_global_registry, record_read, terminal_size, write_out, write_stderr,
    write_stdout, Args, EnrichedRecord, Native, ReadMode, WIDE,
};
use crate::pid_store::is_process_alive;
use crate::terminal::{Terminal, SCROLLBACK};
use once_cell::sync::Lazy;
use regex::Regex;
use std::fs::{self, File};
use std::io::{ErrorKind, IsTerminal, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// How often to look for more.
const LOOK: Duration = Duration::from_millis(50);
/// How often to see whether the agent is there; it has as long again to write.
const ALIVE: Duration = Duration::from_millis(500);
/// How often a follower says that it still reads (see `ay send`).
const READING: Duration = Duration::from_secs(30);
const DEFAULT_ROWS: usize = 96;
/// So much of what was read last is looked for in a log that was cut,
const LAST: usize = 4 * 1024;
/// and in so much of its end.
const CUT: u64 = 4 * 1024 * 1024;
/// Bytes of a log to read at once,
const PIECE: u64 = 1024 * 1024;
/// and to draw before the rows are looked at.
const DRAWN: usize = 64 * 1024;
/// How long a follower that ends may go on drawing what it finds.
const END: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Match,
    Failed,
    Exited,
    TimedOut,
    Stopped,
}

/// What `--until` waits for.
pub(super) struct Until {
    pattern: String,
    fail_on: Option<String>,
    ignore_case: bool,
    /// Lines with the pattern: how many it takes, and how many there were.
    needed: usize,
    hits: usize,
    quiet: bool,
    timeout_ms: Option<f64>,
    backlog: bool,
    /// How it ended, and the line that did it.
    decided: Option<(Outcome, String)>,
}

impl Until {
    /// `Err` of the exit code, with the complaint printed.
    pub(super) fn read(sub: &str, argv: &Args) -> Native<Result<Option<Self>, i32>> {
        let either = |short, long| argv.has(short) || argv.has(long);
        let ignore_case = either("-i", "--ignore-case");
        let backlog = argv.has("--match-backlog");
        let text = |name| argv.text(name).map(str::to_string);
        let (timeout, fail_on, count) = (text("--timeout"), text("--fail-on"), text("--count"));
        let Some(pattern) = text("--until") else {
            let stray = [
                ("--ignore-case", ignore_case),
                ("--match-backlog", backlog),
                ("--timeout", timeout.is_some_and(|time| !time.is_empty())),
                ("--fail-on", fail_on.is_some()),
                ("--count", count.is_some()),
            ];
            return match stray.into_iter().find(|(_, is_there)| *is_there) {
                Some((name, _)) => {
                    fail(sub, &format!("{name} requires --until <pattern>")).map(Err)
                }
                None => Ok(Ok(None)),
            };
        };
        let needed = count.map_or(1, |n| n.parse().unwrap_or(0));
        if needed == 0 {
            return fail(sub, "--count must be a positive integer (got 0)").map(Err);
        }
        if pattern.is_empty() || fail_on.as_deref() == Some("") {
            return fail(sub, "--until requires a non-empty pattern").map(Err);
        }
        Ok(Ok(Some(Self {
            pattern,
            fail_on,
            ignore_case,
            needed,
            hits: 0,
            quiet: either("-q", "--quiet"),
            timeout_ms: timeout.as_deref().map(milliseconds).transpose()?,
            backlog,
            decided: None,
        })))
    }

    fn is_in(&self, pattern: &str, line: &str) -> bool {
        if self.ignore_case {
            return line.to_lowercase().contains(&pattern.to_lowercase());
        }
        line.contains(pattern)
    }

    fn fails(&self, line: &str) -> bool {
        let fail_on = self.fail_on.as_deref();
        fail_on.is_some_and(|pattern| self.is_in(pattern, line))
    }

    fn test(&mut self, line: &str) {
        if self.decided.is_some() {
            return;
        }
        if self.fails(line) {
            self.decided = Some((Outcome::Failed, line.to_string()));
        } else if self.is_in(&self.pattern, line) {
            self.hits += 1;
            if self.hits == self.needed {
                self.decided = Some((Outcome::Match, line.to_string()));
            }
        }
    }

    /// The rows printed before. A failure among them counts first: "matched"
    /// would hide it.
    fn test_backlog(&mut self, lines: &[String]) {
        if let Some(line) = lines.iter().find(|line| self.fails(line)) {
            self.decided = Some((Outcome::Failed, line.clone()));
        }
        lines.iter().for_each(|line| self.test(line));
    }

    fn banner(&self) -> String {
        let mut text = format!("waiting for {}", quoted(&self.pattern));
        if self.needed > 1 {
            text += &format!(" x{}", self.needed);
        }
        if self.hits > 0 {
            text += &format!(" ({} already seen)", self.hits);
        }
        if let Some(pattern) = &self.fail_on {
            text += &format!(" | fail on {}", quoted(pattern));
        }
        if let Some(ms) = self.timeout_ms {
            text += &format!(" | timeout {}s", (ms / 1000.0).round());
        }
        text + "… (Ctrl-C / SIGTERM to stop)\n"
    }

    /// Says how it ended. Under `-q` the line that did it is all of stdout.
    fn report(self, ended: Outcome) -> i32 {
        let (outcome, line) = self.decided.unwrap_or((ended, String::new()));
        let hits = match self.needed {
            1 => String::new(),
            needed => format!(" ({}/{needed} matches)", self.hits),
        };
        if self.quiet && matches!(outcome, Outcome::Match | Outcome::Failed) {
            write_stdout(&format!("{line}\n"));
        }
        let fail_on = quoted(self.fail_on.as_deref().unwrap_or_default());
        let (code, said) = match outcome {
            Outcome::Match => (0, format!("matched: {line}")),
            Outcome::Failed => (3, format!("--fail-on {fail_on} hit first: {line}")),
            Outcome::Exited => (1, format!("agent exited without printing it{hits}")),
            Outcome::TimedOut => (2, format!("timed out with no match{hits}")),
            Outcome::Stopped => (2, format!("stopped before a match{hits}")),
        };
        write_stderr(&format!("[until] {said}\n"));
        code
    }
}

/// `JSON.stringify(text)`
fn quoted(text: &str) -> String {
    Js::from(text).stringify()
}

/// Prints for whoever reads. When nobody does any more, that is the end, and of
/// a wait not the one it waited for, unless that has come already.
pub(super) fn print(text: &str, until: Option<&Until>) {
    match (printed_in_vain(text), until) {
        (Some(_), Some(until)) if until.decided.is_some() => {}
        (Some(_), Some(_)) => std::process::exit(2),
        (Some(code), None) => std::process::exit(code),
        (None, _) => {}
    }
}

/// Prints, and gives the exit code when nobody can read it.
pub(super) fn printed_in_vain(text: &str) -> Option<i32> {
    let error = write_out(text.as_bytes()).err()?;
    let gone = matches!(
        error.kind(),
        ErrorKind::BrokenPipe | ErrorKind::ConnectionReset
    );
    if !gone {
        write_stderr(&format!("ay: cannot write: {error}\n"));
    }
    Some(i32::from(!gone))
}

/// A log that is read as it grows. It stays open: an agent that ends takes its log
/// away, and what it wrote last may not have been read.
pub(super) struct Log<'a> {
    path: &'a str,
    file: File,
    /// Where to read on.
    at: u64,
    /// The end of what was read.
    last: Vec<u8>,
}

impl<'a> Log<'a> {
    pub(super) fn open(path: &'a str) -> std::io::Result<Self> {
        Ok(Log {
            path,
            file: File::open(path)?,
            at: 0,
            last: Vec::new(),
        })
    }

    /// What there is, at most the last `most` bytes.
    pub(super) fn so_far(&mut self, most: u64) -> std::io::Result<Vec<u8>> {
        let size = self.file.metadata()?.len();
        self.at = size.saturating_sub(most);
        self.read(size - self.at)
    }

    /// What has come since, or the first of it. An error when that is all and the log
    /// is gone.
    fn more(&mut self) -> std::io::Result<Vec<u8>> {
        let size = self.file.metadata()?.len();
        if size < self.at {
            self.at = self.place_in(size)?;
        }
        if size == self.at {
            fs::metadata(self.path)?;
        }
        self.read((size - self.at).min(PIECE))
    }

    fn read(&mut self, count: u64) -> std::io::Result<Vec<u8>> {
        let bytes = self.read_at(self.at, count)?;
        self.at += bytes.len() as u64;
        self.last.extend(&bytes[bytes.len().saturating_sub(LAST)..]);
        self.last.drain(..self.last.len().saturating_sub(LAST));
        Ok(bytes)
    }

    fn read_at(&mut self, at: u64, count: u64) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        self.file.seek(SeekFrom::Start(at))?;
        (&self.file).take(count).read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    /// A log that has become too long keeps only its end, in the same file.
    fn place_in(&mut self, size: u64) -> std::io::Result<u64> {
        let from = size.saturating_sub(CUT);
        let end = self.read_at(from, size - from)?;
        let is_last = |part: &[u8]| part == self.last;
        let place = end.windows(self.last.len().max(1)).rposition(is_last);
        let place = place.map(|place| from + (place + self.last.len()) as u64);
        Ok(place.unwrap_or(size))
    }
}

/// Text that comes in pieces, which can end within a character.
#[derive(Default)]
struct Decoder {
    begun: Vec<u8>,
}

impl Decoder {
    fn text(&mut self, bytes: &[u8]) -> String {
        self.begun.extend(bytes);
        let end = self.begun.len();
        // By itself: what came before may be no UTF-8 at all.
        let is_begun = |from: &usize| {
            let error = std::str::from_utf8(&self.begun[*from..]).err();
            error.is_some_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
        };
        let whole = (end.saturating_sub(3)..end).rev().find(is_begun);
        let rest = self.begun.split_off(whole.unwrap_or(end));
        let text = String::from_utf8_lossy(&self.begun).into_owned();
        self.begun = rest;
        text
    }
}

/// How what is new is shown.
enum View {
    /// Row by row, each once it is complete: a spinner or a progress bar that is
    /// drawn over and over is no news.
    Rows(Box<Rows>),
    /// Of a session that is text already. With the line that has begun.
    Transcript(Decoder, String),
    /// As it comes, without colours and cursor moves, for someone who looks on.
    Raw(Decoder),
}

/// What is shown at first, and then more and more of it.
struct Follower<'a> {
    record: &'a EnrichedRecord,
    log: Log<'a>,
    /// Rows and columns.
    size: (usize, usize),
    view: View,
    until: Option<Until>,
    began: Instant,
}

impl Follower<'_> {
    /// In ms since it began.
    fn now(&self) -> u64 {
        self.began.elapsed().as_millis() as u64
    }

    /// A row or a line that is complete.
    fn line(&mut self, line: &str) {
        if let Some(until) = &mut self.until {
            until.test(line);
        }
    }

    fn show(&self, text: &str) {
        if !self.until.as_ref().is_some_and(|until| until.quiet) {
            print(text, self.until.as_ref());
        }
    }

    fn rows(&mut self, rows: Vec<String>) {
        let text = rows.iter().flat_map(|row| [row, "\n"]).collect::<String>();
        rows.iter().for_each(|row| self.line(row));
        self.show(&text);
    }

    /// Shows what is new, and gives how many bytes that was. `None`: there is nothing
    /// new, and the log is not there any more.
    fn go_on(&mut self) -> Option<usize> {
        let bytes = self.log.more().ok()?;
        let now = self.now();
        // It is noted before anything is drawn for it.
        let size = Some(self.record).filter(|_| !bytes.is_empty());
        let size = size.and_then(terminal_size).unwrap_or(self.size);
        if let (View::Rows(rows), true) = (&mut self.view, size != self.size) {
            let new = rows.resize(size, now);
            self.size = size;
            self.rows(new);
        }
        match &mut self.view {
            View::Rows(rows) if bytes.is_empty() => {
                let new = rows.wait(now);
                self.rows(new);
            }
            _ if bytes.is_empty() => {}
            View::Rows(rows) => {
                let pieces = bytes.chunks(DRAWN);
                let new = pieces.flat_map(|piece| rows.feed(piece, now)).collect();
                self.rows(new);
            }
            View::Transcript(decoder, begun) => {
                let text = decoder.text(&bytes);
                begun.push_str(&text);
                let end = begun.rfind('\n').map_or(0, |end| end + 1);
                let lines: String = begun.drain(..end).collect();
                lines
                    .split_terminator('\n')
                    .for_each(|line| self.line(line));
                self.show(&text);
            }
            View::Raw(decoder) => {
                let text = decoder.text(&bytes);
                let text = without_controls(&text);
                let text = js::trim_start(&text);
                if !text.is_empty() {
                    self.show(text);
                }
            }
        }
        Some(bytes.len())
    }

    fn is_decided(&self) -> bool {
        let until = self.until.as_ref();
        until.is_some_and(|until| until.decided.is_some())
    }

    /// The line that was not complete when it ended.
    fn last_line(&mut self) {
        let now = self.now();
        match &mut self.view {
            View::Rows(rows) => {
                let new = rows.finish(now);
                self.rows(new);
            }
            View::Transcript(_, begun) => {
                let line = std::mem::take(begun);
                if !line.is_empty() {
                    self.line(&line);
                }
            }
            View::Raw(_) => {}
        }
    }

    /// An agent that ends leaves its log at another path, as text. What it wrote
    /// last can be only there. False if nothing in it is known.
    fn end_of_final_log(&mut self) -> bool {
        let pid = self.record.record.pid;
        let now = self.now();
        let View::Rows(rows) = &mut self.view else {
            return false;
        };
        let registry = read_global_registry().unwrap_or_default();
        let registered = registry
            .iter()
            .find(|record| record.get("pid").and_then(Js::as_f64) == Some(f64::from(pid)))
            .and_then(|record| record.get("log_file"))
            .and_then(Js::as_str)
            .filter(|path| !path.is_empty() && *path != self.log.path);
        let raw = self.log.path.strip_suffix(".raw.log");
        let path = match (registered, raw) {
            (Some(path), _) => path.to_string(),
            (None, Some(name)) => format!("{name}.log"),
            (None, None) => return false,
        };
        let Ok(text) = fs::read(path) else {
            return false;
        };
        let new = rows.finish_with(&String::from_utf8_lossy(&text), now);
        let is_known = new.is_some();
        self.rows(new.unwrap_or_default());
        is_known
    }
}

fn without_controls(text: &str) -> String {
    static CONTROLS: Lazy<Regex> = Lazy::new(|| {
        let sequences = r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]";
        Regex::new(&format!(r"{sequences}|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")).unwrap()
    });
    CONTROLS.replace_all(text, "").into_owned()
}

static STOPPED: AtomicBool = AtomicBool::new(false);

pub(super) fn was_stopped() -> bool {
    STOPPED.load(Ordering::Relaxed)
}

/// Ctrl-C, SIGTERM and SIGHUP end a follower in good order, with `code` at the
/// latest: it can be stuck where nobody reads what it prints. `before` is what
/// there is to do even then.
pub(super) fn end_on_signals(code: i32, before: impl FnOnce() + Send + 'static) {
    let mut runtime = tokio::runtime::Builder::new_current_thread();
    let Ok(runtime) = runtime.enable_all().build() else {
        return;
    };
    let entered = runtime.enter();
    #[cfg(unix)]
    let stop = {
        use tokio::signal::unix::{signal, SignalKind};
        let kinds = [
            SignalKind::interrupt(),
            SignalKind::terminate(),
            SignalKind::hangup(),
        ];
        let mut signals: Vec<_> = kinds.into_iter().flat_map(signal).collect();
        async move {
            let each = signals.iter_mut().map(|signal| Box::pin(signal.recv()));
            futures::future::select_all(each).await;
        }
    };
    #[cfg(not(unix))]
    let stop = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    drop(entered);
    let caller = std::thread::current();
    std::thread::spawn(move || {
        runtime.block_on(stop);
        STOPPED.store(true, Ordering::Relaxed);
        caller.unpark();
        std::thread::sleep(Duration::from_millis(500));
        before();
        std::process::exit(code);
    });
}

/// Prints the end of a log (its start for `head`, all of it for `cat`), and then
/// what comes. `so_far` is what `log` had.
#[allow(clippy::too_many_arguments)]
pub(super) fn follow(
    record: &EnrichedRecord,
    header: &str,
    log: Log,
    so_far: Vec<u8>,
    mode: ReadMode,
    argv: &Args,
    reader: &str,
    until: Option<Until>,
) -> Native<i32> {
    let pid = record.record.pid;
    let n = argv.count("-n").filter(|n| *n > 0);
    let most = match mode {
        ReadMode::Cat => n.unwrap_or(0),
        _ => n.unwrap_or(DEFAULT_ROWS),
    };

    let size = terminal_size(record).unwrap_or(WIDE);
    let plain = argv.has("--plain") || until.is_some() || !std::io::stdout().is_terminal();
    let (lines, view, says): (Vec<String>, View, &str);
    if record.is_stream() {
        let text = String::from_utf8_lossy(&so_far);
        let all = if most == 0 {
            &text
        } else {
            js::trim_end(&text)
        };
        let all = all.split('\n').map(str::to_string);
        lines = last(all.collect(), if most == 0 { usize::MAX } else { most });
        view = View::Transcript(Decoder::default(), String::new());
        says = "following transcript... (Ctrl-C / SIGTERM to stop)\n";
    } else {
        let (rows, cols) = size;
        let draw = |scrollback| {
            let mut terminal = Terminal::new(rows, cols, scrollback);
            terminal.feed(&so_far);
            terminal
        };
        let all = draw(SCROLLBACK).lines();
        lines = match mode {
            ReadMode::Cat => all,
            ReadMode::Tail => last(all, most),
            ReadMode::Head => all.into_iter().take(most).collect(),
        };
        (view, says) = if plain {
            // Not the same one with less history: a cursor that was saved in it is
            // counted from the first row there is.
            let rows = Rows::new(draw(KEPT), &record.record.cli, &so_far);
            let says = "following... (plain; Ctrl-C / SIGTERM to stop)\n";
            (View::Rows(Box::new(rows)), says)
        } else {
            (
                View::Raw(Decoder::default()),
                "following... (Ctrl-C to stop)\n",
            )
        };
    }
    drop(so_far);
    let began = Instant::now();
    let mut follower = Follower {
        record,
        log,
        size,
        view,
        until,
        began,
    };
    let waits = follower.until.is_some();

    end_on_signals(if waits { 2 } else { 0 }, || {});
    write_stderr(header);
    if let Some(until) = follower.until.as_mut().filter(|until| until.backlog) {
        until.test_backlog(&lines);
    }
    let mut shown = lines.join("\n");
    if !shown.ends_with('\n') {
        shown.push('\n');
    }
    follower.show(&shown);
    let mut wait_ms = None;
    let mut banner = says.to_string();
    if let Some(until) = &follower.until {
        if until.decided.is_some() {
            let until = follower.until.take().expect("it is there");
            return Ok(until.report(Outcome::Stopped));
        }
        banner = until.banner();
        wait_ms = until.timeout_ms;
    }
    write_stderr(&banner);

    let began = follower.began;
    let (mut looked, mut told, mut dead) = (began, began, false);
    let mut is_fresh = false;
    let mut ended = None;
    // What the agent printed last is what matters when it is gone: that is drawn to
    // the end, or until the user's timeout. Otherwise a log that grows faster than it
    // is drawn must not keep the user waiting.
    let mut deadline = None;
    let (is_there, is_cut) = loop {
        // Before the next look at the log: that sees all there was till then.
        if ended.is_none() && waits && looked.elapsed() >= ALIVE {
            looked = Instant::now();
            let was_dead = std::mem::replace(&mut dead, !is_process_alive(pid));
            ended = (dead && was_dead).then_some(Outcome::Exited);
        }
        let is_late = wait_ms.is_some_and(|ms| began.elapsed().as_secs_f64() * 1000.0 >= ms);
        if is_late || was_stopped() {
            ended = Some(match was_stopped() {
                true => Outcome::Stopped,
                false => Outcome::TimedOut,
            });
            deadline.get_or_insert_with(|| Instant::now() + END);
        }
        let new = follower.go_on();
        let is_all = new.is_none_or(|bytes| bytes == 0);
        let is_over = deadline.is_some_and(|deadline| Instant::now() >= deadline);
        if follower.is_decided() || (ended.is_some() && (is_all || is_over)) {
            break (new.is_some(), !is_all && is_over);
        }
        if told.elapsed() >= READING {
            told = Instant::now();
            record_read(reader, pid);
        }
        if is_all {
            // A picture can be complete because nothing more comes.
            let is_fresh = std::mem::take(&mut is_fresh);
            let soon = Duration::from_millis(PAUSE + 1);
            std::thread::sleep(if is_fresh { soon } else { LOOK });
        } else {
            is_fresh = true;
        }
    };
    // The final log has the last line too, and complete. Of a picture that was drawn
    // by half no line is.
    let is_shown = waits && !is_there && follower.end_of_final_log();
    if !is_shown && !is_cut {
        follower.last_line();
    }
    let ended = ended.unwrap_or(Outcome::Match);
    Ok(follower.until.take().map_or(0, |until| until.report(ended)))
}

fn last(mut lines: Vec<String>, most: usize) -> Vec<String> {
    lines.drain(..lines.len().saturating_sub(most));
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn a_log_is_read_on_when_it_was_cut_or_taken_away() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("1111.raw.log");
        let path = path.to_str().unwrap();
        let write = |text: &str| {
            let mut file = fs::OpenOptions::new().append(true).open(path).unwrap();
            file.write_all(text.as_bytes()).unwrap();
        };
        fs::write(path, "zero one two ").unwrap();
        let mut log = Log::open(path).unwrap();
        assert_eq!(log.so_far(4).unwrap(), b"two ");
        assert_eq!(log.more().unwrap(), b"");
        write("three ");
        assert_eq!(log.more().unwrap(), b"three ");

        // In the same file, as the runtimes do it. They keep more than is compared.
        fs::write(path, "two three four ").unwrap();
        assert_eq!(log.more().unwrap(), b"four ");
        // Of what it does not know, nobody can say what is new.
        fs::write(path, "all new").unwrap();
        assert_eq!(log.more().unwrap(), b"");

        write(", the last");
        let mut writer = fs::OpenOptions::new().append(true).open(path).unwrap();
        fs::remove_file(path).unwrap();
        writer.write_all(b" words").unwrap();
        assert_eq!(log.more().unwrap(), b", the last words");
        assert!(log.more().is_err());
    }

    #[test]
    fn a_character_can_come_in_pieces() {
        let mut decoder = Decoder::default();
        let pieces: [&[u8]; 4] = [b"\xe6\x97", b"\xa5 \xff!\xf0", b"\x9f", b"\x98\x80."];
        let text = pieces.map(|piece| decoder.text(piece));
        assert_eq!(text, ["", "日 \u{fffd}!", "", "😀."]);
    }
}
