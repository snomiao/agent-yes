//! `ay tail -f` and `--until`: what an agent prints from now on, until the user
//! ends it or a line decides. (`cmdRead` and what it follows with in
//! ts/subcommands.ts, and ts/untilMatch.ts.)

use super::js::{self, Js};
use super::{
    fail, milliseconds, read_global_registry, record_read, terminal_size, write_out, write_stderr,
    write_stdout, Args, EnrichedRecord, Native, ReadMode,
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
/// Rows that a followed terminal keeps above its screen, at most, and bytes to draw
/// at a time, which cannot bring as many. (`FOLLOW_SCROLLBACK` and `FOLLOW_PIECE` in
/// ts/subcommands.ts.)
const KEPT: usize = 20_000;
const PIECE: usize = 16 * 1024;
/// Rows above the cursor in which the newest text is looked for.
const LOOKBACK: usize = 200;
const DEFAULT_ROWS: usize = 96;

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

/// A log, and how far it was read.
pub(super) struct Log<'a> {
    path: &'a str,
    at: u64,
}

impl<'a> Log<'a> {
    pub(super) fn new(path: &'a str, at: u64) -> Self {
        Log { path, at }
    }

    fn more(&mut self) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        if fs::metadata(self.path)?.len() > self.at {
            let mut file = File::open(self.path)?;
            file.seek(SeekFrom::Start(self.at))?;
            file.read_to_end(&mut bytes)?;
            self.at += bytes.len() as u64;
        }
        Ok(bytes)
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
    /// Row by row, each once the cursor has left it: a spinner or a progress bar
    /// that is drawn over and over is no news.
    Rows(Box<Rows>),
    /// Of a session that is text already. With the line that has begun.
    Transcript(Decoder, String),
    /// As it comes, without colours and cursor moves, for someone who looks on.
    Raw(Decoder),
}

struct Rows {
    terminal: Terminal,
    /// The first row that was not printed, on the normal screen and on the other.
    next: [usize; 2],
    /// The last text among the rows that were.
    newest: Option<String>,
}

impl Rows {
    /// Everything `terminal` has up to its cursor was printed, or is as old.
    fn new(mut terminal: Terminal) -> Self {
        // What was lost until now is not counted in the row of the cursor.
        terminal.take_lost();
        let cursor = terminal.cursor_row();
        let next = terminal.cursor_rows();
        let newest = (cursor.saturating_sub(LOOKBACK)..=cursor)
            .rev()
            .map(|row| terminal.row(row))
            .find(|row| !row.is_empty());
        Rows {
            terminal,
            next,
            newest,
        }
    }

    /// Draws what is new, and gives the rows that are complete now.
    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut new = Vec::new();
        for piece in bytes.chunks(PIECE) {
            self.terminal.feed(piece);
            // With the next one, a row not taken yet could be lost. Else only what was
            // read is looked at as a whole: a picture can go on in the next piece.
            let cursor = self.terminal.cursor_rows()[0] + self.terminal.lost();
            let new_ones = cursor.saturating_sub(self.next[0]);
            if new_ones > KEPT - PIECE && !self.terminal.is_alternate() {
                new.extend(self.take());
            }
        }
        new.extend(self.take());
        new
    }

    /// The rows the cursor has passed.
    fn take(&mut self) -> Vec<String> {
        // Those pushed out of a full history are not counted any more.
        let [normal, alternate] = &mut self.next;
        *normal = normal.saturating_sub(self.terminal.take_lost());
        let cursor = self.terminal.cursor_row();
        let next = if self.terminal.is_alternate() {
            alternate
        } else {
            // The other screen is a new one each time.
            *alternate = 0;
            normal
        };
        let first = std::mem::replace(next, cursor);
        (first..cursor).map(|row| self.terminal.row(row)).collect()
    }
}

/// What is shown at first, and then more and more of it.
struct Follower<'a> {
    log: Log<'a>,
    view: View,
    until: Option<Until>,
}

