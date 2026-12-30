//! Virtual terminal emulator proxy wrapping vt100-ctt crate.
//!
//! Replaces naive strip-ansi approach with a real terminal emulator that
//! correctly handles cursor movement, line clearing, scrolling, etc.
//! Also auto-responds to terminal queries (DSR, DA) so the child process
//! never blocks waiting for a terminal reply.
//!
//! `tail` / `cursor_position` are read-only inspection helpers kept on the
//! public surface for tooling / future callers; not all are wired up today.
#![allow(dead_code)]

use once_cell::sync::Lazy;
use regex::bytes::{Captures, Regex};
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, Once};
use tracing::debug;

thread_local! {
    static SUPPRESS_PANIC_HOOK: Cell<bool> = const { Cell::new(false) };
}

static INSTALL_PANIC_GUARD: Once = Once::new();

/// Run `f` inside `catch_unwind` while suppressing the process panic hook on
/// the current thread so caught `vt100-ctt` panics never print `thread '...'
/// panicked at ...` onto a live TUI's stderr.
fn catch_unwind_silent<F: FnOnce() -> R + std::panic::UnwindSafe, R>(
    f: F,
) -> std::thread::Result<R> {
    INSTALL_PANIC_GUARD.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if !SUPPRESS_PANIC_HOOK.with(Cell::get) {
                prev(info);
            }
        }));
    });
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            SUPPRESS_PANIC_HOOK.with(|flag| flag.set(false));
        }
    }
    SUPPRESS_PANIC_HOOK.with(|flag| flag.set(true));
    let _reset = Reset;
    std::panic::catch_unwind(f)
}

/// Rows of history a `VTermProxy` keeps above its screen. `render_text` keeps
/// the same number, so both drop exactly the same oldest rows.
pub const SCROLLBACK_ROWS: usize = 10_000;

/// Scrolling a screen by more lines than it has, or inserting or deleting more,
/// is the same as by as many as it has. vt100-ctt does it line by line, though:
/// one `ESC[65535T` takes it 10 ms, and a log can hold thousands. This gives it
/// the bytes of a log with counts no higher than `rows`. (`capLineCounts` in
/// ts/capLineCounts.ts.)
pub fn cap_line_counts(log: &[u8], rows: u16) -> Cow<'_, [u8]> {
    static COUNT: Lazy<Regex> =
        Lazy::new(|| Regex::new(r"(?-u)\x1b\[([0-9]{3,})([;:0-9]*[STLM])").unwrap());
    COUNT.replace_all(log, |found: &Captures| {
        let count = found[1].iter().fold(0u32, |n, digit| {
            n.saturating_mul(10).saturating_add(u32::from(digit - b'0'))
        });
        if count <= u32::from(rows) {
            return found[0].to_vec();
        }
        [format!("\x1b[{rows}").as_bytes(), &found[2]].concat()
    })
}

/// Collects terminal query responses (DSR, DA, etc.) via vt100 callbacks.
#[derive(Clone, Default)]
struct ResponseCollector {
    responses: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl ResponseCollector {
    fn take_responses(&self) -> Vec<Vec<u8>> {
        let mut responses = self.responses.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *responses)
    }

    fn push_response(&self, data: Vec<u8>) {
        let mut responses = self.responses.lock().unwrap_or_else(|e| e.into_inner());
        responses.push(data);
    }
}

impl vt100_ctt::Callbacks for ResponseCollector {
    fn unhandled_csi(
        &mut self,
        screen: &mut vt100_ctt::Screen,
        intermediates: Option<u8>,
        _ignored_excess_intermediates: Option<u8>,
        params: &[&[u16]],
        c: char,
    ) {
        let param = params.first().and_then(|p| p.first()).copied().unwrap_or(0);
        // Private/intermediate-marker forms mostly expect different (or no)
        // replies than their plain counterparts — except DECXCPR (ESC[?6n),
        // which some TUIs (Claude Code) poll on every render. Left unanswered
        // the child re-asks forever, and a console viewer's xterm would answer
        // in our place — turning protocol chatter into what looks like user
        // input on the FIFO. Answer it here so the query dies at the source.
        if intermediates.is_some() {
            if intermediates == Some(b'?') && c == 'n' && param == 6 {
                let (row, col) = screen.cursor_position();
                let response = format!("\x1b[?{};{}R", row + 1, col + 1);
                debug!("vterm|DECXCPR cursor response: {:?}", response);
                self.push_response(response.into_bytes());
            }
            return;
        }
        match c {
            // DSR - Device Status Report
            'n' => match param {
                // ESC[5n → terminal status: respond OK (ESC[0n)
                5 => {
                    let response = b"\x1b[0n".to_vec();
                    debug!(
                        "vterm|DSR status response: {:?}",
                        String::from_utf8_lossy(&response)
                    );
                    self.push_response(response);
                }
                // ESC[6n → cursor position: respond ESC[<row>;<col>R
                6 => {
                    let (row, col) = screen.cursor_position();
                    // Terminal uses 1-based coordinates
                    let response = format!("\x1b[{};{}R", row + 1, col + 1);
                    debug!("vterm|DSR cursor response: {:?}", response);
                    self.push_response(response.into_bytes());
                }
                _ => {}
            },
            // DA - Device Attributes: ESC[c or ESC[0c → respond as VT100 with AVO
            'c' if param == 0 => {
                let response = b"\x1b[?1;2c".to_vec();
                debug!(
                    "vterm|DA response: {:?}",
                    String::from_utf8_lossy(&response)
                );
                self.push_response(response);
            }
            _ => {}
        }
    }
}

