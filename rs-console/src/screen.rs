//! The terminal, and the rectangles and glyphs that show it.

use std::{cell::RefCell, rc::Rc, time::Duration, time::Instant};

use ghostty_vt::{
    render::{
        CellIteration, CellIterator, Colors, CursorVisualStyle, Dirty, Overscan, RowIterator,
    },
    screen::CellWide,
    style::{Palette, PaletteIndex, RgbColor, Style, StyleColor, Underline},
    terminal::{ClipboardWritePolicy, Mode, ScrollViewport},
    Event, RenderState, Terminal, TerminalOptions,
};

use crate::font::{Fonts, Plane, Quad, BOLD, ITALIC, WIDE};
use crate::gpu::{Inst, COLOR, MASK, SOLID};

type Result<T> = std::result::Result<T, ghostty_vt::Error>;

/// A program that starts a synchronized update and never ends it must not
/// freeze the pane. Ghostty uses the same limit.
const HOLD_LIMIT: Duration = Duration::from_secs(1);

const fn rgb(v: u32) -> RgbColor {
    RgbColor {
        r: (v >> 16) as u8,
        g: (v >> 8) as u8,
        b: v as u8,
    }
}

/// The web console's dark theme: its own background and text, xterm.js's 16 colours.
const BACKGROUND: RgbColor = rgb(0x0d1117);
const FOREGROUND: RgbColor = rgb(0xc9d1d9);
const ANSI: [u32; 16] = [
    0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753,
    0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
];

#[derive(Default)]
struct Row {
    back: Vec<Inst>,
    front: Vec<Inst>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CursorCell {
    x: u16,
    row: usize,
    style: CursorVisualStyle,
}

/// Turns terminal cells into cached rows of instances, redoing only changed rows.
pub struct Painter {
    pub fonts: Fonts,
    state: RenderState,
    row_iter: RowIterator,
    cell_iter: CellIterator,
    rows: Vec<Row>,
    cursor: Option<CursorCell>,
    /// Cursor position in cells, for placing the IME window.
    pub cursor_at: (u16, u16),
    pub focused: bool,
    /// False in the dark half of a cursor blink.
    pub cursor_on: bool,
    pub cursor_blinks: bool,
    pub background: RgbColor,
    pub foreground: RgbColor,
    stale: bool,
    held_since: Option<Instant>,
}

pub struct Screen {
    pub term: Terminal,
    pub painter: Rc<RefCell<Painter>>,
    /// Extra pixels the grid is shifted down while scrolling between rows.
    pub shift: f32,
}

impl Screen {
    pub fn new(cols: u16, rows: u16, fonts: Fonts) -> Result<Self> {
        let mut term = Terminal::new(TerminalOptions {
            cols,
            rows,
            ..Default::default()
        })?;
        let mut palette: Palette = term.default_color_palette()?;
        for (slot, color) in palette.0.iter_mut().zip(ANSI) {
            *slot = rgb(color);
        }
        term.set_default_color_palette(Some(palette))?
            .set_default_bg_color(Some(BACKGROUND))?
            .set_default_fg_color(Some(FOREGROUND))?;
        // An agent's output must not be able to replace the user's clipboard.
        term.set_clipboard_write_policy(ClipboardWritePolicy::Deny);

        let mut state = RenderState::new()?;
        // Rows just outside the view, for scrolling by less than a row.
        state.set_overscan(Overscan { above: 1, below: 1 })?;
        let painter = Rc::new(RefCell::new(Painter {
            fonts,
            state,
            row_iter: RowIterator::new()?,
            cell_iter: CellIterator::new()?,
            rows: Vec::new(),
            cursor: None,
            cursor_at: (0, 0),
            focused: true,
            cursor_on: true,
            cursor_blinks: false,
            background: BACKGROUND,
            foreground: FOREGROUND,
            stale: true,
            held_since: None,
        }));
        // When a synchronized update begins, the terminal holds a complete
        // frame. Paint it now: the rest of this write may be half of the next.
        term.set_render_hold(Some(Box::new({
            let painter = painter.clone();
            move |term, begin| {
                let mut painter = painter.borrow_mut();
                if begin {
                    let _ = painter.paint(term);
                }
                painter.held_since = begin.then(Instant::now);
            }
        })));
        Ok(Self {
            term,
            painter,
            shift: 0.0,
        })
    }