impl Follower<'_> {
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
        let newest = rows.into_iter().rfind(|row| !row.is_empty());
        if let (View::Rows(rows), Some(_)) = (&mut self.view, &newest) {
            rows.newest = newest;
        }
    }

    /// Shows what is new. False: the log is not there any more.
    fn go_on(&mut self) -> bool {
        let Ok(bytes) = self.log.more() else {
            return false;
        };
        if bytes.is_empty() {
            return true;
        }
        match &mut self.view {
            View::Rows(rows) => {
                let new = rows.feed(&bytes);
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
        true
    }

    /// The line that was not complete when it ended.
    fn last_line(&mut self) {
        match &mut self.view {
            View::Rows(rows) => {
                let row = rows.terminal.row(rows.terminal.cursor_row());
                if !row.is_empty() {
                    self.rows(vec![row]);
                }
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
    /// last can be only there: what comes after the last row seen complete. False
    /// if that is not to be found.
    fn end_of_final_log(&mut self, pid: u32) -> bool {
        let View::Rows(rows) = &self.view else {
            return false;
        };
        let Some(newest) = rows.newest.clone() else {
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
        let text = String::from_utf8_lossy(&text);
        let lines: Vec<&str> = text.split('\n').map(js::trim_end).collect();
        let Some(at) = lines.iter().rposition(|line| *line == newest) else {
            return false;
        };
        // All of them first: it can be that nobody reads any more what is shown.
        let new = &lines[at + 1..];
        new.iter().for_each(|line| self.line(line));
        self.show(&new.iter().flat_map(|line| [line, "\n"]).collect::<String>());
        true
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
/// what comes. `so_far` is what was read of it.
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
        let (rows, cols) = terminal_size(record);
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
            let rows = View::Rows(Box::new(Rows::new(draw(KEPT))));
            (rows, "following... (plain; Ctrl-C / SIGTERM to stop)\n")
        } else {
            (
                View::Raw(Decoder::default()),
                "following... (Ctrl-C to stop)\n",
            )
        };
    }
    drop(so_far);
    let mut follower = Follower { log, view, until };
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

    let began = Instant::now();
    let (mut looked, mut told, mut dead) = (began, began, false);
    let (ended, is_there) = loop {
        // Before the last look at the log: that sees all there was till then.
        let mut ended = None;
        if waits && looked.elapsed() >= ALIVE {
            looked = Instant::now();
            let was_dead = std::mem::replace(&mut dead, !is_process_alive(pid));
            ended = (dead && was_dead).then_some(Outcome::Exited);
        }
        if wait_ms.is_some_and(|ms| began.elapsed().as_secs_f64() * 1000.0 >= ms) {
            ended = Some(Outcome::TimedOut);
        }
        if was_stopped() {
            ended = Some(Outcome::Stopped);
        }
        let is_there = follower.go_on();
        let until = follower.until.as_ref();
        if until.is_some_and(|until| until.decided.is_some()) {
            break (Outcome::Match, true);
        }
        if let Some(ended) = ended {
            break (ended, is_there);
        }
        if told.elapsed() >= READING {
            told = Instant::now();
            record_read(reader, pid);
        }
        std::thread::sleep(LOOK);
    };
    // The final log has the last line too, and complete.
    if !(waits && !is_there && follower.end_of_final_log(pid)) {
        follower.last_line();
    }
    Ok(follower.until.take().map_or(0, |until| until.report(ended)))
}

fn last(mut lines: Vec<String>, most: usize) -> Vec<String> {
    lines.drain(..lines.len().saturating_sub(most));
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(of: &str) -> Rows {
        let mut terminal = Terminal::new(10, 40, KEPT);
        terminal.feed(of.as_bytes());
        Rows::new(terminal)
    }

    #[test]
    fn a_row_is_new_once_it_is_complete_however_many_there_are() {
        let mut rows = rows("an old one\r\n");
        assert_eq!(rows.newest.as_deref(), Some("an old one"));
        let text: String = (0..130_000).map(|i| format!("row {i}\r\n")).collect();
        let (first, rest) = text.split_at(300);
        let mut new = rows.feed(first.as_bytes());
        new.extend(rows.feed(rest.as_bytes()));
        assert_eq!(new.len(), 130_000);
        let want = |(i, row): (usize, &String)| *row == format!("row {i}");
        assert!(new.iter().enumerate().all(want));
        // The history is full by now, and stays so.
        assert_eq!(rows.feed(b"working 1\rworking 2"), [""; 0]);
        assert_eq!(rows.feed(b"\r\x1b[Kdone\r\n\r\n"), ["done", ""]);
        // Each byte can be a row.
        assert_eq!(rows.feed(&[b'\n'; 60_000]).len(), 60_000);
    }

    #[test]
    fn what_is_drawn_again_in_place_is_not_new_in_a_long_log() {
        let mut rows = rows(&"an old one\r\n".repeat(26_000));
        let row = |i| format!("{}row {i}\x1b[K\r\n", "\x1b[0m".repeat(700));
        let picture: String = (0..8).map(row).collect();
        assert_eq!(rows.feed(picture.as_bytes()).len(), 8);
        let again = format!("\x1b[8A{picture}");
        assert!(again.len() > PIECE);
        assert_eq!(rows.feed(again.as_bytes()), [""; 0]);
    }

    #[test]
    fn a_log_can_be_too_long_from_the_start() {
        let mut rows = rows(&"an old one\r\n".repeat(70_000));
        assert_eq!(rows.feed(b"a new one\r\n"), ["a new one"]);
        assert_eq!(rows.feed(b"another\r\n"), ["another"]);
    }

    #[test]
    fn rows_from_before_a_full_screen_are_not_new_after_it() {
        let mut rows = rows("one\r\ntwo\r\n");
        assert_eq!(rows.feed(b"\x1b[?1049h\x1b[Hmenu\r\n"), ["menu"]);
        assert_eq!(rows.feed(b"\x1b[?1049lthree\r\n"), ["three"]);
        assert_eq!(rows.feed(b"\x1b[?1049h\x1b[Hmenu\r\n"), ["menu"]);
        // Also when it was full when the follow began.
        let mut later = Rows::new(rows.terminal);
        assert_eq!(later.feed(b"more\r\n"), ["more"]);
        assert_eq!(later.feed(b"\x1b[?1049lfour\r\n"), ["four"]);
    }

    #[test]
    fn a_full_screen_counts_as_it_is_in_the_end() {
        let mut rows = rows("an old one\r\n");
        let state = |i| format!("\x1b[H{}", format!("state {i}\x1b[K\r\n").repeat(8));
        let states: String = (0..400).map(state).collect();
        assert!(states.len() > 2 * PIECE);
        // So many rows before it that they would be taken on their own screen.
        let many = "x\r\n".repeat(5_000);
        assert!((KEPT - PIECE..PIECE).contains(&5_000));
        let new = rows.feed(format!("{many}\x1b[?1049h{states}").as_bytes());
        assert_eq!(new, ["state 399"; 8]);
        assert_eq!(rows.feed(b"\x1b[?1049l").len(), 5_000);
    }

    #[test]
    fn a_character_can_come_in_pieces() {
        let mut decoder = Decoder::default();
        let pieces: [&[u8]; 4] = [b"\xe6\x97", b"\xa5 \xff!\xf0", b"\x9f", b"\x98\x80."];
        let text = pieces.map(|piece| decoder.text(piece));
        assert_eq!(text, ["", "日 \u{fffd}!", "", "😀."]);
    }
}
