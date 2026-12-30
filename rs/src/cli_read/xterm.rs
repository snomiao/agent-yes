//! What the TypeScript's terminal (xterm.js) makes of an agent's log.
//!
//! The binary renders with vt100-ctt, which knows fewer sequences and takes an
//! emoji for two columns where xterm.js takes it for one. [`rows`] gives
//! vt100-ctt an input both draw the same way, or gives up: a log with anything
//! else in it is for the JavaScript.

use super::js;
use crate::vterm::{cap_line_counts, render_text_within, SCROLLBACK_ROWS};
use std::collections::HashMap;

/// `CSI ? n h` and `l` that draw nothing (cursor, mouse, paste, focus and
/// synchronized output), and 1049, the alternate screen, which both know.
const PRIVATE_MODES: [&str; 16] = [
    "1", "12", "25", "1000", "1002", "1003", "1004", "1005", "1006", "1007", "1015", "1016",
    "1049", "2004", "2026", "2031",
];

/// The rows a terminal shows after `raw`, scrollback first. Of a long text only
/// the last `tail` rows (0: all of them) have to be right. All of them are for
/// the JavaScript as soon as there are more than the scrollback keeps.
pub fn rows(raw: &[u8], rows: u16, cols: u16, tail: usize) -> Option<Vec<String>> {
    let mut input = Input::new(rows, cols);
    input.read(raw)?;
    let on_screen = || {
        let mut terminal = vt100_ctt::Parser::new(rows, cols, 0);
        terminal.process(&cap_line_counts(&input.out, rows));
        let rows: Vec<String> = terminal.screen().rows(0, cols).collect();
        input.originals(rows.iter().map(String::as_str))
    };
    // The two keep other rows above the screen: what is on it has to be enough.
    if input.other_history && !input.alternate && (tail == 0 || on_screen().len() < tail) {
        return None;
    }
    let mut lines = if input.alternate {
        on_screen()
    } else {
        let most = if tail == 0 {
            SCROLLBACK_ROWS
        } else {
            usize::MAX
        };
        let text = render_text_within(&input.out, rows, cols, most)?;
        input.originals(text.iter().map(String::as_str))
    };
    if tail > 0 && lines.len() > tail {
        lines.drain(..lines.len() - tail);
    }
    Some(lines)
}

/// Characters are replaced by stand-ins of the width xterm.js gives them:
/// private use ones (one column) and unassigned ideographs (two).
const STAND_INS: [u32; 2] = [0xf0000, 0x32400];
const MOST_STAND_INS: usize = 0x8000;

/// vt100-ctt drops a mark from a character that has this many bytes with those
/// it already carries. xterm.js keeps them all.
const FULL_CELL: usize = 18;

struct Input {
    rows: usize,
    cols: usize,
    out: Vec<u8>,
    known: HashMap<char, char>,
    replaced: [Vec<char>; 2],
    /// The bytes of the last thing, if it was a printed character, and of the
    /// marks on it. 0: it was something else, and no mark can join it.
    cell: usize,
    alternate: bool,
    /// Whether the two may disagree by now about where the saved cursor is, once
    /// one was saved; on the normal and on the alternate screen.
    moved: [Option<bool>; 2],
    /// The alternate screen was entered and the cursor not placed yet: where it
    /// is then, the two disagree.
    lost: bool,
    /// Only some of the rows scroll.
    region: bool,
    /// The first row that scrolls, and the one the cursor was last put in.
    top: usize,
    row: usize,
    /// The cursor's column. `cols`: the line is full, and the next character
    /// goes to the next one unless something moves the cursor before.
    col: usize,
    /// Its saved column, on the normal and on the alternate screen.
    saved_col: [usize; 2],
    other_history: bool,
}

impl Input {
    fn new(rows: u16, cols: u16) -> Self {
        Self {
            rows: usize::from(rows),
            cols: usize::from(cols),
            out: Vec::new(),
            known: HashMap::new(),
            replaced: [Vec::new(), Vec::new()],
            cell: 0,
            alternate: false,
            moved: [None; 2],
            lost: false,
            region: false,
            top: 1,
            row: 0,
            col: 0,
            saved_col: [0; 2],
            other_history: false,
        }
    }