/// True when `data` is nothing but terminal *queries*: requests that ask the
/// terminal for a reply and change nothing on screen. Such a chunk renders
/// identically whether or not it is replayed, so the raw log can skip it.
///
/// That matters because the log's mtime is the fleet's activity clock: serve's
/// `last_active_at` and active/idle status, and `ay ls` AGE/STATUS, all read
/// it. An idle Claude Code polls DECXCPR (`ESC[?6n`) about five times a second
/// with no visible output between polls, so logging each poll made every idle
/// Claude read as "active, 0s ago" forever.
///
/// Recognised (one or more, back to back, nothing else in the chunk):
///   - DSR / CPR / DECXCPR  `CSI [?] Ps n`   (`ESC[5n`, `ESC[6n`, `ESC[?6n`)
///   - DA1 / DA2 / DA3      `CSI [>|=] [0] c`
///   - XTVERSION            `CSI > [0] q`
///   - kitty keyboard query `CSI ? u`
///   - DECRQM               `CSI [?] Ps $ p`
///   - OSC colour queries   `OSC 10..19 ; ? ST` and `OSC 4 ; n ; ? ST`
///
/// Deliberately strict: a sequence that sets state with a similar shape
/// (`CSI > Pp n` XTMODKEYS, `CSI > flags u` kitty push, `CSI Ps SP q` cursor
/// style) does not match, and any text, SGR, cursor move or partial sequence
/// makes the whole chunk "real output" again.
pub fn is_query_only(data: &[u8]) -> bool {
    let mut rest = data;
    if rest.is_empty() {
        return false;
    }
    while !rest.is_empty() {
        match query_len(rest) {
            Some(n) => rest = &rest[n..],
            None => return false,
        }
    }
    true
}

/// Byte length of the terminal query at the start of `s`, if one is there.
fn query_len(s: &[u8]) -> Option<usize> {
    match s {
        [0x1b, b'[', body @ ..] => csi_query_len(body).map(|n| n + 2),
        [0x1b, b']', body @ ..] => osc_query_len(body).map(|n| n + 2),
        _ => None,
    }
}

fn csi_query_len(s: &[u8]) -> Option<usize> {
    let marker = match s.first() {
        Some(&m @ (b'?' | b'>' | b'=')) => Some(m),
        _ => None,
    };
    let start = usize::from(marker.is_some());
    let digits = s[start..].iter().take_while(|b| b.is_ascii_digit()).count();
    let param = &s[start..start + digits];
    let at = start + digits;
    let one_or_none = param.is_empty() || param == b"0";
    let len = match (marker, *s.get(at)?) {
        (None | Some(b'?'), b'n') => at + 1,
        (None | Some(b'>') | Some(b'='), b'c') if one_or_none => at + 1,
        (Some(b'>'), b'q') if one_or_none => at + 1,
        (Some(b'?'), b'u') if param.is_empty() => at + 1,
        (None | Some(b'?'), b'$') if !param.is_empty() && s.get(at + 1) == Some(&b'p') => at + 2,
        _ => return None,
    };
    Some(len)
}

fn osc_query_len(s: &[u8]) -> Option<usize> {
    let digits = s.iter().take_while(|b| b.is_ascii_digit()).count();
    let mut at = match &s[..digits] {
        [b'1', b'0'..=b'9'] => digits,
        b"4" => {
            let idx = s[digits..].strip_prefix(b";")?;
            let n = idx.iter().take_while(|b| b.is_ascii_digit()).count();
            if n == 0 {
                return None;
            }
            digits + 1 + n
        }
        _ => return None,
    };
    at += s[at..].strip_prefix(b";?").map(|_| 2)?;
    match &s[at..] {
        [0x07, ..] => Some(at + 1),
        [0x1b, b'\\', ..] => Some(at + 2),
        _ => None,
    }
}

/// Virtual terminal proxy — wraps vt100-ctt::Parser to provide a rendered
/// terminal screen buffer and auto-respond to terminal queries.
pub struct VTermProxy {
    parser: vt100_ctt::Parser<ResponseCollector>,
    collector: ResponseCollector,
    used_alt_screen: bool,
}

impl VTermProxy {
    /// Create a new virtual terminal with the given dimensions.
    /// Dimensions are clamped to at least 1×1 to avoid panics in the
    /// underlying vt100 parser when upstream size detection yields 0.
    pub fn new(rows: u16, cols: u16) -> Self {
        let rows = rows.max(1);
        let cols = cols.max(1);
        let collector = ResponseCollector::default();
        let parser =
            vt100_ctt::Parser::new_with_callbacks(rows, cols, SCROLLBACK_ROWS, collector.clone());
        Self {
            parser,
            collector,
            used_alt_screen: false,
        }
    }

    /// Feed raw PTY output bytes into the terminal emulator.
    /// After calling this, check `take_responses()` for any terminal query
    /// responses that need to be written back to the PTY stdin.
    pub fn process(&mut self, data: &[u8]) {
        // DECSET ends in 'h'. Inspect at each possible transition so entering
        // and leaving the alternate screen in one read still preserves history.
        // Only a DECSET (`ESC[?…h`) can switch screens, so a chunk without
        // `ESC[?` needs one parser call, not one per `h` in its text.
        if !data.windows(3).any(|w| w == b"\x1b[?") {
            self.feed(data);
            return;
        }
        for part in data.split_inclusive(|byte| *byte == b'h') {
            self.feed(part);
            self.used_alt_screen |= self.parser.screen().alternate_screen();
        }
    }

    /// Run one chunk through the parser without letting a parser panic kill
    /// the wrapper or scribble Rust's default panic message onto the live TUI.
    /// vt100-ctt can index one past the row end when a wide character sits in
    /// the last column (`row.rs` `clear_wide`), which aborts the whole process
    /// and takes the agent's session with it. On a panic the parser state may
    /// be half-updated, so start a fresh screen of the same size; the agent's
    /// next redraw repopulates it.
    fn feed(&mut self, data: &[u8]) {
        let parser = &mut self.parser;
        let data = cap_line_counts(data, parser.screen().size().0);
        let fed = catch_unwind_silent(std::panic::AssertUnwindSafe(|| parser.process(&data)));
        if fed.is_err() {
            let (rows, cols) = self.parser.screen().size();
            tracing::debug!("vt100 parser panicked; resetting the virtual screen ({rows}x{cols})");
            self.parser = vt100_ctt::Parser::new_with_callbacks(
                rows,
                cols,
                SCROLLBACK_ROWS,
                self.collector.clone(),
            );
        }
    }

    pub fn used_alt_screen(&self) -> bool {
        self.used_alt_screen
    }