    /// Feeds agent output and returns the new window title, if it changed.
    ///
    /// Replies to queries are dropped: the agent's own terminal has already
    /// answered, and a second answer would reach the agent as typing.
    pub fn write(&mut self, data: &[u8]) -> Option<String> {
        self.term.vt_write(data);
        self.term
            .events()
            .filter_map(|e| match e {
                Event::TitleChanged(title) => Some(title),
                _ => None,
            })
            .next_back()
    }

    /// When to give up on a synchronized update that never ends.
    pub fn hold_deadline(&self) -> Option<Instant> {
        self.painter.borrow().held_since.map(|t| t + HOLD_LIMIT)
    }

    /// Scrolls by pixels; positive shows older output. Returns whether it moved.
    pub fn scroll_px(&mut self, dy: f32, cell_h: f32) -> Result<bool> {
        let before = (self.term.scrollbar()?.offset, self.shift);
        let total = self.shift + dy;
        let rows = (total / cell_h).floor();
        self.shift = total - rows * cell_h;
        if rows != 0.0 {
            self.term
                .scroll_viewport(ScrollViewport::Delta(-rows as isize));
        }
        let offset = self.term.scrollbar()?.offset;
        // The viewport stops at either end; so must the part-row shift.
        let moved = before.0 as f32 - offset as f32;
        if offset == 0 || moved != rows {
            self.shift = 0.0;
        }
        Ok(before != (offset, self.shift))
    }

    pub fn scroll_to_bottom(&mut self) {
        self.shift = 0.0;
        self.term.scroll_viewport(ScrollViewport::Bottom);
    }

    /// Brings the painted rows up to date, unless a synchronized update is open.
    pub fn paint(&mut self) -> Result<()> {
        if self.hold_deadline().is_some_and(|t| Instant::now() >= t) {
            self.term.set_mode(Mode::SYNC_OUTPUT, false)?;
            self.painter.borrow_mut().held_since = None;
        }
        let mut painter = self.painter.borrow_mut();
        if painter.held_since.is_some() && !painter.stale {
            return Ok(());
        }
        painter.paint(&self.term)
    }
}

impl Painter {
    /// Makes the next paint rebuild every row, such as after a font change.
    pub fn invalidate(&mut self) {
        self.stale = true;
    }

    fn paint(&mut self, term: &Terminal) -> Result<()> {
        self.paint_once(term)?;
        // The atlas filled up part way, so rows painted earlier point at glyphs
        // that are gone. A screenful always fits, so one more pass is enough.
        if std::mem::take(&mut self.fonts.evicted) {
            self.stale = true;
            self.paint_once(term)?;
            self.fonts.evicted = false;
        }
        Ok(())
    }

