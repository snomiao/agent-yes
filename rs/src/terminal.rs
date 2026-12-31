//! The terminal the TypeScript draws an agent's log with, as far as its text goes.
//!
//! `ay tail`, `ay cat` and what follows a log print rows, and both runtimes have
//! to print the same ones. So this keeps to what xterm.js 6 does (InputHandler,
//! EscapeSequenceParser, Buffer, BufferLine and UnicodeV6 in its sources), also
//! where other terminals do something else. Colours, links, titles and answers
//! to queries leave no text, and are left out. The tables of widths are those of
//! xterm.js (MIT license, by its authors), after Markus Kuhn's wcwidth.
//!
//! `ts/tests/terminalCorpus.ts` writes texts and what xterm.js makes of them;
//! the tests below compare.

use crate::cli_read::js;
use std::collections::VecDeque;

/// 16 bytes: the daemon draws the end of every agent's log again and again.
#[derive(Clone)]
struct Cell {
    /// NOTHING, or the character.
    text: char,
    /// In columns. 0: the second half of a wide character, or a mark by itself.
    width: u8,
    /// Kept by a selective erase (DECSCA).
    protected: bool,
    /// What was put on the character.
    marks: Option<Box<String>>,
}

const NOTHING: char = '\0';

impl Cell {
    fn new(text: char, width: u8, protected: bool) -> Self {
        Cell {
            text,
            width,
            protected,
            marks: None,
        }
    }

    fn empty(protected: bool) -> Self {
        Cell::new(NOTHING, 1, protected)
    }

    fn chars(&self) -> impl Iterator<Item = char> + '_ {
        let text = Some(self.text).filter(|c| *c != NOTHING);
        text.into_iter()
            .chain(self.marks.iter().flat_map(|marks| marks.chars()))
    }
}

struct Line {
    cells: Vec<Cell>,
    /// It goes on from the one above.
    wrapped: bool,
}

impl Line {
    fn new(cols: usize) -> Self {
        Line {
            cells: vec![Cell::empty(false); cols],
            wrapped: false,
        }
    }

    fn width(&self, x: usize) -> usize {
        self.cells.get(x).map_or(0, |cell| usize::from(cell.width))
    }

    /// The cursor can be behind the last column, where nothing is kept.
    fn set(&mut self, x: usize, cell: Cell) {
        if let Some(old) = self.cells.get_mut(x) {
            *old = cell;
        }
    }

    /// Empties the columns `from..to`, and what is left of a wide character there.
    fn erase(&mut self, from: usize, to: usize, selective: bool) {
        let kept = |line: &Self, x: usize| selective && line.cells[x].protected;
        if from > 0 && self.width(from - 1) == 2 && !kept(self, from - 1) {
            self.set(from - 1, Cell::empty(false));
        }
        for x in from..to.min(self.cells.len()) {
            if !kept(self, x) {
                self.set(x, Cell::empty(false));
            }
        }
    }

    fn clear(&mut self, selective: bool) {
        self.erase(0, self.cells.len(), selective);
        self.wrapped = false;
    }

    fn insert(&mut self, at: usize, count: usize, protected: bool) {
        let last = self.cells.len() - 1;
        let at = at % self.cells.len();
        if at > 0 && self.width(at - 1) == 2 {
            self.set(at - 1, Cell::empty(protected));
        }
        let rest = &mut self.cells[at..];
        let count = count.min(rest.len());
        rest.rotate_right(count);
        rest[..count].fill(Cell::empty(protected));
        if self.width(last) == 2 {
            self.set(last, Cell::empty(protected));
        }
    }

    fn delete(&mut self, at: usize, count: usize) {
        let at = at % self.cells.len();
        let rest = &mut self.cells[at..];
        let count = count.min(rest.len());
        rest.rotate_left(count);
        let left = rest.len() - count;
        rest[left..].fill(Cell::empty(false));
        if at > 0 && self.width(at - 1) == 2 {
            self.set(at - 1, Cell::empty(false));
        }
    }

    fn mark(&mut self, x: usize, mark: char, width: u8) {
        if let Some(cell) = self.cells.get_mut(x) {
            cell.width = width;
            if cell.text == NOTHING {
                cell.text = mark;
            } else {
                cell.marks.get_or_insert_default().push(mark);
            }
        }
    }

    fn text(&self) -> String {
        self.text_from(0)
    }

    fn text_from(&self, x: usize) -> String {
        let used = self.cells.iter().rposition(|cell| cell.text != NOTHING);
        let mut text = self.text_in(x, used.map_or(0, |last| last + 1));
        text.truncate(js::trim_end(&text).len());
        text
    }

    /// The text of the columns from `x` to before `end`, with the blanks at its end.
    fn text_in(&self, mut x: usize, end: usize) -> String {
        let mut text = String::with_capacity(end);
        while x < end {
            let cell = &self.cells[x];
            if cell.text == NOTHING {
                text.push(' ');
            }
            text.extend(cell.chars());
            x += usize::from(cell.width).max(1);
        }
        text
    }
}

/// How many of the rows that scrolled off the screen are kept.
pub(crate) const SCROLLBACK: usize = 50_000;

/// The rows a terminal of `rows` by `cols` shows after `log`, with those that
/// scrolled off it. (`renderRawLogLines` in ts/subcommands.ts.)
pub fn render(log: &[u8], rows: usize, cols: usize) -> Vec<String> {
    let mut terminal = Terminal::new(rows, cols, SCROLLBACK);
    terminal.feed(log);
    terminal.lines()
}

/// Characters that another set shows for ASCII ones: pairs of one and the other.
type Charset = Option<&'static str>;