    /// Start the virtual cursor where the real terminal's cursor is, given as
    /// a 0-based `(col, row)`. Without
    /// it the vterm answers the child's first `ESC[6n` with `1;1` even when
    /// the child starts lower on the screen, and a child that positions
    /// absolutely from that answer (ConPTY: a Windows exe launched from WSL
    /// inherits the cursor this way) draws every row that many lines too high.
    pub fn seed_cursor(&mut self, (col, row): (u16, u16)) {
        self.process(format!("\x1b[{};{}H", row + 1, col + 1).as_bytes());
    }

    /// Take any pending terminal query responses (DSR, DA, etc.).
    /// These bytes should be written back to the child process PTY stdin.
    pub fn take_responses(&self) -> Vec<Vec<u8>> {
        self.collector.take_responses()
    }

    /// Get the full rendered terminal contents as plain text.
    /// This correctly reflects cursor movement, line clearing, overwriting, etc.
    pub fn contents(&self) -> String {
        self.parser.screen().contents()
    }

    /// Every visible row as `(text, typed)`: the row's text, and the same row
    /// with ghost text blanked out. A TUI draws a placeholder or suggestion in
    /// its input box with SGR 2 (dim); agy uses bright black (`gray_is_ghost`).
    /// Typed input is neither. An inverse cell is the TUI's own cursor: with
    /// ghost text after it, it sits on the ghost's first character, otherwise on
    /// something typed. Follows the cell rules in ts/composerGuard.ts.
    pub fn typed_rows(&self, gray_is_ghost: bool) -> Vec<(String, String)> {
        let screen = self.parser.screen();
        let (rows, cols) = screen.size();
        let ghost = |cell: &vt100_ctt::Cell| {
            !cell.contents().trim().is_empty()
                && (cell.dim() || (gray_is_ghost && cell.fgcolor() == vt100_ctt::Color::Idx(8)))
        };
        (0..rows)
            .map(|row| {
                let cells: Vec<_> = (0..cols)
                    .filter_map(|col| screen.cell(row, col))
                    .filter(|cell| !cell.is_wide_continuation())
                    .collect();
                let last_ghost = cells.iter().rposition(|cell| ghost(cell));
                let mut text = String::with_capacity(cells.len());
                let mut typed = String::with_capacity(cells.len());
                for (i, cell) in cells.into_iter().enumerate() {
                    let shown = match cell.contents() {
                        "" => " ",
                        shown => shown,
                    };
                    text.push_str(shown);
                    let cursor_on_ghost = cell.inverse() && last_ghost.is_some_and(|g| i < g);
                    let hidden = ghost(cell) || cursor_on_ghost;
                    typed.push_str(if hidden { " " } else { shown });
                }
                (text.trim_end().to_string(), typed.trim_end().to_string())
            })
            .collect()
    }

    /// Get the last N lines of the rendered terminal.
    pub fn tail(&self, n: usize) -> String {
        let screen = self.parser.screen();
        let (rows, _cols) = screen.size();
        let total = rows as usize;
        let start = total.saturating_sub(n);
        let mut lines: Vec<String> = Vec::with_capacity(n);
        for row in start..total {
            lines.push(screen.contents_between(row as u16, 0, row as u16, screen.size().1));
        }
        // Trim trailing empty lines
        while lines.len() > 1 && lines.last().map_or(false, |l| l.is_empty()) {
            lines.pop();
        }
        lines.join("\n")
    }

    /// Get the current cursor position (0-based row, col).
    pub fn cursor_position(&self) -> (u16, u16) {
        self.parser.screen().cursor_position()
    }

    /// True if the terminal is currently showing the alternate screen buffer
    /// (DECSET 1049 / 47 / 1047). Alt-screen TUIs (e.g. Claude) keep their
    /// entire UI here, so nothing scrolls into the normal-buffer scrollback
    /// that `dump_scrollback` reconstructs — both the exit-time raw-log guard
    /// and the non-TTY renderer rely on this to know when to capture the live
    /// screen.
    pub fn alternate_screen(&self) -> bool {
        self.parser.screen().alternate_screen()
    }

    /// Render the full normal-buffer history (scrollback + visible screen) as
    /// plain text — the rust equivalent of the TS `XtermProxy.render()`.
    ///
    /// vt100 only exposes one visible window at a time, so we walk the
    /// scrollback from the oldest line down to the live screen, indexing every
    /// row by its absolute position (overlapping windows simply overwrite the
    /// same slot). The viewport is restored to the live screen before return.
    pub fn dump_scrollback(&mut self) -> String {
        let (rows, cols) = self.parser.screen().size();
        let h = rows.max(1) as usize;

        // set_scrollback clamps to the real scrollback size; read it back to
        // learn the maximum offset (number of rows above the visible screen).
        self.parser.screen_mut().set_scrollback(usize::MAX);
        let max = self.parser.screen().scrollback();

        let total = max + h;
        let mut lines: Vec<String> = vec![String::new(); total];
        let mut off = max;
        loop {
            self.parser.screen_mut().set_scrollback(off);
            let base = max - off; // absolute index of the first visible row
            for (i, row) in self.parser.screen().rows(0, cols).enumerate() {
                if base + i < total {
                    lines[base + i] = row;
                }
            }
            if off == 0 {
                break;
            }
            off = off.saturating_sub(h);
        }
        self.parser.screen_mut().set_scrollback(0); // restore the live view

        // Trim trailing blank lines.
        while lines.len() > 1 && lines.last().map_or(false, |l| l.trim().is_empty()) {
            lines.pop();
        }
        lines.join("\n")
    }

    /// Screen dimensions as (rows, cols).
    pub fn size(&self) -> (u16, u16) {
        self.parser.screen().size()
    }

    /// Resize the virtual terminal. Dimensions are clamped to at least 1×1
    /// to match the same guard in `new()`.
    pub fn resize(&mut self, rows: u16, cols: u16) {
        let rows = rows.max(1);
        let cols = cols.max(1);
        self.parser.screen_mut().set_size(rows, cols);
    }
}