    fn paint_once(&mut self, term: &Terminal) -> Result<()> {
        let snapshot = self.state.update(term)?;
        let dirty = snapshot.dirty()?;
        let cell_h = self.fonts.cell_h as i32;
        let count = snapshot.rows()? as usize + 2;
        let full = self.stale || dirty == Dirty::Full || self.rows.len() != count;
        self.rows.resize_with(count, Row::default);

        let cur = snapshot.cursor()?;
        self.cursor_blinks = cur.visible && cur.blinking;
        let cursor = cur.viewport.filter(|_| cur.visible).map(|at| {
            let x = at.x - u16::from(at.at_wide_tail && at.x > 0);
            self.cursor_at = (x, at.y);
            let style = if self.focused {
                cur.visual_style
            } else {
                CursorVisualStyle::BlockHollow
            };
            CursorCell {
                x,
                row: at.y as usize + 1,
                style,
            }
        });
        let cursor = cursor.filter(|_| self.cursor_on || !self.focused);
        let moved = cursor != self.cursor;
        let touched = [self.cursor, cursor].map(|c| c.filter(|_| moved).map(|c| c.row));
        self.cursor = cursor;
        if !full && dirty == Dirty::Clean && !moved {
            return Ok(());
        }

        let colors = snapshot.colors()?;
        (self.background, self.foreground) = (colors.background, colors.foreground);
        let mut seen = vec![false; if full { count } else { 0 }];
        let mut rows = self.row_iter.update(&snapshot)?;
        while let Some(row) = rows.next() {
            let y = row.viewport_y()?;
            // Slot 0 is the row above the view, whether or not there is one.
            let Some(slot) = usize::try_from(y + 1).ok().filter(|&s| s < count) else {
                continue;
            };
            if !full && !row.dirty()? && !touched.contains(&Some(slot)) {
                continue;
            }
            if let Some(seen) = seen.get_mut(slot) {
                *seen = true;
            }
            let mut cells = self.cell_iter.update(row)?;
            let mut out = RowBuilder {
                row: &mut self.rows[slot],
                fonts: &mut self.fonts,
                colors: &colors,
                y: (y * cell_h) as f32,
            };
            out.row.back.clear();
            out.row.front.clear();
            let mut x = 0u16;
            while let Some(cell) = cells.next() {
                let here = cursor
                    .filter(|c| c.row == slot && c.x == x)
                    .map(|c| c.style);
                out.cell(x, cell, here)?;
                x += 1;
            }
        }
        for (row, seen) in self.rows.iter_mut().zip(seen) {
            if !seen {
                row.back.clear();
                row.front.clear();
            }
        }
        snapshot.clean()?;
        self.stale = false;
        Ok(())
    }

    /// All rows, backgrounds first so no glyph is cut off by the next row.
    pub fn collect(&self, out: &mut Vec<Inst>) {
        out.clear();
        for row in &self.rows {
            out.extend_from_slice(&row.back);
        }
        for row in &self.rows {
            out.extend_from_slice(&row.front);
        }
    }
}

struct RowBuilder<'a> {
    row: &'a mut Row,
    fonts: &'a mut Fonts,
    colors: &'a Colors,
    y: f32,
}