/// What `ESC (` and the like name. Every other name is the usual set.
fn charset(name: u8) -> Charset {
    Some(match name {
        b'0' => "`◆a▒b␉c␌d␍e␊f°g±h␤i␋j┘k┐l┌m└n┼o⎺p⎻q─r⎼s⎽t├u┤v┴w┬x│y≤z≥{π|≠}£~·",
        b'A' => "#£",
        b'4' => "#£@¾[i\\½]|{¨|f}¼~´",
        b'C' | b'5' => "[Ä\\Ö]Å^Ü`é{ä|ö}å~ü",
        b'R' => "#£@à[°\\ç]§{é|ù}è~¨",
        b'Q' => "@à[â\\ç]ê^î`ô{é|ù}è~û",
        b'K' => "@§[Ä\\Ö]Ü{ä|ö}ü~ß",
        b'Y' => "#£@§[°\\ç]é`ù{à|ò}è~ì",
        b'E' | b'6' => "@Ä[Æ\\Ø]Å^Ü`ä{æ|ø}å~ü",
        b'Z' => "#£@§[¡\\Ñ]¿{°|ñ}ç",
        b'H' | b'7' => "@É[Ä\\Ö]Å^Ü`é{ä|ö}å~ü",
        b'=' => "#ù@à[é\\ç]ê^î_è`ô{ä|ö}ü~û",
        _ => return None,
    })
}

/// One of a terminal's two screens. Its rows are counted from the oldest one above
/// it that there is.
pub(crate) struct Screen {
    /// The rows above it. Nothing can change them any more.
    history: VecDeque<String>,
    /// Its rows. The alternate screen has none until it is shown.
    lines: Vec<Line>,
    x: usize,
    y: usize,
    /// The first and the last row that scroll.
    top: usize,
    bottom: usize,
    saved: Saved,
    tabs: Vec<bool>,
}

/// A saved cursor.
#[derive(Clone, Copy, Default)]
struct Saved {
    x: usize,
    /// Its row, counted from the first of the history.
    row: usize,
    charset: Charset,
    protects: bool,
}

impl Screen {
    fn new(rows: usize, cols: usize) -> Self {
        Screen {
            history: VecDeque::new(),
            lines: (0..rows).map(|_| Line::new(cols)).collect(),
            x: 0,
            y: 0,
            top: 0,
            bottom: rows.saturating_sub(1),
            saved: Saved::default(),
            tabs: (0..cols).map(|x| x % 8 == 0).collect(),
        }
    }

    /// How many rows there are above it.
    pub(crate) fn rows_above(&self) -> usize {
        self.history.len()
    }

    /// With those above it.
    pub(crate) fn rows(&self) -> usize {
        self.history.len() + self.lines.len()
    }

    /// The row the cursor is in.
    pub(crate) fn cursor_row(&self) -> usize {
        self.history.len() + self.y
    }

    /// The text of a row.
    pub(crate) fn row(&self, at: usize) -> String {
        let on_screen = || self.lines.get(at - self.history.len()).map(Line::text);
        let row = self.history.get(at).cloned().or_else(on_screen);
        row.unwrap_or_default()
    }

    /// What writes the row of the cursor again, and leaves the cursor in the same place.
    pub(crate) fn begun_row(&self) -> String {
        let line = &self.lines[self.y];
        let x = self.x.min(line.cells.len());
        let (before, after) = (line.text_in(0, x), line.text_from(x));
        match after.is_empty() {
            true => before,
            false => format!("{before}\x1b7{after}\x1b8"),
        }
    }

    fn line(&mut self) -> &mut Line {
        &mut self.lines[self.y]
    }

    /// Whether the cursor is in a row that scrolls.
    fn scrolls_here(&self) -> bool {
        (self.top..=self.bottom).contains(&self.y)
    }

    /// Moves the rows from `first` to the last that scrolls up by `count`, down
    /// if `down`. What leaves them is gone.
    fn shift(&mut self, first: usize, count: usize, down: bool) {
        let rows = &mut self.lines[first..=self.bottom];
        let count = count.min(rows.len());
        let new = if down {
            rows.rotate_right(count);
            &mut rows[..count]
        } else {
            rows.rotate_left(count);
            let left = rows.len() - count;
            &mut rows[left..]
        };
        new.iter_mut().for_each(|line| line.clear(false));
    }
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    Ground,
    Escape,
    EscapeMore,
    Csi,
    CsiParam,
    CsiMore,
    CsiIgnore,
    /// In the text of an OSC.
    Osc,
    Dcs,
    DcsParam,
    DcsMore,
    DcsIgnore,
    DcsText,
    /// In an SOS, PM or APC.
    OtherText,
}

const NORMAL: usize = 0;
const ALTERNATE: usize = 1;
/// The most parameters of a sequence, and the highest value of one.
const MOST_PARAMS: usize = 32;
const HIGHEST: usize = 0x7fff_ffff;

pub struct Terminal {
    rows: usize,
    cols: usize,
    scrollback: usize,
    /// The bytes of a character that has more of them.
    begun: Vec<u8>,
    state: State,
    /// What a sequence has besides parameters and the last character.
    collected: Vec<u8>,
    params: Vec<usize>,
    /// Which of them have values of their own behind a colon.
    colons: Vec<bool>,
    /// The width of what was printed last, if a mark can join it. Else 0.
    joinable: usize,
    /// The last thing was a character to show.
    printing: bool,
    screens: [Screen; 2],
    active: usize,
    /// How many rows a full history has lost since `take_lost`.
    lost: usize,
    charset: Charset,
    charsets: [Charset; 4],
    level: usize,
    wraps: bool,
    wraps_back: bool,
    inserts: bool,
    origin: bool,
    /// A line feed goes to the start of the line as well.
    returns: bool,
    protects: bool,
}