    fn read(&mut self, raw: &[u8]) -> Option<()> {
        // A window cut out of a log may begin inside a character.
        let cut = raw.iter().take(3).take_while(|b| **b & 0xc0 == 0x80);
        let mut rest = &raw[cut.count()..];
        while let Some(&first) = rest.first() {
            let used = match first {
                0x1b => self.escape(rest)?,
                0x07 | 0x0f => self.keep(&rest[..1]),
                _ if self.lost => return None,
                0x0d => {
                    self.col = 0;
                    self.keep(&rest[..1])
                }
                0x08..=0x0c => {
                    self.not_full()?;
                    match first {
                        0x08 => self.col = self.col.saturating_sub(1),
                        0x09 => self.col = (self.col / 8 * 8 + 8).min(self.cols - 1),
                        _ => {}
                    }
                    if (0x0a..=0x0c).contains(&first) {
                        self.scrolled();
                    }
                    self.keep(&rest[..1])
                }
                0x20..=0x7e => {
                    let text = rest.iter().take_while(|b| (0x20..=0x7e).contains(*b));
                    let n = text.count();
                    self.out.extend(&rest[..n]);
                    self.advance(n);
                    self.cell = 1;
                    n
                }
                0x80.. => {
                    let n = rest.iter().take_while(|b| **b >= 0x80).count();
                    let (text, whole) = match std::str::from_utf8(&rest[..n]) {
                        Ok(text) => (text, true),
                        Err(e) => {
                            let good = &rest[..e.valid_up_to()];
                            (std::str::from_utf8(good).ok()?, e.error_len().is_some())
                        }
                    };
                    // Cut off in a character: nothing may follow. Not UTF-8:
                    // the two skip other bytes.
                    if text.len() < n && (whole || n < rest.len()) {
                        return None;
                    }
                    text.chars().try_for_each(|c| self.print(c))?;
                    n
                }
                _ => return None,
            };
            rest = &rest[used..];
        }
        Some(())
    }

    fn keep(&mut self, bytes: &[u8]) -> usize {
        self.out.extend(bytes);
        self.cell = 0;
        bytes.len()
    }

    /// With a full line behind it the two disagree about where a move starts.
    fn not_full(&self) -> Option<()> {
        (self.col < self.cols).then_some(())
    }

    fn advance(&mut self, columns: usize) {
        self.col += columns;
        if self.col > self.cols {
            self.col = (self.col - 1) % self.cols + 1;
            // On the last row.
            self.scrolled();
        }
    }

    /// xterm.js remembers a saved cursor by its line in the scrollback, so that
    /// it is another row once the screen has scrolled.
    fn scrolled(&mut self) {
        if !self.alternate {
            self.moved[0] = self.moved[0].map(|_| true);
        }
    }

    fn save(&mut self) {
        let screen = usize::from(self.alternate);
        self.moved[screen] = Some(self.lost);
        self.saved_col[screen] = self.col;
    }

    fn restore(&mut self) -> Option<()> {
        self.row = 0;
        let screen = usize::from(self.alternate);
        self.col = self.saved_col[screen];
        (self.moved[screen] != Some(true)).then_some(())
    }

    fn print(&mut self, c: char) -> Option<()> {
        // xterm.js drops a byte order mark, wherever it is.
        if c == '\u{feff}' {
            return Some(());
        }
        let width = width(c)?;
        if width == 0 {
            // At the start of a text xterm.js gives a mark a cell of its own.
            if self.cell == 0 || self.cell >= FULL_CELL {
                return None;
            }
            self.out.extend(c.encode_utf8(&mut [0; 4]).as_bytes());
            self.cell += c.len_utf8();
            return Some(());
        }
        // Only half a wide character fits: xterm.js empties that last column.
        if width == 2 && self.col + 1 == self.cols {
            self.keep(b"\x1b[X");
            self.col = self.cols;
        }
        let stand_in = match self.known.get(&c) {
            Some(known) => *known,
            None => {
                let list = &mut self.replaced[width - 1];
                if list.len() == MOST_STAND_INS {
                    return None;
                }
                let new = char::from_u32(STAND_INS[width - 1] + list.len() as u32)?;
                list.push(c);
                self.known.insert(c, new);
                new
            }
        };
        self.out
            .extend(stand_in.encode_utf8(&mut [0; 4]).as_bytes());
        self.advance(width);
        self.cell = stand_in.len_utf8();
        Some(())
    }