impl RowBuilder<'_> {
    fn cell(
        &mut self,
        x: u16,
        cell: &CellIteration<'_>,
        cursor: Option<CursorVisualStyle>,
    ) -> Result<()> {
        let raw = cell.raw_cell()?;
        let wide = raw.wide()?;
        if wide == CellWide::SpacerTail {
            return Ok(()); // covered by the wide cell before it
        }
        let has_text = wide != CellWide::SpacerHead && raw.has_text()?;
        let (cw, ch) = (self.fonts.cell_w as f32, self.fonts.cell_h as f32);
        let px = x as f32 * cw;
        let w = if wide == CellWide::Wide { cw * 2.0 } else { cw };

        let style = if cell.has_styling()? {
            Some(cell.style()?)
        } else {
            None
        };
        let mut fg = cell.fg_color()?.unwrap_or(self.colors.foreground);
        let mut bg = cell.bg_color()?;
        let (mut alpha, mut bits, mut hidden) = (255, 0, false);
        if let Some(style) = &style {
            if style.bold {
                bits |= BOLD;
                // The web console shows bold in the bright colour, as xterm does.
                if let StyleColor::Palette(PaletteIndex(i @ 0..=7)) = style.fg_color {
                    fg = self.colors.palette[i as usize + 8];
                }
            }
            if style.italic {
                bits |= ITALIC;
            }
            if style.inverse {
                let back = bg.unwrap_or(self.colors.background);
                bg = Some(fg);
                fg = back;
            }
            if style.faint {
                alpha = 128;
            }
            hidden = style.invisible;
        }
        let caret = self.colors.cursor.unwrap_or(self.colors.foreground);
        if cursor == Some(CursorVisualStyle::Block) {
            bg = Some(caret);
            fg = self.colors.background;
            alpha = 255;
        }
        if let Some(bg) = bg {
            self.fill_back(px, w, ch, [bg.r, bg.g, bg.b, 255]);
        }
        let color = [fg.r, fg.g, fg.b, alpha];
        if has_text && !hidden {
            if wide == CellWide::Wide {
                bits |= WIDE;
            }
            let mut text = std::mem::take(&mut self.fonts.scratch);
            text.clear();
            cell.graphemes_utf8(&mut text)?;
            if text != " " {
                for q in self.fonts.glyphs(&text, bits) {
                    self.row.front.push(glyph(q, px, self.y, color));
                }
            }
            self.fonts.scratch = text;
        }
        if let Some(style) = style.filter(|_| !hidden) {
            self.decorate(&style, px, w, color);
        }
        let solid = [caret.r, caret.g, caret.b, 255];
        let t = (ch / 14.0).round().max(1.0);
        let y = self.y;
        let front = &mut self.row.front;
        match cursor {
            Some(CursorVisualStyle::Bar) => front.push(rect(px, y, t, ch, solid)),
            Some(CursorVisualStyle::Underline) => front.push(rect(px, y + ch - t, w, t, solid)),
            Some(CursorVisualStyle::BlockHollow) => front.extend([
                rect(px, y, w, t, solid),
                rect(px, y + ch - t, w, t, solid),
                rect(px, y + t, t, ch - 2.0 * t, solid),
                rect(px + w - t, y + t, t, ch - 2.0 * t, solid),
            ]),
            _ => {}
        }
        Ok(())
    }

    fn fill_back(&mut self, x: f32, w: f32, h: f32, color: [u8; 4]) {
        if let Some(last) = self.row.back.last_mut() {
            if last.color == color && last.pos[0] + last.size[0] == x {
                last.size[0] += w;
                return;
            }
        }
        self.row.back.push(rect(x, self.y, w, h, color));
    }

    fn decorate(&mut self, style: &Style, x: f32, w: f32, color: [u8; 4]) {
        let ch = self.fonts.cell_h as f32;
        let t = (ch / 18.0).round().max(1.0);
        let y = self.y;
        let front = &mut self.row.front;
        if style.strikethrough {
            front.push(rect(x, y + (ch / 2.0).round(), w, t, color));
        }
        if style.overline {
            front.push(rect(x, y, w, t, color));
        }
        let line = match style.underline_color {
            StyleColor::None => color,
            StyleColor::Palette(PaletteIndex(i)) => {
                let c = self.colors.palette[i as usize];
                [c.r, c.g, c.b, color[3]]
            }
            StyleColor::Rgb(c) => [c.r, c.g, c.b, color[3]],
        };
        let base = y + ch - 2.0 * t;
        match style.underline {
            Underline::None => {}
            Underline::Double => {
                front.push(rect(x, base - t, w, t, line));
                front.push(rect(x, base + t, w, t, line));
            }
            // Drawn in steps of the line thickness, in phase across cells.
            Underline::Curly | Underline::Dotted | Underline::Dashed => {
                let steps = (w / t) as u32;
                let start = (x / t) as u32;
                for i in 0..steps {
                    let phase = (start + i) % 4;
                    let (on, dy) = match style.underline {
                        Underline::Curly => (true, [0.0, 1.0, 0.0, -1.0][phase as usize] * t),
                        Underline::Dotted => (phase.is_multiple_of(2), 0.0),
                        _ => (phase != 3, 0.0),
                    };
                    if on {
                        front.push(rect(x + i as f32 * t, base + dy, t, t, line));
                    }
                }
            }
            _ => front.push(rect(x, base, w, t, line)),
        }
    }
}

pub fn rect(x: f32, y: f32, w: f32, h: f32, color: [u8; 4]) -> Inst {
    Inst {
        pos: [x, y],
        size: [w, h],
        uv: [0.0; 2],
        color,
        kind: SOLID,
    }
}