impl Terminal {
    /// Of the rows above the screen it keeps `scrollback`. A size that no screen
    /// has, from a broken file, does not take all memory.
    pub fn new(rows: usize, cols: usize, scrollback: usize) -> Self {
        let cols = cols.clamp(2, 10_000);
        let rows = rows.clamp(1, 4_000_000 / cols);
        Terminal {
            rows,
            cols,
            scrollback,
            begun: Vec::new(),
            state: State::Ground,
            collected: Vec::new(),
            params: Vec::new(),
            colons: Vec::new(),
            joinable: 0,
            printing: false,
            screens: [Screen::new(rows, cols), Screen::new(0, cols)],
            active: NORMAL,
            lost: 0,
            charset: None,
            charsets: [None; 4],
            level: 0,
            wraps: true,
            wraps_back: false,
            inserts: false,
            origin: false,
            returns: false,
            protects: false,
        }
    }

    /// Every row it has, the oldest first, without the empty ones at the end.
    pub fn lines(&self) -> Vec<String> {
        let screen = self.shown();
        let mut lines: Vec<String> = screen.history.iter().cloned().collect();
        lines.extend(screen.lines.iter().map(Line::text));
        while lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        lines
    }

    /// The screen that is shown.
    pub(crate) fn shown(&self) -> &Screen {
        &self.screens[self.active]
    }

    /// The normal one, which is still there behind the alternate one.
    pub(crate) fn normal(&self) -> &Screen {
        &self.screens[NORMAL]
    }

    pub(crate) fn is_alternate(&self) -> bool {
        self.active == ALTERNATE
    }

    /// How many rows there was no more room for above the normal screen since this
    /// was asked last: the others moved up by as many.
    pub(crate) fn take_lost(&mut self) -> usize {
        std::mem::take(&mut self.lost)
    }

    /// The same, and it is not forgotten yet.
    pub(crate) fn lost(&self) -> usize {
        self.lost
    }