    /// The rows with their own characters again, without white space at the end.
    fn originals<'a>(&self, rows: impl Iterator<Item = &'a str>) -> Vec<String> {
        let mut out: Vec<String> = rows
            .map(|row| row.chars().map(|c| self.original(c)).collect::<String>())
            .map(|row| js::trim_end(&row).to_string())
            .collect();
        while out.last().is_some_and(String::is_empty) {
            out.pop();
        }
        out
    }

    fn original(&self, c: char) -> char {
        let find = |(list, first): (&Vec<char>, u32)| {
            let at = u32::from(c).checked_sub(first)?;
            list.get(at as usize).copied()
        };
        let mut lists = self.replaced.iter().zip(STAND_INS);
        lists.find_map(find).unwrap_or(c)
    }

    /// Copy the escape sequence `rest` begins with: how long it is.
    fn escape(&mut self, rest: &[u8]) -> Option<usize> {
        let Some(&kind) = rest.get(1) else {
            return Some(1);
        };
        match kind {
            b'[' => self.csi(rest),
            // Titles, links, queries: text up to BEL (OSC only) or ESC \.
            b']' | b'P' | b'_' | b'^' => {
                let end = rest[2..].iter().position(|b| {
                    *b == 0x1b || (*b == 0x07 && kind == b']') || *b == 0x18 || *b == 0x1a
                });
                let text = &rest[2..end.map_or(rest.len(), |i| i + 2)];
                if !stays_inside(text, kind == b']') {
                    return None;
                }
                // Nothing after it can be seen, or it draws nothing itself.
                self.cell = 0;
                match end.map(|i| i + 2) {
                    None => Some(rest.len()),
                    Some(i) if rest[i] == 0x07 => Some(i + 1),
                    Some(i) if rest[i] == 0x1b => match rest.get(i + 1) {
                        None => Some(rest.len()),
                        Some(b'\\') => Some(i + 2),
                        Some(_) => None,
                    },
                    Some(_) => None,
                }
            }
            b'7' => {
                self.not_full()?;
                self.save();
                Some(self.keep(&rest[..2]))
            }
            b'8' => {
                self.restore()?;
                Some(self.keep(&rest[..2]))
            }
            b'=' | b'>' | b'\\' => Some(self.keep(&rest[..2])),
            // Above the rows that scroll, vt100-ctt scrolls them all the same.
            b'M' if !self.lost && self.col < self.cols && self.row + 1 >= self.top => {
                Some(self.keep(&rest[..2]))
            }
            b'(' if rest.len() == 2 => Some(2),
            b'(' if rest[2] == b'B' => Some(self.keep(&rest[..3])),
            _ => None,
        }
    }

    fn csi(&mut self, rest: &[u8]) -> Option<usize> {
        let body = &rest[2..];
        let given = body
            .iter()
            .take_while(|b| (0x30..=0x3f).contains(*b))
            .count();
        let between = body[given..]
            .iter()
            .take_while(|b| (0x20..=0x2f).contains(*b))
            .count();
        let Some(&last) = body.get(given + between) else {
            return Some(rest.len());
        };
        let used = 2 + given + between + 1;
        let given = std::str::from_utf8(&body[..given]).ok()?;
        let between = &body[given.len()..given.len() + between];
        let prefix = given.chars().next().filter(|c| "<=>?".contains(*c));
        let given = &given[prefix.map_or(0, |_| 1)..];
        let known = match (prefix, between, last) {
            (_, b"$", b'p') | (None, b" ", b'q') => return Some(self.skip(used)),
            (Some('>' | '<' | '='), b"", b'u' | b'c' | b'q' | b'm' | b'n')
            | (Some('?'), b"", b'u' | b'n' | b'c' | b'm') => return Some(self.skip(used)),
            (Some('?'), b"", b'h' | b'l') => {
                let mut modes = given.split(';');
                if !modes.clone().all(|m| PRIVATE_MODES.contains(&m)) {
                    return None;
                }
                if modes.any(|m| m == "1049") {
                    // Each of its screens has a region of its own.
                    if self.region {
                        return None;
                    }
                    let enter = last == b'h';
                    match (enter, self.alternate) {
                        // The cursor is saved on the way in, restored on the way out.
                        (true, false) => {
                            self.not_full()?;
                            self.save();
                        }
                        (true, true) => return None,
                        (false, true) => {
                            self.col = self.saved_col[0];
                            // Only xterm.js still has it when it comes back.
                            self.moved[1] = self.moved[1].map(|_| true);
                        }
                        (false, false) => self.restore()?,
                    }
                    self.alternate = enter;
                    self.lost = enter;
                    self.row = 0;
                }
                true
            }
            (None, b"", b'n' | b'c' | b't') => return Some(self.skip(used)),
            (None, b"", b'm') => true,
            (None, b"", _) => {
                let mut numbers = Vec::new();
                for part in given.split(';') {
                    numbers.push(match part {
                        "" => 0,
                        _ => part.parse::<usize>().ok()?,
                    });
                }
                return self.command(last, &numbers, given, used);
            }
            _ => false,
        };
        known.then(|| self.keep(&rest[..used]))
    }

    fn skip(&mut self, used: usize) -> usize {
        self.cell = 0;
        used
    }

    fn command(&mut self, last: u8, numbers: &[usize], given: &str, used: usize) -> Option<usize> {
        let first = numbers[0];
        let two = numbers.len() == 2;
        let one = numbers.len() == 1;
        // What does not depend on where the cursor is, or places it.
        if self.lost && !matches!((last, first), (b'H' | b'f' | b'r', _) | (b'J', 2 | 3)) {
            return None;
        }
        if !matches!(last, b'H' | b'f' | b'G' | b'K' | b'r' | b'u') {
            self.not_full()?;
        }
        // The edge of a region stops these in xterm.js, from some rows.
        if self.region && matches!(last, b'A' | b'B' | b'E' | b'F') {
            return None;
        }
        if matches!(last, b'A' | b'F' | b'd') {
            self.row = 0;
        }
        let right = self.cols - 1;
        self.col = match last {
            b'C' => (self.col + first.max(1)).min(right),
            b'D' => self.col.saturating_sub(first.max(1)),
            b'G' => first.saturating_sub(1).min(right),
            b'H' | b'f' => numbers.get(1).map_or(0, |n| n.saturating_sub(1).min(right)),
            b'E' | b'F' | b'L' | b'M' | b'r' => 0,
            _ => self.col,
        };
        match last {
            b'A' | b'B' | b'C' | b'D' | b'E' | b'F' | b'G' | b'X' | b'd' | b'T' if one => {}
            // xterm.js goes to the start of the line, if the line may scroll.
            b'L' | b'M' if one && !self.region => {
                self.keep(format!("\x1b[{given}{}\r", char::from(last)).as_bytes());
                return Some(used);
            }
            b'H' if one || two => {
                self.lost = false;
                self.row = first.saturating_sub(1);
            }
            b'f' if one || two => {
                self.lost = false;
                self.row = first.saturating_sub(1);
                self.keep(format!("\x1b[{given}H").as_bytes());
                return Some(used);
            }
            b'K' if one && first <= 2 => {}
            // Not 1: xterm.js can throw on it.
            b'J' if one && matches!(first, 0 | 2 | 3) => {
                if first == 3 {
                    // It forgets the scrollback, and so the line of a saved cursor.
                    self.scrolled();
                    self.other_history = true;
                }
            }
            b'S' if one => self.other_history |= !self.alternate,
            b'r' if one || two => {
                let top = first.max(1);
                let bottom = match numbers.get(1) {
                    Some(&b) if b > 0 && b < self.rows => b,
                    _ => self.rows,
                };
                if top >= bottom {
                    return None;
                }
                self.other_history |= top == 1 && bottom < self.rows && !self.alternate;
                self.region = (top, bottom) != (1, self.rows);
                self.top = top;
                self.row = 0;
                self.lost = false;
                // xterm.js puts the cursor in the corner of the screen.
                self.keep(format!("\x1b[{top};{bottom}r\x1b[H").as_bytes());
                return Some(used);
            }
            b's' if given.is_empty() => {
                self.not_full()?;
                self.save();
                self.keep(b"\x1b7");
                return Some(used);
            }
            b'u' if given.is_empty() => {
                self.restore()?;
                self.keep(b"\x1b8");
                return Some(used);
            }
            _ => return None,
        }
        self.keep(format!("\x1b[{given}{}", char::from(last)).as_bytes());
        Some(used)
    }
}