/// The rendered text of a raw PTY byte stream: the rows a fresh `rows`×`cols`
/// terminal shows after replaying `data`, one right-trimmed `String` per row.
/// On the alternate screen that is the live screen; otherwise it is the whole
/// normal-buffer history (the last `SCROLLBACK_ROWS` rows that scrolled off,
/// then the screen) without its trailing blank rows.
///
/// The result is exactly what this replay produces:
///
/// ```ignore
/// let mut vt = VTermProxy::new(rows, cols);
/// vt.process(data);
/// let text = if vt.alternate_screen() { vt.contents() } else { vt.dump_scrollback() };
/// text.lines().map(|l| l.trim_end().to_string()).collect::<Vec<_>>()
/// ```
///
/// but it does not keep the history as terminal cells. vt100 stores each row
/// as `cols` cells of 32 bytes, so a 200-column row costs 6.4 KB however
/// little text it holds, and a replay that scrolls 10 000 rows holds about
/// 64 MB until it is dropped. The serve daemon replays log tails for every
/// agent on every list tick, and that churn is what its memory grew from.
/// Here the parser keeps only a short window of history, and each row is
/// copied out as text as it scrolls off. The cells alive at any time stay
/// around two screens, whatever the input.
pub fn render_text(data: &[u8], rows: u16, cols: u16) -> Vec<String> {
    render_text_within(data, rows, cols, usize::MAX).expect("no replay has that many rows")
}

/// `render_text`, or None once `most` rows have scrolled off: whoever wants no
/// long text does not wait for it either.
pub fn render_text_within(data: &[u8], rows: u16, cols: u16, most: usize) -> Option<Vec<String>> {
    let mut replay = TextReplay::new(rows, cols);
    for piece in cap_line_counts(data, rows).chunks(64 * 1024) {
        replay.feed(piece);
        if replay.history.len() >= most {
            return None;
        }
    }
    if replay.lost_count {
        return Some(render_text_with_cells(data, rows, cols));
    }
    Some(replay.finish())
}

/// `render_text` the way it used to be done: keep the whole history as cells.
/// The fallback for a replay that lost count, and the reference its tests
/// compare against.
pub fn render_text_with_cells(data: &[u8], rows: u16, cols: u16) -> Vec<String> {
    let mut vt = VTermProxy::new(rows, cols);
    vt.process(data);
    let text = if vt.alternate_screen() {
        vt.contents()
    } else {
        vt.dump_scrollback()
    };
    text.lines().map(|l| l.trim_end().to_string()).collect()
}

/// Bytes after which a replay step ends, so that one step can never scroll
/// more rows into history than the parser's window holds (each byte moves at
/// most one row; see `TextReplay::feed`).
const STEP_BYTES: usize = 48;

/// The replay behind `render_text`.
///
/// vt100 has no hook for a row leaving the screen, so the replay counts them
/// itself. Between steps it sets the normal buffer's scrollback offset to 1;
/// every row the parser then pushes into history moves that offset up by one
/// (`Grid::scroll_up`), so after the step `offset - 1` is the number of rows
/// that scrolled off, and they are the newest ones in history. The window is
/// sized so a step can never fill it: the count is exact and no row is
/// dropped from the parser's history before it has been copied out.
///
/// Three things reset or bypass that counter, and each happens only on the
/// final byte of an escape sequence, so the replay runs those bytes as steps
/// of their own: entering the alternate screen (`CSI ? 47/1047/1049 h` zeroes
/// the offset), leaving it (`… l`, after which the counter has to be re-armed),
/// and a full reset (`ESC c` replaces the whole screen, history included).
/// `CSI n S` can scroll up to a screenful in one byte, which the window is
/// also sized for.
struct TextReplay {
    parser: vt100_ctt::Parser,
    rows: u16,
    cols: u16,
    /// Rows the parser keeps as history (cells). Small; see `STEP_BYTES`.
    window: usize,
    /// Rows the parser held in its history after the last step.
    held: usize,
    /// Text of every row that scrolled off since the last reset, oldest first,
    /// capped like the parser history a `VTermProxy` keeps.
    history: VecDeque<String>,
    /// Set if a step ever scrolled more rows than the counter can tell apart.
    /// Cannot happen with the window sized below; kept as a safety net so a
    /// vt100 change degrades to the slow replay instead of to wrong text.
    lost_count: bool,
}

impl TextReplay {
    fn new(rows: u16, cols: u16) -> Self {
        let rows = rows.max(1);
        let cols = cols.max(1);
        let window = STEP_BYTES.max(usize::from(rows)) + 2;
        Self {
            parser: vt100_ctt::Parser::new(rows, cols, window),
            rows,
            cols,
            window,
            held: 0,
            history: VecDeque::new(),
            lost_count: false,
        }
    }

    fn feed(&mut self, data: &[u8]) {
        // Ordinary bytes go in runs of up to STEP_BYTES: a line feed, or a
        // printed character wrapping off the last row, scrolls one row at most.
        // The final bytes that can do more than that run alone: 'h'/'l' can
        // enter or leave the alternate screen, 'c' can be a full reset, and 'S'
        // can scroll a screenful at once.
        let mut rest = data;
        while !rest.is_empty() {
            let run = rest
                .iter()
                .take(STEP_BYTES)
                .position(|b| matches!(b, b'h' | b'l' | b'c' | b'S'))
                .unwrap_or(rest.len().min(STEP_BYTES));
            let len = if run == 0 { 1 } else { run };
            self.step(&rest[..len]);
            rest = &rest[len..];
        }
    }

    fn step(&mut self, bytes: &[u8]) {
        let alt_before = self.parser.screen().alternate_screen();
        let armed = !alt_before && self.held > 0;
        if armed {
            self.parser.screen_mut().set_scrollback(1);
        }
        self.parser.process(bytes);
        let screen = self.parser.screen_mut();
        if screen.alternate_screen() {
            // The normal buffer's history cannot change while the alternate
            // screen is up, and a step that switches to it is that one byte.
            return;
        }
        let offset = screen.scrollback();
        screen.set_scrollback(usize::MAX);
        let held = screen.scrollback();
        if held < self.held {
            // History only ever shrinks on a full reset (ESC c), which also
            // empties it in the legacy replay.
            self.history.clear();
            self.held = 0;
        }
        // Rows that scrolled off during the step. An armed counter started at
        // 1; an unarmed one only when history was empty, so everything in it
        // is new. Either reading at the window size may hide more rows than
        // it shows (see `lost_count`).
        let (scrolled, ambiguous) = if alt_before || held == 0 {
            (0, false)
        } else if armed {
            (offset.saturating_sub(1), offset >= self.window)
        } else {
            (held, held >= self.window)
        };
        if ambiguous {
            self.lost_count = true;
        }
        // Copy the rows that just scrolled off, oldest first: with the view
        // scrolled back `left` rows its top row is the oldest one not yet read.
        let mut left = scrolled;
        while left > 0 {
            screen.set_scrollback(left);
            let take = left.min(usize::from(self.rows));
            for row in screen.rows(0, self.cols).take(take) {
                self.history.push_back(row);
                if self.history.len() > SCROLLBACK_ROWS {
                    self.history.pop_front();
                }
            }
            left -= take;
        }
        self.held = held;
    }