    /// The bytes of a character that goes on in what is fed next.
    pub(crate) fn begun(&self) -> &[u8] {
        &self.begun
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if let Some(c) = self.decode(byte) {
                self.take(c);
            }
        }
    }

    /// The character that `byte` completes. What is no UTF-8 is skipped, and so
    /// is a byte order mark.
    fn decode(&mut self, byte: u8) -> Option<char> {
        let more = byte & 0xc0 == 0x80;
        if !more {
            self.begun.clear();
        }
        if byte < 0x80 {
            return Some(char::from(byte));
        }
        self.begun.push(byte);
        let length = match self.begun[0] {
            0xf0.. => 4,
            0xe0.. => 3,
            _ => 2,
        };
        if self.begun.len() < length {
            return None;
        }
        let text = std::str::from_utf8(&self.begun).ok();
        let c = text.and_then(|text| text.chars().next());
        self.begun.clear();
        c.filter(|c| *c != '\u{feff}')
    }

    fn take(&mut self, c: char) {
        if self.state == State::Ground && matches!(c, ' '..='~' | '\u{a0}'..) {
            if !std::mem::replace(&mut self.printing, true) {
                self.mend_before();
            }
            return self.print(c);
        }
        self.printing = false;
        self.state = self.step(c);
    }

    /// Text that begins in the middle of a wide character leaves nothing of it.
    fn mend_before(&mut self) {
        let empty = Cell::empty(self.protects);
        let screen = self.screen();
        let x = screen.x;
        if x > 0 && screen.line().width(x - 1) == 2 {
            screen.line().set(x - 1, empty);
        }
    }

    /// What `c` does where it is not text to show, and what is expected next.
    fn step(&mut self, c: char) -> State {
        use State::*;
        let state = self.state;
        match c {
            '\x1b' => {
                if matches!(state, Osc | DcsText) {
                    self.joinable = 0;
                }
                return self.begin(Escape);
            }
            '\u{9b}' => return self.begin(Csi),
            '\u{90}' => return self.begin(Dcs),
            '\u{9d}' => return Osc,
            '\u{98}' | '\u{9e}' | '\u{9f}' => return OtherText,
            '\u{9c}' => {
                if matches!(state, Osc | DcsText) {
                    self.joinable = 0;
                }
                return Ground;
            }
            '\x18' | '\x1a' | '\u{80}'..='\u{9f}' => {
                self.control(c);
                return Ground;
            }
            _ => {}
        }
        if !c.is_ascii() {
            return match state {
                Osc | CsiIgnore | DcsIgnore | DcsText => state,
                _ => Ground,
            };
        }
        match (state, c as u8) {
            (Osc, 0x07) => {
                self.joinable = 0;
                Ground
            }
            (Osc | OtherText | DcsIgnore | DcsText, _) | (_, 0x7f) => state,
            (Dcs | DcsParam | DcsMore, 0..=0x1f) => state,
            // In the middle of a sequence too it counts at once.
            (_, 0..=0x1f) => {
                self.control(c);
                state
            }
            (Ground, _) => Ground,

            (Escape, b'[') => self.begin(Csi),
            (Escape, b']') => Osc,
            (Escape, b'P') => self.begin(Dcs),
            (Escape, b'X' | b'^' | b'_') => OtherText,
            (Escape | EscapeMore, byte @ 0x20..=0x2f) => self.collect(byte, EscapeMore),
            (Escape | EscapeMore, byte) => {
                self.escape(byte);
                self.joinable = 0;
                Ground
            }

            (Csi | CsiParam, byte @ b'0'..=b';') => {
                self.param(byte);
                CsiParam
            }
            (Csi, byte @ b'<'..=b'?') => self.collect(byte, CsiParam),
            (CsiParam, b'<'..=b'?') | (CsiMore, b'0'..=b'?') => CsiIgnore,
            (Csi | CsiParam | CsiMore, byte @ 0x20..=0x2f) => self.collect(byte, CsiMore),
            (Csi | CsiParam | CsiMore, byte) => {
                self.control_sequence(byte);
                self.joinable = 0;
                Ground
            }
            (CsiIgnore, 0x40..) => Ground,
            (CsiIgnore, _) => CsiIgnore,

            (Dcs | DcsParam, b'0'..=b';') => DcsParam,
            (Dcs, b'<'..=b'?') => DcsParam,
            (DcsParam, b'<'..=b'?') | (DcsMore, b'0'..=b'?') => DcsIgnore,
            (Dcs | DcsParam | DcsMore, 0x20..=0x2f) => DcsMore,
            (Dcs | DcsParam | DcsMore, _) => DcsText,
        }
    }

    fn begin(&mut self, state: State) -> State {
        self.collected.clear();
        self.params.clear();
        self.params.push(0);
        self.colons.clear();
        self.colons.push(false);
        state
    }

    fn collect(&mut self, byte: u8, state: State) -> State {
        self.collected.push(byte);
        state
    }

    fn param(&mut self, byte: u8) {
        match byte {
            b';' => {
                self.params.push(0);
                self.colons.push(false);
            }
            b':' => *self.colons.last_mut().unwrap() = true,
            _ if *self.colons.last().unwrap() => {}
            _ => {
                let value = self.params.last_mut().unwrap();
                *value = (*value * 10 + usize::from(byte - b'0')).min(HIGHEST);
            }
        }
        // It counts no more of them, and the digits after that neither.
        self.params.truncate(MOST_PARAMS + 1);
        self.colons.truncate(MOST_PARAMS + 1);
    }

    fn screen(&mut self) -> &mut Screen {
        &mut self.screens[self.active]
    }

    fn print(&mut self, c: char) {
        let c = self.charset.map_or(c, |set| shown_as(set, c));
        let own = width(c);
        let joins = own == 0 && self.joinable > 0;
        let width = if joins { self.joinable } else { own };
        self.joinable = width;
        let (cols, protected) = (self.cols, self.protects);
        let x = self.screen().x;
        if joins {
            let line = self.screen().line();
            let half = line.width(x.wrapping_sub(1)) == 0;
            return line.mark(x.wrapping_sub(1 + usize::from(half)), c, width as u8);
        }
        if x + width > cols {
            if self.wraps {
                let line = self.screen().line();
                (x..cols).for_each(|x| line.set(x, Cell::empty(protected)));
                self.down();
                self.screen().x = 0;
                self.screen().line().wrapped = true;
            } else {
                self.screen().x = cols - 1;
                if width == 2 {
                    return;
                }
            }
        }
        let inserts = self.inserts;
        let screen = self.screen();
        let x = screen.x;
        let line = screen.line();
        if inserts {
            line.insert(x, width, protected);
        }
        line.set(x, Cell::new(c, width as u8, protected));
        if width == 2 {
            line.set(x + 1, Cell::new(NOTHING, 0, protected));
        }
        screen.x += width.max(1);
    }

    /// To the next row, which is a new one after the last that scrolls. False:
    /// there is none.
    fn down(&mut self) -> bool {
        let rows = self.rows;
        let screen = self.screen();
        if screen.y == screen.bottom {
            self.scroll();
        } else if screen.y + 1 < rows {
            screen.y += 1;
        } else {
            return false;
        }
        true
    }

    fn scroll(&mut self) {
        let keeps = match self.active {
            NORMAL => self.scrollback,
            _ => 0,
        };
        let mut is_full = false;
        let screen = self.screen();
        if screen.top == 0 && keeps > 0 {
            let row = screen.lines[0].text();
            screen.history.push_back(row);
            is_full = screen.history.len() > keeps;
            if is_full {
                screen.history.pop_front();
            }
        }
        screen.shift(screen.top, 1, false);
        self.lost += usize::from(is_full);
    }

    /// The control character `c`.
    fn control(&mut self, c: char) {
        self.joinable = 0;
        let cols = self.cols;
        match c {
            '\n'..='\x0c' => {
                if self.returns {
                    self.screen().x = 0;
                }
                let moved = self.down();
                let screen = self.screen();
                screen.line().wrapped &= !moved;
                if screen.x >= cols {
                    screen.x -= 1;
                }
            }
            '\r' => self.screen().x = 0,
            '\x08' => self.back(),
            '\t' => self.tab(1, false),
            '\x0e' => self.use_level(1),
            '\x0f' => self.use_level(0),
            '\u{84}' => self.index(),
            '\u{85}' => {
                self.screen().x = 0;
                self.index();
            }
            '\u{88}' => self.set_tab(),
            _ => {}
        }
    }

    fn back(&mut self) {
        let cols = self.cols;
        if !self.wraps_back {
            self.restrict(cols - 1);
            let screen = self.screen();
            screen.x = screen.x.saturating_sub(1);
            return;
        }
        self.restrict(cols);
        let screen = self.screen();
        if screen.x > 0 {
            screen.x -= 1;
        } else if screen.y > screen.top && screen.y <= screen.bottom && screen.line().wrapped {
            screen.line().wrapped = false;
            screen.y -= 1;
            screen.x = cols - 1;
            // An empty last column: the wide character that did not fit follows.
            let line = screen.line();
            let is_empty = line.cells[cols - 1].text == NOTHING && line.width(cols - 2) != 2;
            screen.x -= usize::from(is_empty);
        }
        self.restrict(cols - 1);
    }

    /// `count` tab stops on, or back.
    fn tab(&mut self, count: usize, back: bool) {
        let cols = self.cols;
        let screen = self.screen();
        if screen.x >= cols {
            return;
        }
        for _ in 0..count.min(cols) {
            let is_set = |x: &usize| screen.tabs[*x];
            screen.x = if back {
                (0..screen.x).rev().find(is_set).unwrap_or(0)
            } else {
                let next = (screen.x + 1..cols).find(is_set);
                next.unwrap_or(cols - 1)
            };
        }
    }

    fn set_tab(&mut self) {
        let screen = self.screen();
        if let Some(stop) = screen.tabs.get_mut(screen.x) {
            *stop = true;
        }
    }

    fn index(&mut self) {
        self.restrict(self.cols - 1);
        self.down();
    }

    fn use_level(&mut self, level: usize) {
        self.level = level;
        self.charset = self.charsets[level];
    }

    fn set_charset(&mut self, level: usize, set: Charset) {
        self.charsets[level] = set;
        if self.level == level {
            self.charset = set;
        }
    }

    fn escape(&mut self, last: u8) {
        match (self.collected.as_slice(), last) {
            ([], b'7') => self.save(),
            ([], b'8') => self.restore(),
            ([], b'D') => self.index(),
            ([], b'E') => {
                self.screen().x = 0;
                self.index();
            }
            ([], b'H') => self.set_tab(),
            ([], b'M') => {
                self.restrict(self.cols - 1);
                let screen = self.screen();
                if screen.y == screen.top {
                    screen.shift(screen.top, 1, true);
                } else {
                    screen.y = screen.y.saturating_sub(1);
                }
            }
            ([], b'c') => {
                let new = Terminal::new(self.rows, self.cols, self.scrollback);
                let returns = self.returns;
                *self = Terminal { returns, ..new };
            }
            ([], b'n' | b'}') => self.use_level(2),
            ([], b'o' | b'|') => self.use_level(3),
            ([], b'~') => self.use_level(1),
            ([b'%'], b'@' | b'G') => {
                self.use_level(0);
                self.set_charset(0, None);
            }
            ([level @ (b'(' | b')' | b'*' | b'+' | b'-' | b'.')], name)
                if name == b'B' || charset(name).is_some() =>
            {
                let level = match level {
                    b'(' => 0,
                    b')' | b'-' => 1,
                    b'*' | b'.' => 2,
                    _ => 3,
                };
                self.set_charset(level, charset(name));
            }
            ([b'#'], b'8') => {
                self.place(0, 0);
                let cell = Cell::new('E', 1, self.protects);
                let screen = self.screen();
                for line in &mut screen.lines[screen.y..] {
                    line.cells.fill(cell.clone());
                    line.wrapped = false;
                }
            }
            _ => {}
        }
    }

    fn save(&mut self) {
        let (charset, protects) = (self.charset, self.protects);
        let screen = self.screen();
        screen.saved = Saved {
            x: screen.x,
            row: screen.history.len() + screen.y,
            charset,
            protects,
        };
    }

    fn restore(&mut self) {
        let screen = self.screen();
        let saved = screen.saved;
        screen.x = saved.x;
        screen.y = saved.row.saturating_sub(screen.history.len());
        (self.charset, self.protects) = (saved.charset, saved.protects);
        self.restrict(self.cols - 1);
    }

    /// Brings the cursor back to where it may be: up to the column `last`.
    fn restrict(&mut self, last: usize) {
        let (origin, rows) = (self.origin, self.rows);
        let screen = self.screen();
        screen.x = screen.x.min(last);
        screen.y = if origin {
            screen.y.clamp(screen.top, screen.bottom)
        } else {
            screen.y.min(rows - 1)
        };
    }

    /// Puts the cursor there, in the rows that scroll if those are its origin.
    fn place(&mut self, x: usize, y: usize) {
        let (origin, last) = (self.origin, self.cols - 1);
        let screen = self.screen();
        screen.x = x;
        screen.y = if origin { screen.top + y } else { y };
        self.restrict(last);
    }

    /// `right` and `down` from where it is. With an origin of its own xterm.js
    /// counts that twice.
    fn step_by(&mut self, right: isize, down: isize) {
        let last = self.cols - 1;
        self.restrict(last);
        let screen = self.screen();
        let x = screen.x.saturating_add_signed(right);
        let y = screen.y.saturating_add_signed(down);
        self.place(x, y);
    }

    fn up_or_down(&mut self, count: usize, up: bool) {
        let screen = self.screen();
        let edge = if up {
            screen.y.checked_sub(screen.top)
        } else {
            screen.bottom.checked_sub(screen.y)
        };
        let count = edge.map_or(count, |rows| count.min(rows)) as isize;
        self.step_by(0, if up { -count } else { count });
    }

    fn control_sequence(&mut self, last: u8) {
        self.params.truncate(MOST_PARAMS);
        self.colons.truncate(MOST_PARAMS);
        let (cols, rows) = (self.cols, self.rows);
        let first = self.params[0];
        let second = self.params.get(1).copied();
        let count = first.max(1);
        let selective = self.collected == b"?";
        match (self.collected.as_slice(), last) {
            ([], b'A') => self.up_or_down(count, true),
            ([], b'B') => self.up_or_down(count, false),
            ([], b'C' | b'a') => self.step_by(count as isize, 0),
            ([], b'D') => self.step_by(-(count as isize), 0),
            ([], b'E' | b'F') => {
                self.up_or_down(count, last == b'F');
                self.screen().x = 0;
            }
            ([], b'G' | b'`') => self.set_position(Some(count - 1), None),
            ([], b'H' | b'f') => self.place(second.map_or(0, |x| x.max(1) - 1), count - 1),
            ([], b'd') => self.set_position(None, Some(count - 1)),
            ([], b'e') => self.step_by(0, count as isize),
            ([], b'I') => self.tab(count, false),
            ([], b'Z') => self.tab(count, true),
            ([], b'g') => {
                let screen = self.screen();
                match first {
                    0 => {
                        if let Some(stop) = screen.tabs.get_mut(screen.x) {
                            *stop = false;
                        }
                    }
                    3 => screen.tabs.fill(false),
                    _ => {}
                }
            }
            ([] | [b'?'], b'J') => {
                self.restrict(cols);
                self.erase_display(first, selective);
            }
            ([] | [b'?'], b'K') => {
                self.restrict(cols);
                let screen = self.screen();
                let x = screen.x;
                let line = screen.line();
                match first {
                    0 => line.erase(x, cols, selective),
                    1 => line.erase(0, x + 1, selective),
                    2 => line.erase(0, cols, selective),
                    _ => return,
                }
                if first == 2 || (first == 0 && x == 0) {
                    line.wrapped = false;
                }
            }
            ([], b'L' | b'M') => {
                self.restrict(cols - 1);
                let screen = self.screen();
                if screen.scrolls_here() {
                    screen.shift(screen.y, count, last == b'L');
                    screen.x = 0;
                }
            }
            ([], b'@' | b'P' | b'X') => {
                self.restrict(cols - 1);
                let screen = self.screen();
                let x = screen.x;
                match last {
                    b'@' => screen.line().insert(x, count, false),
                    b'P' => screen.line().delete(x, count),
                    _ => screen.line().erase(x, x + count, false),
                }
            }
            ([], b'S' | b'T') => {
                let screen = self.screen();
                screen.shift(screen.top, count, last == b'T');
            }
            ([b' '], b'@' | b'A') | ([b'\''], b'}' | b'~') => {
                let screen = self.screen();
                if !screen.scrolls_here() {
                    return;
                }
                let x = if matches!(last, b'}' | b'~') {
                    screen.x
                } else {
                    0
                };
                for line in &mut screen.lines[screen.top..=screen.bottom] {
                    match last {
                        b'@' | b'~' => line.delete(x, count),
                        _ => line.insert(x, count, false),
                    }
                    line.wrapped = false;
                }
            }
            ([], b'b') => self.repeat(count),
            ([], b'h' | b'l') => {
                for mode in self.params.clone() {
                    match mode {
                        4 => self.inserts = last == b'h',
                        20 => self.returns = last == b'h',
                        _ => {}
                    }
                }
            }
            ([b'?'], b'h' | b'l') => {
                for mode in self.params.clone() {
                    self.private_mode(mode, last == b'h');
                }
            }
            ([], b'm') if self.protects && self.resets_attributes() => self.protects = false,
            ([b'"'], b'q') => match first {
                1 => self.protects = true,
                0 | 2 => self.protects = false,
                _ => {}
            },
            ([], b'r') => {
                let bottom = second
                    .filter(|row| (1..=rows).contains(row))
                    .unwrap_or(rows);
                if bottom > count {
                    let screen = self.screen();
                    (screen.top, screen.bottom) = (count - 1, bottom - 1);
                    self.place(0, 0);
                }
            }
            ([], b's') => self.save(),
            ([], b'u') => self.restore(),
            ([b'!'], b'p') => {
                self.reset_modes();
                let screen = self.screen();
                (screen.top, screen.bottom) = (0, rows - 1);
                screen.saved = Saved {
                    row: screen.history.len(),
                    ..Saved::default()
                };
            }
            _ => {}
        }
    }

    fn reset_modes(&mut self) {
        self.charset = None;
        self.charsets = [None; 4];
        self.level = 0;
        self.wraps = true;
        self.wraps_back = false;
        self.inserts = false;
        self.origin = false;
        self.protects = false;
    }

    /// One of the two, and the other as it is; with an origin of its own the
    /// row is counted from there again.
    fn set_position(&mut self, x: Option<usize>, y: Option<usize>) {
        let screen = self.screen();
        let at = (x.unwrap_or(screen.x), y.unwrap_or(screen.y));
        self.place(at.0, at.1);
    }

    fn erase_display(&mut self, what: usize, selective: bool) {
        let cols = self.cols;
        let screen = self.screen();
        let (x, y) = (screen.x, screen.y);
        match what {
            0 => {
                screen.line().erase(x, cols, selective);
                if x == 0 {
                    screen.line().wrapped = false;
                }
                let below = &mut screen.lines[y + 1..];
                below.iter_mut().for_each(|line| line.clear(selective));
            }
            1 => {
                screen.line().erase(0, x + 1, selective);
                screen.line().wrapped = false;
                // Of the row that xterm.js takes for the next one.
                let next = (y + 1).checked_sub(screen.history.len());
                if let Some(line) = next.and_then(|y| screen.lines.get_mut(y)) {
                    line.wrapped &= x + 1 < cols;
                }
                let above = &mut screen.lines[..y];
                above.iter_mut().for_each(|line| line.clear(selective));
            }
            2 => screen
                .lines
                .iter_mut()
                .for_each(|line| line.clear(selective)),
            3 => screen.history.clear(),
            _ => {}
        }
    }

    /// The character before the cursor again, `count` times.
    fn repeat(&mut self, count: usize) {
        if self.joinable == 0 {
            return;
        }
        let joinable = self.joinable;
        let screen = self.screen();
        let x = screen.x.wrapping_sub(joinable);
        let Some(cell) = screen.line().cells.get(x) else {
            return;
        };
        let text: Vec<char> = cell.chars().collect();
        // Full rows more than all there is room for change nothing. A character can
        // have any number of marks: with many it is repeated less, so that this ends.
        let most = self.cols * (self.rows + self.scrollback + 1) / text.len().max(1);
        let more = count.saturating_sub(most) % (self.cols / joinable);
        let count = count.min(most) + more;
        self.mend_before();
        for _ in 0..count {
            text.iter().for_each(|c| self.print(*c));
        }
    }

    fn private_mode(&mut self, mode: usize, on: bool) {
        match mode {
            2 if on => (0..4).for_each(|level| self.set_charset(level, None)),
            6 => {
                self.origin = on;
                self.place(0, 0);
            }
            7 => self.wraps = on,
            45 => self.wraps_back = on,
            1048 if on => self.save(),
            1048 => self.restore(),
            47 | 1047 | 1049 => {
                if on && mode == 1049 {
                    self.save();
                }
                self.show(if on { ALTERNATE } else { NORMAL });
                if !on && mode == 1049 {
                    self.restore();
                }
            }
            _ => {}
        }
    }

    /// The other screen, with the cursor where it is on this one. The alternate
    /// one is empty each time; only its saved cursor stays.
    fn show(&mut self, screen: usize) {
        if self.active == screen {
            return;
        }
        let (x, y) = (self.screen().x, self.screen().y);
        let rows = if screen == ALTERNATE { self.rows } else { 0 };
        let saved = self.screens[ALTERNATE].saved;
        let new = Screen::new(rows, self.cols);
        self.screens[ALTERNATE] = Screen { saved, ..new };
        self.active = screen;
        (self.screen().x, self.screen().y) = (x, y);
    }

    /// Whether one of the parameters of an SGR is 0, and not part of a colour.
    fn resets_attributes(&self) -> bool {
        let mut at = 0;
        while let Some(&param) = self.params.get(at) {
            if param == 0 {
                return true;
            }
            if matches!(param, 38 | 48 | 58) {
                at += self.colour_length(at);
            }
            at += 1;
        }
        false
    }

    /// How many parameters after the one at `at` belong to its colour.
    fn colour_length(&self, at: usize) -> usize {
        let mut kind = 0;
        let mut space = 0;
        let mut after = 0;
        loop {
            if after == 1 {
                kind = self.params[at + 1];
            }
            if self.colons[at + after] {
                return after;
            }
            let done = match kind {
                5 => after + space >= 2,
                2 => after + space >= 5,
                _ => false,
            };
            if done {
                return after;
            }
            if kind != 0 {
                space = 1;
            }
            after += 1;
            if at + after >= self.params.len() || after + space >= 6 {
                return after;
            }
        }
    }
}