pub fn glyph(q: &Quad, x: f32, y: f32, color: [u8; 4]) -> Inst {
    Inst {
        pos: [x + q.x as f32, y + q.y as f32],
        size: [q.w as f32, q.h as f32],
        uv: [q.u as f32, q.v as f32],
        color,
        kind: if q.plane == Plane::Mask { MASK } else { COLOR },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(cols: u16, rows: u16) -> Screen {
        Screen::new(cols, rows, Fonts::new(16.0, None)).unwrap()
    }

    fn painted(s: &mut Screen) -> Vec<u8> {
        s.paint().unwrap();
        let mut out = Vec::new();
        s.painter.borrow().collect(&mut out);
        bytemuck::cast_slice(&out).to_vec()
    }

    #[test]
    fn an_unfinished_synchronized_update_is_not_shown() {
        let mut s = screen(20, 3);
        s.write(b"\x1b[?25lold");
        let old = painted(&mut s);
        // One write that completes a frame and begins the next.
        s.write(b"\x1b[?2026h\x1b[2J");
        assert_eq!(painted(&mut s), old);
        s.write(b"\x1b[Hnew\x1b[?2026l\x1b[?2026h\x1b[2J");
        let new = painted(&mut s);
        assert!(new != old && !new.is_empty());
        s.write(b"\x1b[?2026l");
        assert!(painted(&mut s).is_empty());
    }

    #[test]
    fn incremental_painting_matches_painting_from_scratch() {
        let mut s = screen(30, 6);
        let steps: [&str; 9] = [
            "one\r\ntwo 日本\r\nthree",
            "\x1b[1;1H\x1b[31mX",
            "\x1b[3;2H",
            "\r\n\r\n\r\n\r\nscrolled",
            "\x1b[2;4r\x1b[4;1H\n\x1b[r",
            "\x1b[?25l",
            "\x1b[?25h\x1b[5 q",
            "\x1b[?1049h\x1b[Halt",
            "\x1b[?1049l",
        ];
        for step in steps {
            s.write(step.as_bytes());
            let quick = painted(&mut s);
            s.painter.borrow_mut().invalidate();
            assert_eq!(quick, painted(&mut s), "after {step:?}");
        }
    }

    #[test]
    fn scrolling_stops_at_both_ends() {
        let mut s = screen(10, 3);
        for i in 0..10 {
            s.write(format!("{i}\r\n").as_bytes());
        }
        assert!(!s.scroll_px(-5.0, 20.0).unwrap(), "already at the bottom");
        assert!(s.scroll_px(5.0, 20.0).unwrap());
        assert_eq!(s.shift, 5.0);
        assert!(s.scroll_px(30.0, 20.0).unwrap());
        assert_eq!(s.shift, 15.0);
        s.scroll_px(10_000.0, 20.0).unwrap();
        assert_eq!((s.shift, s.term.scrollbar().unwrap().offset), (0.0, 0));
        assert!(!s.scroll_px(5.0, 20.0).unwrap(), "already at the top");
        s.scroll_px(-10_000.0, 20.0).unwrap();
        assert!(s.shift == 0.0 && s.term.is_viewport_active().unwrap());
    }

    #[test]
    fn a_full_atlas_starts_over_and_redraws() {
        let mut s = screen(40, 4);
        s.write(b"\x1b[?25l\x1b[Hstill here");
        painted(&mut s);
        s.painter.borrow_mut().fonts.set_size(150.0);
        s.painter.borrow_mut().invalidate();
        let mut c = 0x4e00;
        for _ in 0..12 {
            s.write(b"\x1b[2;1H");
            for _ in 0..60 {
                s.write(char::from_u32(c).unwrap().to_string().as_bytes());
                c += 1;
            }
            let quick = painted(&mut s);
            s.painter.borrow_mut().invalidate();
            // Same glyphs at the same places, wherever the atlas put them.
            assert_eq!(quick.len(), painted(&mut s).len());
        }
    }

    #[test]
    fn queries_are_not_answered_and_titles_are_reported() {
        let mut s = screen(10, 2);
        assert_eq!(s.write(b"\x1b[c\x1b[6n"), None);
        assert_eq!(s.write(b"\x1b]2;a\x07\x1b]2;b\x07").as_deref(), Some("b"));
    }
}