    fn finish(mut self) -> Vec<String> {
        let screen = self.parser.screen_mut();
        if screen.alternate_screen() {
            return screen
                .contents()
                .lines()
                .map(|l| l.trim_end().to_string())
                .collect();
        }
        screen.set_scrollback(0);
        let mut lines: Vec<String> =
            Vec::with_capacity(self.history.len() + usize::from(self.rows));
        lines.extend(self.history.drain(..));
        lines.extend(screen.rows(0, self.cols));
        // Same trim as `dump_scrollback`: drop trailing blank rows, keep one.
        while lines.len() > 1 && lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.pop();
        }
        // `dump_scrollback` joins the rows with '\n' and its callers split the
        // text back with `str::lines`. No row holds a '\n', so that round trip
        // returns every row unchanged, except that a lone empty row comes back
        // as no rows at all.
        if lines.len() == 1 && lines[0].is_empty() {
            return Vec::new();
        }
        for line in &mut lines {
            let kept = line.trim_end().len();
            line.truncate(kept);
        }
        lines
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_alternate_screen_across_chunks_and_same_chunk_exit() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[?10");
        vt.process(b"49hfirst\x1b[?1049l");
        assert!(!vt.alternate_screen());
        assert!(vt.used_alt_screen());
    }

    #[test]
    fn typed_rows_blank_out_ghost_text_but_keep_a_draft_under_the_cursor() {
        let first_row = |text: &str, gray: bool| {
            let mut vt = VTermProxy::new(2, 40);
            vt.process(text.as_bytes());
            vt.typed_rows(gray)[0].clone()
        };
        // Dim suggestion, the cursor drawn inverse on its first character.
        let (text, typed) = first_row("> \x1b[7mw\x1b[27m\x1b[2mater the plants\x1b[22m", false);
        assert_eq!(text, "> water the plants");
        assert_eq!(typed, ">");
        // A one-letter draft with the cursor on it is still a draft.
        assert_eq!(first_row("> \x1b[7ma\x1b[27m", false).1, "> a");
        assert_eq!(
            first_row("\x1b[2m>\x1b[22m \x1b[7ma\x1b[27m", false).1,
            "  a"
        );
        // Gray is ghost text for agy only.
        assert_eq!(first_row("> \x1b[90mAuto mode\x1b[0m", true).1, ">");
        assert_eq!(
            first_row("> \x1b[90mAuto mode\x1b[0m", false).1,
            "> Auto mode"
        );
        // Wide characters are read once.
        assert_eq!(first_row("> 配额 ok", false).1, "> 配额 ok");
    }

    #[test]
    fn capped_line_counts_draw_the_same() {
        let screen = |log: &[u8]| {
            let mut parser = vt100_ctt::Parser::new(10, 20, 100);
            parser.process(log);
            parser.screen_mut().set_scrollback(usize::MAX);
            let screen = parser.screen();
            let above: Vec<String> = screen.rows(0, 20).collect();
            (
                screen.scrollback(),
                above,
                screen.cursor_position(),
                screen.contents(),
            )
        };
        let text: String = (0..14).map(|i| format!("row {i} 日本\r\n")).collect();
        for last in ["S", "T", "L", "M"] {
            for count in ["9", "10", "11", "099", "100", "250", "250;3", "99999999999"] {
                for before in ["", "\x1b[4;2H", "\x1b[3;8r\x1b[5;1H"] {
                    let log = format!("{text}{before}\x1b[{count}{last}after\r\n日本");
                    let capped = cap_line_counts(log.as_bytes(), 10);
                    assert_eq!(screen(&capped), screen(log.as_bytes()), "{log:?}");
                    let high = !["9", "10", "11", "099"].contains(&count);
                    assert!(!high || capped.len() < log.len(), "{log:?}");
                }
            }
        }
        // Nothing else is touched.
        for other in [
            "\x1b[010T",
            "\x1b[?250S",
            "\x1b[250X",
            "\x1b[250;1H",
            "[250T",
            "\x1b[250",
        ] {
            assert_eq!(cap_line_counts(other.as_bytes(), 10), other.as_bytes());
        }
    }

    #[test]
    fn a_log_full_of_long_scrolls_is_drawn_at_once() {
        for last in ["S", "T", "L", "M"] {
            let log = format!("\x1b[65535{last}").repeat(2_000) + "end";
            let start = std::time::Instant::now();
            assert_eq!(render_text(log.as_bytes(), 50, 200).last().unwrap(), "end");
            let mut live = VTermProxy::new(50, 200);
            live.process(log.as_bytes());
            assert!(live.contents().contains("end"));
            assert!(
                start.elapsed() < std::time::Duration::from_secs(8),
                "{last}"
            );
        }
    }