/// Whether xterm.js reads all of `text` as the text of a control string. U+0080
/// to U+009F end every kind of them; only in an OSC (`title`) are the characters
/// after those more text.
fn stays_inside(text: &[u8], title: bool) -> bool {
    let inside = |c: char| c.is_ascii() || (title && c >= '\u{a0}');
    std::str::from_utf8(text).is_ok_and(|text| text.chars().all(inside))
}

/// How many columns xterm.js (`UnicodeV6.ts`) gives a character beyond ASCII.
/// None for the few that take no room there and one column in vt100-ctt.
fn width(c: char) -> Option<usize> {
    let c = u32::from(c);
    let within = |ranges: &[(u32, u32)]| {
        let after = ranges.partition_point(|(first, _)| *first <= c);
        after > 0 && c <= ranges[after - 1].1
    };
    if c < 0xa0
        || within(&[
            (0x600, 0x603),
            (0x6dd, 0x6de),
            (0x1734, 0x1734),
            (0xfff9, 0xfffb),
        ])
    {
        return None;
    }
    if within(&MARKS) {
        return Some(0);
    }
    Some(if within(&WIDE) && c != 0x303f { 2 } else { 1 })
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

    /// What xterm.js 6 shows of a text on 10 rows of 40 columns; None where the
    /// text is left to it.
    fn shown(text: &str) -> Option<String> {
        rows(text.as_bytes(), 10, 40, 0).map(|rows| rows.join("|"))
    }

    #[test]
    fn an_emoji_is_one_column_wide() {
        for (text, want) in [
            ("a✅b\x1b[6GX", "a✅b  X"),
            ("a日b\x1b[6GX", "a日b X"),
            ("a👩‍💻b\x1b[7GX", "a👩‍💻b  X"),
            ("⚠️ x", "⚠️ x"),
            ("a\u{feff}b\u{a0}", "ab"),
        ] {
            assert_eq!(shown(text).as_deref(), Some(want), "{text:?}");
        }
    }

    #[test]
    fn marks_are_kept_or_left_to_the_javascript() {
        for (letter, mark, kept) in [
            ("e", "\u{301}", 9),
            ("e", "\u{20d7}", 6),
            ("日", "\u{301}", 7),
            ("🏴", "\u{e0067}", 4),
        ] {
            let with = |marks| format!("{letter}{}x", mark.repeat(marks));
            assert_eq!(shown(&with(kept)), Some(with(kept)), "{letter} {mark:?}");
            assert_eq!(shown(&with(kept + 1)), None, "{letter} {mark:?}");
        }
    }

    #[test]
    fn more_rows_than_the_scrollback_keeps_are_left_to_the_javascript() {
        let long = "row\r\n".repeat(SCROLLBACK_ROWS + 100);
        assert_eq!(shown(&long), None);
        // Unless only the last of them are asked for.
        let last = rows(long.as_bytes(), 10, 40, 3).unwrap();
        assert_eq!(last, ["row", "row", "row"]);
    }

    #[test]
    fn sequences_are_respelled_for_vt100() {
        for (text, want) in [
            ("ab\x1b[scd\x1b[uX", "abXd"),
            ("ab\r\ncd\x1b[1;2fX", "aX|cd"),
            // The corner of the screen, not of the region.
            ("ab\r\ncd\x1b[2;5rX", "Xb|cd"),
            // Inserting a line goes to its start.
            ("ab\x1b[LX", "X|ab"),
        ] {
            assert_eq!(shown(text).as_deref(), Some(want), "{text:?}");
        }
    }

    #[test]
    fn what_vt100_does_not_know_is_left_to_the_javascript() {
        for text in [
            "a\x1b[3bc",             // repeat
            "a\x1b[?7lb",            // no wrapping
            "a\x1b[4hb",             // insert mode
            "\x1b(0lqk\x1b(B",       // line drawing
            "a\x1bDb",               // index
            "a\x1bEb",               // next line
            "a\x1b[?47hb",           // the older alternate screens
            "a\x1b[?1049hb",         // entered, and written to from anywhere
            "\x1b7\n\x1b8b",         // a saved cursor, and scrolling since
            "a\x1b[1;5rb\r\nc",      // rows that only xterm.js keeps
            "\x1b[2J\x1b[3J\x1b[Ha", // and rows it forgets
            "a\0b",
            "\u{301}a",
            "a\u{85}b",
        ] {
            assert_eq!(shown(text), None, "{text:?}");
        }
        // Not UTF-8, but for a character cut at either end.
        assert!(rows(b"a\xffb", 10, 40, 0).is_none());
        let cut = &"✅ab✅".as_bytes()[1..7];
        assert_eq!(rows(cut, 10, 40, 0), Some(vec!["ab".to_string()]));
    }

    /// xterm.js keeps the line of a saved cursor and not its row.
    #[test]
    fn a_saved_cursor_is_left_to_the_javascript_once_it_may_be_elsewhere() {
        let bottom = "\x1b[10;38H\x1b7";
        for text in [
            format!("{bottom}xxxxx\x1b8"),   // a few characters that wrap
            format!("{bottom}日本日\x1b[u"), // and wide ones
            // A scrollback that is forgotten.
            format!("{}\x1b7\x1b[3J\x1b8", "\r\n".repeat(12)),
            // The alternate screen: saved on another visit, or nobody knows where.
            "\x1b[?1049h\x1b[H\x1b7\x1b[?1049l\x1b[?1049h\x1b8\x1b[H".to_string(),
            "a\x1b[?1049h\x1b7\x1b[H\x1b8".to_string(),
        ] {
            assert!(rows(text.as_bytes(), 10, 40, 1).is_none(), "{text:?}");
        }
        // A line that is just full does not wrap.
        let full = shown(&format!("{bottom}xxx\x1b8y")).unwrap();
        assert_eq!(full.trim_start_matches('|').trim_start(), "yxx");
        let visit = "\x1b[?1049h\x1b[2;3H\x1b7\x1b[Hab\x1b8c";
        assert_eq!(shown(visit).as_deref(), Some("ab|  c"));
    }

    #[test]
    fn a_control_string_ends_where_xterm_js_ends_it() {
        for text in [
            "\x1b]0;a\u{9c}b\x07c",
            "\x1b]0;a\u{85}b\x1b\\c",
            "\x1b]0;a\u{9b}2Jb",
            "\x1bP$q\u{90}b\x1b\\c",
            "\x1bP1é2\x1b\\c",
            "\x1b_Gaéb\x1b\\c",
            "\x1b^a日b",
            "\x1b]0;a\x18b",
        ] {
            assert_eq!(shown(text), None, "{text:?}");
        }
        assert!(rows(b"\x1b]0;a\x9cb\x07c", 10, 40, 0).is_none());
        for text in [
            "\x1b]0;✳ é日\u{a0}\x07c",
            "\x1b]0;a\nb\x7f\x1b\\c",
            "\x1bP$qm\x07\x1b\\c",
            "c\x1b]0;never ended ✳",
            "c\x1b_Ga=q\x1b",
        ] {
            assert_eq!(shown(text).as_deref(), Some("c"), "{text:?}");
        }
    }

    #[test]
    fn a_full_screen_is_enough_without_the_rows_above_it() {
        let inserted: String = (0..30)
            .map(|i| format!("\x1b[1;8r\x1b[8;1H\r\nrow {i}\x1b[r\x1b[10;1H? footer"))
            .collect();
        assert_eq!(shown(&inserted), None);
        let screen = rows(inserted.as_bytes(), 10, 40, 5).unwrap();
        assert_eq!(screen, ["row 27", "row 28", "row 29", "", "? footer"]);
    }
}