/// How many columns xterm.js gives a character.
fn width(c: char) -> usize {
    let c = u32::from(c);
    let within = |ranges: &[(u32, u32)]| {
        let after = ranges.partition_point(|(first, _)| *first <= c);
        after > 0 && c <= ranges[after - 1].1
    };
    if c < 0x300 {
        1
    } else if within(&MARKS) {
        0
    } else if within(&WIDE) && c != 0x303f {
        2
    } else {
        1
    }
}

fn shown_as(set: &str, c: char) -> char {
    let mut pairs = set.chars();
    while let (Some(ascii), Some(other)) = (pairs.next(), pairs.next()) {
        if ascii == c {
            return other;
        }
    }
    c
}

const WIDE: [(u32, u32); 11] = [
    (0x1100, 0x115f),
    (0x2329, 0x232a),
    (0x2e80, 0xa4cf),
    (0xac00, 0xd7a3),
    (0xf900, 0xfaff),
    (0xfe10, 0xfe19),
    (0xfe30, 0xfe6f),
    (0xff00, 0xff60),
    (0xffe0, 0xffe6),
    (0x20000, 0x2fffd),
    (0x30000, 0x3fffd),
];

const MARKS: [(u32, u32); 142] = [
    (0x300, 0x36f),
    (0x483, 0x486),
    (0x488, 0x489),
    (0x591, 0x5bd),
    (0x5bf, 0x5bf),
    (0x5c1, 0x5c2),
    (0x5c4, 0x5c5),
    (0x5c7, 0x5c7),
    (0x600, 0x603),
    (0x610, 0x615),
    (0x64b, 0x65e),
    (0x670, 0x670),
    (0x6d6, 0x6e4),
    (0x6e7, 0x6e8),
    (0x6ea, 0x6ed),
    (0x70f, 0x70f),
    (0x711, 0x711),
    (0x730, 0x74a),
    (0x7a6, 0x7b0),
    (0x7eb, 0x7f3),
    (0x901, 0x902),
    (0x93c, 0x93c),
    (0x941, 0x948),
    (0x94d, 0x94d),
    (0x951, 0x954),
    (0x962, 0x963),
    (0x981, 0x981),
    (0x9bc, 0x9bc),
    (0x9c1, 0x9c4),
    (0x9cd, 0x9cd),
    (0x9e2, 0x9e3),
    (0xa01, 0xa02),
    (0xa3c, 0xa3c),
    (0xa41, 0xa42),
    (0xa47, 0xa48),
    (0xa4b, 0xa4d),
    (0xa70, 0xa71),
    (0xa81, 0xa82),
    (0xabc, 0xabc),
    (0xac1, 0xac5),
    (0xac7, 0xac8),
    (0xacd, 0xacd),
    (0xae2, 0xae3),
    (0xb01, 0xb01),
    (0xb3c, 0xb3c),
    (0xb3f, 0xb3f),
    (0xb41, 0xb43),
    (0xb4d, 0xb4d),
    (0xb56, 0xb56),
    (0xb82, 0xb82),
    (0xbc0, 0xbc0),
    (0xbcd, 0xbcd),
    (0xc3e, 0xc40),
    (0xc46, 0xc48),
    (0xc4a, 0xc4d),
    (0xc55, 0xc56),
    (0xcbc, 0xcbc),
    (0xcbf, 0xcbf),
    (0xcc6, 0xcc6),
    (0xccc, 0xccd),
    (0xce2, 0xce3),
    (0xd41, 0xd43),
    (0xd4d, 0xd4d),
    (0xdca, 0xdca),
    (0xdd2, 0xdd4),
    (0xdd6, 0xdd6),
    (0xe31, 0xe31),
    (0xe34, 0xe3a),
    (0xe47, 0xe4e),
    (0xeb1, 0xeb1),
    (0xeb4, 0xeb9),
    (0xebb, 0xebc),
    (0xec8, 0xecd),
    (0xf18, 0xf19),
    (0xf35, 0xf35),
    (0xf37, 0xf37),
    (0xf39, 0xf39),
    (0xf71, 0xf7e),
    (0xf80, 0xf84),
    (0xf86, 0xf87),
    (0xf90, 0xf97),
    (0xf99, 0xfbc),
    (0xfc6, 0xfc6),
    (0x102d, 0x1030),
    (0x1032, 0x1032),
    (0x1036, 0x1037),
    (0x1039, 0x1039),
    (0x1058, 0x1059),
    (0x1160, 0x11ff),
    (0x135f, 0x135f),
    (0x1712, 0x1714),
    (0x1732, 0x1734),
    (0x1752, 0x1753),
    (0x1772, 0x1773),
    (0x17b4, 0x17b5),
    (0x17b7, 0x17bd),
    (0x17c6, 0x17c6),
    (0x17c9, 0x17d3),
    (0x17dd, 0x17dd),
    (0x180b, 0x180d),
    (0x18a9, 0x18a9),
    (0x1920, 0x1922),
    (0x1927, 0x1928),
    (0x1932, 0x1932),
    (0x1939, 0x193b),
    (0x1a17, 0x1a18),
    (0x1b00, 0x1b03),
    (0x1b34, 0x1b34),
    (0x1b36, 0x1b3a),
    (0x1b3c, 0x1b3c),
    (0x1b42, 0x1b42),
    (0x1b6b, 0x1b73),
    (0x1dc0, 0x1dca),
    (0x1dfe, 0x1dff),
    (0x200b, 0x200f),
    (0x202a, 0x202e),
    (0x2060, 0x2063),
    (0x206a, 0x206f),
    (0x20d0, 0x20ef),
    (0x302a, 0x302f),
    (0x3099, 0x309a),
    (0xa806, 0xa806),
    (0xa80b, 0xa80b),
    (0xa825, 0xa826),
    (0xfb1e, 0xfb1e),
    (0xfe00, 0xfe0f),
    (0xfe20, 0xfe23),
    (0xfeff, 0xfeff),
    (0xfff9, 0xfffb),
    (0x10a01, 0x10a03),
    (0x10a05, 0x10a06),
    (0x10a0c, 0x10a0f),
    (0x10a38, 0x10a3a),
    (0x10a3f, 0x10a3f),
    (0x1d167, 0x1d169),
    (0x1d173, 0x1d182),
    (0x1d185, 0x1d18b),
    (0x1d1aa, 0x1d1ad),
    (0x1d242, 0x1d244),
    (0xe0001, 0xe0001),
    (0xe0020, 0xe007f),
    (0xe0100, 0xe01ef),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_with_many_marks_is_not_repeated_without_end() {
        let mut terminal = Terminal::new(5, 20, 1000);
        let marks = "\u{301}".repeat(50);
        terminal.feed(format!("e{marks}\x1b[99999999b").as_bytes());
        let lines = terminal.lines();
        assert!(lines[0].starts_with(&format!("e{marks}e{marks}")));
        assert!(lines.iter().map(|line| line.chars().count()).sum::<usize>() < 25_000);
    }

    #[derive(Debug, serde::Deserialize)]
    struct Drawing {
        rows: usize,
        cols: usize,
        scrollback: usize,
        /// One character for each byte.
        log: String,
        lines: Vec<String>,
    }

    #[test]
    fn draws_what_xterm_js_draws() {
        let corpus = include_str!("../../tests/fixtures/terminal.jsonl");
        for line in corpus.lines() {
            let drawing: Drawing = serde_json::from_str(line).unwrap();
            let log: Vec<u8> = drawing.log.chars().map(|c| c as u8).collect();
            // In whatever pieces it comes.
            for piece in [usize::MAX, 1, 7] {
                let mut terminal = Terminal::new(drawing.rows, drawing.cols, drawing.scrollback);
                log.chunks(piece).for_each(|piece| terminal.feed(piece));
                assert_eq!(terminal.lines(), drawing.lines, "{piece}: {drawing:?}");
            }
        }
    }

    #[test]
    fn has_a_size_that_fits_into_memory() {
        assert_eq!(render(b"ab", 0, 0), ["ab"]);
        assert_eq!(render(b"a\r\nb", usize::MAX, usize::MAX), ["a", "b"]);
    }

    #[test]
    fn keeps_as_many_rows_as_the_typescript() {
        let lines = render("x\n".repeat(60_000).as_bytes(), 50, 200);
        assert_eq!(lines.len(), 50_049);
    }
}