    #[test]
    fn a_long_text_is_given_up_early() {
        let text = |rows: usize| "row\r\n".repeat(rows);
        let within = |data: &str, most| render_text_within(data.as_bytes(), 24, 80, most);
        assert_eq!(within(&text(100), 100).unwrap().len(), 100);
        assert_eq!(within(&text(200), 100), None);
        // Before the rest is drawn.
        let start = std::time::Instant::now();
        assert_eq!(within(&text(2_000_000), 100), None);
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn test_basic_output() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"Hello, World!\r\n");
        let contents = vt.contents();
        assert!(contents.contains("Hello, World!"));
    }

    #[test]
    fn test_cursor_overwrite() {
        let mut vt = VTermProxy::new(24, 80);
        // Write "AAAA", move cursor back, overwrite with "BB"
        vt.process(b"AAAA\x1b[4DBB");
        let contents = vt.contents();
        assert!(
            contents.contains("BBAA"),
            "expected 'BBAA' but got: {}",
            contents
        );
    }

    #[test]
    fn test_line_clear() {
        let mut vt = VTermProxy::new(24, 80);
        // Write text, then clear the line with ESC[2K
        vt.process(b"old text\r\x1b[2Knew text");
        let contents = vt.contents();
        assert!(
            !contents.contains("old text"),
            "old text should be cleared: {}",
            contents
        );
        assert!(contents.contains("new text"));
    }

    #[test]
    fn test_progress_bar_overwrite() {
        let mut vt = VTermProxy::new(24, 80);
        // Simulate progress bar: write, carriage return, overwrite
        vt.process(b"[##--------] 20%\r[#####-----] 50%\r[##########] 100%");
        let contents = vt.contents();
        assert!(
            contents.contains("100%"),
            "should show final state: {}",
            contents
        );
        assert!(
            !contents.contains("20%"),
            "should not show old progress: {}",
            contents
        );
    }

    #[test]
    fn test_dsr_response() {
        let mut vt = VTermProxy::new(24, 80);
        // Move cursor to row 5, col 10, then send DSR query
        vt.process(b"\x1b[5;10H\x1b[6n");
        let responses = vt.take_responses();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0], b"\x1b[5;10R");
    }

    #[test]
    fn test_dsr_response_after_seed_cursor() {
        // A child started on row 4 of the real screen asks where it is first
        // thing; the answer must be row 4, not the empty vterm's 1;1.
        let mut vt = VTermProxy::new(24, 80);
        vt.seed_cursor((0, 3));
        vt.process(b"\x1b[6n");
        assert_eq!(vt.take_responses(), vec![b"\x1b[4;1R".to_vec()]);

        // A position past the screen (stale size, odd terminal) clamps
        // instead of panicking.
        let mut vt = VTermProxy::new(24, 80);
        vt.seed_cursor((200, 100));
        vt.process(b"\x1b[6n");
        assert_eq!(vt.take_responses(), vec![b"\x1b[24;80R".to_vec()]);
    }

    #[test]
    fn test_da_response() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[c");
        let responses = vt.take_responses();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0], b"\x1b[?1;2c");
    }

    #[test]
    fn test_dsr_status_response() {
        // ESC[5n → terminal OK status
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[5n");
        let responses = vt.take_responses();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0], b"\x1b[0n");
    }

    #[test]
    fn test_secondary_da_not_answered() {
        // ESC[>c → secondary DA, must NOT respond as primary DA
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[>c");
        assert!(vt.take_responses().is_empty());
    }

    #[test]
    fn test_private_dsr_cursor_answered_as_decxcpr() {
        // ESC[?6n → DECXCPR: answered with the ?-prefixed CPR form, never the
        // plain one. Claude Code polls this per render; unanswered it re-asks
        // forever and console viewers' xterms answer instead (stdin-flash loop).
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[5;10H\x1b[?6n");
        let responses = vt.take_responses();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0], b"\x1b[?5;10R");
    }

    #[test]
    fn test_other_private_dsr_not_answered() {
        // ESC[?5n (private status) has no plain-CPR answer — stays silent
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[?5n");
        assert!(vt.take_responses().is_empty());
    }

    #[test]
    fn query_only_matches_idle_claude_polling() {
        // One poll, and the burst a single PTY read can coalesce.
        assert!(is_query_only(b"\x1b[?6n"));
        assert!(is_query_only(b"\x1b[?6n\x1b[?6n\x1b[?6n"));
        assert!(is_query_only(b"\x1b[6n\x1b[5n"));
    }

    #[test]
    fn query_only_matches_other_queries() {
        for q in [
            &b"\x1b[c"[..],
            b"\x1b[0c",
            b"\x1b[>c",
            b"\x1b[>0c",
            b"\x1b[=c",
            b"\x1b[>q",
            b"\x1b[>0q",
            b"\x1b[?u",
            b"\x1b[?2026$p",
            b"\x1b[4$p",
            b"\x1b]11;?\x07",
            b"\x1b]10;?\x1b\\",
            b"\x1b]4;1;?\x07",
            b"\x1b[>0q\x1b[?u\x1b[c",
        ] {
            assert!(is_query_only(q), "{:?}", String::from_utf8_lossy(q));
        }
    }

    #[test]
    fn query_only_rejects_real_output() {
        for out in [
            &b""[..],
            b"hello",
            b"\x1b[?6nhi", // a query plus text is real output
            b"hi\x1b[?6n",
            b"\x1b[?25h",        // cursor visibility changes the screen
            b"\x1b[2J",          // clear screen
            b"\x1b[38;2;1;2;3m", // SGR
            b"\x1b[5;10H",       // cursor move
            b"\x1b]0;title\x07", // title set
            b"\x1b[>4;2n",       // XTMODKEYS reset sets state
            b"\x1b[>1u",         // kitty keyboard push sets state
            b"\x1b[2 q",         // cursor style
            b"\x1b[1c",          // not a DA request
            b"\x1b[?6",          // split mid-sequence
            b"\x1b",
            b"\x1b]11;?",    // unterminated OSC
            b"\x1b]4;?\x07", // OSC 4 without an index
            b"\x1b[$p",      // DECRQM without a mode
        ] {
            assert!(!is_query_only(out), "{:?}", String::from_utf8_lossy(out));
        }
    }

    #[test]
    fn query_only_chunks_render_nothing() {
        // The property the raw log relies on: dropping such a chunk leaves the
        // replayed screen unchanged.
        let mut a = VTermProxy::new(5, 20);
        let mut b = VTermProxy::new(5, 20);
        a.process(b"ready\r\n> ");
        b.process(b"ready\r\n> ");
        b.process(b"\x1b[?6n\x1b[6n\x1b[c\x1b[>0q\x1b[?u\x1b]11;?\x07\x1b[?2026$p");
        assert_eq!(a.contents(), b.contents());
        assert_eq!(a.cursor_position(), b.cursor_position());
    }

    #[test]
    fn test_resize() {
        let mut vt = VTermProxy::new(24, 80);
        vt.resize(30, 120);
        let (row, col) = vt.parser.screen().size();
        assert_eq!(row, 30);
        assert_eq!(col, 120);
    }

    #[test]
    fn test_zero_dimensions_clamped() {
        // Both new() and resize() must clamp 0 → 1 to avoid vt100 panics
        let mut vt = VTermProxy::new(0, 0);
        let (row, col) = vt.parser.screen().size();
        assert!(row >= 1);
        assert!(col >= 1);
        vt.resize(0, 0);
        let (row, col) = vt.parser.screen().size();
        assert!(row >= 1);
        assert!(col >= 1);
    }

    #[test]
    fn test_ansi_colors_stripped_in_contents() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"\x1b[31mRed\x1b[0m Normal");
        let contents = vt.contents();
        assert_eq!(contents.trim(), "Red Normal");
        assert!(!contents.contains("\x1b"));
    }

    #[test]
    fn test_screen_clear() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"line 1\r\nline 2\r\n\x1b[2J\x1b[1;1Hfresh start");
        let contents = vt.contents();
        assert!(contents.contains("fresh start"));
        assert!(
            !contents.contains("line 1"),
            "screen should be cleared: {}",
            contents
        );
    }

    #[test]
    fn test_dump_scrollback_recovers_lines_scrolled_off_screen() {
        // 3-row screen; write 10 lines so the first 7 scroll into history.
        // Trailing '!' terminator keeps "line 1!" from matching "line 10!".
        let mut vt = VTermProxy::new(3, 80);
        for i in 1..=10 {
            vt.process(format!("line {i}!\r\n").as_bytes());
        }

        // The visible screen only holds the last few lines...
        let visible = vt.contents();
        assert!(
            !visible.contains("line 1!"),
            "early line should have scrolled off the visible screen: {visible}"
        );

        // ...but dump_scrollback walks the scrollback and recovers the whole
        // history, start to end.
        let full = vt.dump_scrollback();
        assert!(
            full.contains("line 1!"),
            "dump should recover line 1: {full}"
        );
        assert!(
            full.contains("line 5!"),
            "dump should recover line 5: {full}"
        );
        assert!(
            full.contains("line 10!"),
            "dump should recover line 10: {full}"
        );
        // Ordered: line 1 appears before line 10.
        assert!(full.find("line 1!").unwrap() < full.find("line 10!").unwrap());

        // The viewport is restored to the live screen after dumping.
        assert_eq!(vt.contents(), visible);
    }

    #[test]
    fn test_dump_scrollback_no_scrollback_returns_visible() {
        let mut vt = VTermProxy::new(24, 80);
        vt.process(b"hello\r\nworld");
        let full = vt.dump_scrollback();
        assert!(full.contains("hello"));
        assert!(full.contains("world"));
    }

    #[test]
    fn test_alternate_screen_detection() {
        let mut vt = VTermProxy::new(24, 80);
        assert!(!vt.alternate_screen());
        vt.process(b"\x1b[?1049h"); // enter alternate screen
        assert!(vt.alternate_screen());
        vt.process(b"\x1b[?1049l"); // leave alternate screen
        assert!(!vt.alternate_screen());
    }

    // ---- render_text vs the cell-backed replay ---------------------------

    /// `render_text` must return exactly what the cell-backed replay returns.
    fn assert_same_render(data: &[u8], rows: u16, cols: u16) {
        let old = render_text_with_cells(data, rows, cols);
        let mut replay = TextReplay::new(rows, cols);
        replay.feed(data);
        assert!(
            !replay.lost_count,
            "the replay lost count of scrolled rows ({rows}x{cols}, {} bytes)",
            data.len()
        );
        let new = replay.finish();
        if old != new {
            let at = old.iter().zip(&new).position(|(a, b)| a != b);
            panic!(
                "render mismatch ({rows}x{cols}, {} bytes): {} vs {} rows, first difference at {at:?}\nold tail: {:?}\nnew tail: {:?}",
                data.len(),
                old.len(),
                new.len(),
                &old[old.len().saturating_sub(5)..],
                &new[new.len().saturating_sub(5)..],
            );
        }
    }

    /// A Claude-style inline TUI: transcript lines scroll off the top while a
    /// spinner block at the bottom is redrawn in place.
    fn inline_tui(frames: usize) -> Vec<u8> {
        let mut out = String::new();
        let spin = ['✶', '✻', '✢', '✳', '✽', '·'];
        for i in 0..frames {
            if i > 0 {
                out.push_str("\x1b[4A\r");
            }
            if i % 3 == 0 {
                out.push_str(&format!(
                    "\x1b[2K\x1b[32m●\x1b[0m step {i}: compile the cache module\r\n"
                ));
            }
            if i % 17 == 0 {
                out.push_str("\x1b[2K  ⎿  ☒ parse the config\r\n");
                out.push_str("\x1b[2K     ◼ render the list\r\n");
                out.push_str("\x1b[2K     ☐ write the tests\r\n");
            }
            out.push_str(&format!(
                "\x1b[2K{} Thinking… ({i}s · esc to interrupt)\r\n",
                spin[i % spin.len()]
            ));
            out.push_str(
                "\x1b[2K╭────────────╮\r\n\x1b[2K│ >          │\r\n\x1b[2K╰────────────╯\r\n",
            );
        }
        out.into_bytes()
    }

    #[test]
    fn render_text_matches_on_a_scrolling_spinner_tui() {
        let data = inline_tui(400);
        assert_same_render(&data, 50, 200);
        assert_same_render(&data, 24, 80);
        // Status/badge windows start mid-stream, often mid-sequence.
        for cut in [1, 7, 4096, data.len() - 32_768.min(data.len() - 1)] {
            assert_same_render(&data[cut..], 50, 200);
        }
        let lines = render_text(&data, 50, 200);
        assert!(lines.iter().any(|l| l.starts_with("● step 0:")));
        assert!(lines.iter().any(|l| l.contains("Thinking… (399s")));
    }

    #[test]
    fn render_text_matches_on_the_alternate_screen() {
        let mut data = b"before\r\n".repeat(80);
        data.extend_from_slice(b"\x1b[?1049h\x1b[2J");
        for i in 0..200 {
            data.extend_from_slice(
                format!(
                    "\x1b[?2026h\x1b[{};1H\x1b[2Kframe {i}\x1b[48;1H✻ Working ({i}s)\x1b[?2026l",
                    i % 40 + 1
                )
                .as_bytes(),
            );
        }
        assert_same_render(&data, 50, 200);
        assert_eq!(
            render_text(&data, 50, 200).last().unwrap(),
            "✻ Working (199s)"
        );
        // Leaving it again puts the scrolled-off normal-buffer rows back.
        data.extend_from_slice(b"\x1b[?1049lafter\r\n");
        assert_same_render(&data, 50, 200);
        // Toggling inside one write, and the 47/1047 forms.
        let mut flips = Vec::new();
        for i in 0..120 {
            flips.extend_from_slice(
                format!("row {i}\r\n\x1b[?47hx\x1b[?47l\x1b[?1047hy\x1b[?1047l").as_bytes(),
            );
        }
        assert_same_render(&flips, 10, 40);
    }

    #[test]
    fn render_text_matches_past_the_scrollback_cap() {
        let mut data = Vec::new();
        for i in 0..(SCROLLBACK_ROWS + 300) {
            data.extend_from_slice(format!("line {i}\r\n").as_bytes());
        }
        assert_same_render(&data, 50, 200);
        let lines = render_text(&data, 50, 200);
        assert_eq!(lines.len(), SCROLLBACK_ROWS + 49);
        assert_eq!(lines[0], "line 251");
    }

    #[test]
    fn render_text_matches_on_resets_scroll_regions_and_bulk_scrolls() {
        let cases: Vec<Vec<u8>> = vec![
            // full reset drops the history
            [
                b"a\r\n".repeat(120),
                b"\x1bcfresh\r\n".to_vec(),
                b"b\r\n".repeat(70),
            ]
            .concat(),
            // reset while on the alternate screen
            [b"a\r\n".repeat(90), b"\x1b[?1049hzzz\x1bcafter".to_vec()].concat(),
            // CSI n S, bounded by the screen height, in one byte
            [
                b"x\r\n".repeat(30),
                b"\x1b[999Sy\x1b[5S\x1b[S".to_vec(),
                b"z\r\n".repeat(30),
            ]
            .concat(),
            // scroll regions keep rows out of history
            [
                b"\x1b[2;8r\x1b[8;1H".to_vec(),
                b"r\n".repeat(50),
                b"\x1b[r\x1b[10;1H".to_vec(),
                b"n\n".repeat(30),
            ]
            .concat(),
            // wrapping off the last row scrolls too; wide characters
            "界".repeat(3000).into_bytes(),
            "x".repeat(20_000).into_bytes(),
            // trailing blank rows: cleared screen, blank lines, nothing at all
            [b"text\r\n".repeat(60), b"\x1b[2J".to_vec()].concat(),
            [b"text\r\n".to_vec(), b"\r\n".repeat(500)].concat(),
            b"   \r\n\r\n".to_vec(),
            b"\r\n\r\n".to_vec(),
            Vec::new(),
            // ESC c / CSI ... S / h / l split across steps and sequences
            b"\x1b".to_vec(),
            [
                b"q\n".repeat(64),
                b"\x1b[".to_vec(),
                b"12".to_vec(),
                b"S".to_vec(),
            ]
            .concat(),
        ];
        for (i, data) in cases.iter().enumerate() {
            for (rows, cols) in [(50, 200), (5, 10), (2, 3), (60, 30)] {
                let result = std::panic::catch_unwind(|| assert_same_render(data, rows, cols));
                assert!(result.is_ok(), "case {i} at {rows}x{cols}");
            }
        }
    }

    #[test]
    fn render_text_matches_on_random_terminal_noise() {
        // Deterministic soup of the tokens TUIs emit, weighted toward the ones
        // that scroll, switch screens or reset.
        let tokens: &[&[u8]] = &[
            b"\n",
            b"\r\n",
            b"\r",
            b"\x0b",
            b"\x0c",
            b"\x08",
            b"\t",
            b"word ",
            b"h",
            b"l",
            b"c",
            b"S",
            "界".as_bytes(),
            "✻ ".as_bytes(),
            b"\x1b[2K",
            b"\x1b[J",
            b"\x1b[2J",
            b"\x1b[H",
            b"\x1b[3A",
            b"\x1b[12;4H",
            b"\x1b[S",
            b"\x1b[7S",
            b"\x1b[60S",
            b"\x1b[T",
            b"\x1b[2L",
            b"\x1b[3M",
            b"\x1b[?1049h",
            b"\x1b[?1049l",
            b"\x1b[?47h",
            b"\x1b[?47l",
            b"\x1bc",
            b"\x1bM",
            b"\x1b7",
            b"\x1b8",
            b"\x1b[3;9r",
            b"\x1b[r",
            b"\x1b[31m",
            b"\x1b[0m",
            b"\x1b[?6n",
            b"\x1b]0;title\x07",
            b"\x1b[",
            b"\x1b",
        ];
        let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for round in 0..150 {
            let mut data = Vec::new();
            let len = 50 + (next() % 1500) as usize;
            for _ in 0..len {
                let t = tokens[(next() % tokens.len() as u64) as usize];
                // Newlines dominate real output: weight them up so history fills.
                if next() % 3 == 0 {
                    data.extend_from_slice(b"\r\n");
                }
                data.extend_from_slice(t);
            }
            let (rows, cols) = [(50, 200), (8, 20), (3, 5), (24, 80)][round % 4];
            let result = std::panic::catch_unwind(|| assert_same_render(&data, rows, cols));
            assert!(result.is_ok(), "round {round} at {rows}x{cols}");
        }
    }

    #[test]
    fn render_text_keeps_few_rows_of_cells() {
        // The point of TextReplay: history lives in the parser only as a short
        // window, never as SCROLLBACK_ROWS rows of cells.
        let replay = TextReplay::new(50, 200);
        assert!(replay.window <= 64, "window {}", replay.window);
        let replay = TextReplay::new(200, 80);
        assert_eq!(replay.window, 202);
    }
}
