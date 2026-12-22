//! Inline scrollback + persistent bordered bottom input box TUI for NDJSON sessions.
//!
//! Uses `crossterm` without entering the alternate screen so native terminal
//! scrollback, hyperlinks, and mouse copy/paste keep working naturally (like
//! Claude Code and Codex CLI).
//!
//! Layout anchored at the bottom at all times (even while streaming tokens):
//! ```text
//! <scrollback + live streaming partial line>
//! ────────────────────────────────────────────────────────────────────
//! ❯ <human input composer with cursor>
//! ● idle · claude · claude-opus · $0.0123 · esc interrupt · ctrl+r raw
//! ```

use super::transcript::render_event_ansi;
use super::types::{AyEvent, PendingRequest, StreamProtocol};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::io::{self, Write};
use std::time::Instant;

/// Actions emitted by keyboard input in [`InlineTui`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuiAction {
    None,
    SendMessage(String),
    Answer { req_id: String, choice: String },
    Interrupt,
    Exit,
}

/// Interactive inline TUI state with persistent 3-line bordered input box.
pub struct InlineTui {
    cli: String,
    protocol: StreamProtocol,
    interactive_stdin: bool,
    state: String,
    model: Option<String>,
    cost_usd: Option<f64>,
    turn: u64,
    pending_req: Option<PendingRequest>,
    input: String,
    /// Byte index into `self.input` (always on a UTF-8 char boundary).
    cursor: usize,
    /// Whether the 3-line input box (plus any `partial_rows`) is currently drawn.
    bar_drawn: bool,
    /// Unfinished streaming line since the last `\n`, rendered right above the input box.
    partial_line: String,
    /// Number of visual terminal rows `partial_line` occupied when last drawn.
    partial_rows: usize,
    /// Toggle with Ctrl+R to also show dimmed raw NDJSON lines.
    show_raw: bool,
    /// Last Ctrl+C timestamp for double-tap exit.
    last_ctrl_c: Option<Instant>,
}

impl InlineTui {
    pub fn new(cli: impl Into<String>, protocol: StreamProtocol, interactive_stdin: bool) -> Self {
        Self {
            cli: cli.into(),
            protocol,
            interactive_stdin,
            state: "active".into(),
            model: None,
            cost_usd: None,
            turn: 0,
            pending_req: None,
            input: String::new(),
            cursor: 0,
            bar_drawn: false,
            partial_line: String::new(),
            partial_rows: 0,
            show_raw: false,
            last_ctrl_c: None,
        }
    }

    pub fn set_protocol(&mut self, protocol: StreamProtocol) {
        self.protocol = protocol;
    }

    /// Clear the active bottom region (any drawn `partial_line` rows + 3-line input box).
    /// On entry, cursor sits on the middle line of the 3-line box (the `❯ ` composer line).
    pub fn clear_bar<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if !self.bar_drawn {
            return Ok(());
        }
        // Cursor is on row `partial_rows + 1` (composer line, below top border).
        // Moving up `1 + partial_rows` puts cursor at column 0 of the top of the region.
        let up = 1 + self.partial_rows;
        write!(out, "\r\x1b[{up}A\x1b[J")?;
        out.flush()?;
        self.bar_drawn = false;
        self.partial_rows = 0;
        Ok(())
    }

    /// Flush any unfinished `partial_line` permanently into terminal scrollback.
    fn commit_partial_line<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if self.partial_line.is_empty() {
            return Ok(());
        }
        let line = std::mem::take(&mut self.partial_line);
        write!(out, "{line}\r\n")?;
        Ok(())
    }

    /// Draw any active `partial_line` followed by the persistent 3-line bordered input box.
    pub fn draw_bar<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if self.bar_drawn {
            self.clear_bar(out)?;
        }
        let cols = crossterm::terminal::size()
            .map(|(c, _)| c as usize)
            .unwrap_or(80)
            .max(20);

        // 0. If we have an unfinished streaming line, render it right above the box.
        if !self.partial_line.is_empty() {
            let char_count = self.partial_line.chars().count();
            self.partial_rows = char_count.max(1).div_ceil(cols);
            write!(out, "{}\x1b[K\r\n", self.partial_line)?;
        } else {
            self.partial_rows = 0;
        }

        // 1. Top border rule
        let rule = "─".repeat(cols.min(200));
        write!(out, "\x1b[?7l\x1b[2m{rule}\x1b[0m\x1b[K\x1b[?7h\r\n")?;

        // 2. Composer line
        let (prompt_prefix, prefix_width, placeholder) = if let Some(ref req) = self.pending_req {
            if req.kind == "permission" {
                (
                    "\x1b[1;33mallow? [y/n] › \x1b[0m",
                    15,
                    "y to allow, n to deny",
                )
            } else {
                (
                    "\x1b[1;35manswer › \x1b[0m",
                    9,
                    "type answer and press Enter…",
                )
            }
        } else if self.interactive_stdin {
            (
                "\x1b[1;36m❯ \x1b[0m",
                2,
                if self.state == "active" {
                    "type follow-up message (Enter to send)…"
                } else {
                    "type a message and press Enter…"
                },
            )
        } else {
            ("\x1b[2m› \x1b[0m", 2, "output-only stream (ctrl+c to exit)")
        };

        let avail = cols.saturating_sub(prefix_width + 1).max(8);
        let (visible, cursor_offset) = if self.input.is_empty() {
            (format!("\x1b[2m{placeholder}\x1b[0m"), 0)
        } else {
            visible_window(&self.input, self.cursor, avail)
        };
        write!(out, "\x1b[?7l{prompt_prefix}{visible}\x1b[K\x1b[?7h\r\n")?;

        // 3. Status + shortcuts footer line (no trailing newline!)
        let (dot_color, label) = match self.state.as_str() {
            "idle" => ("\x1b[32m", "idle"),
            "needs_input" => ("\x1b[33m", "needs input"),
            "stuck" => ("\x1b[31m", "stuck"),
            _ => ("\x1b[36m", "streaming"),
        };

        let mut status = format!(
            "{dot_color}●\x1b[0m \x1b[1m{label}\x1b[0m \x1b[2m· {} ({})",
            self.cli,
            self.protocol.as_str()
        );
        if let Some(ref m) = self.model {
            status.push_str(&format!(" · {m}"));
        }
        if let Some(c) = self.cost_usd {
            status.push_str(&format!(" · ${c:.4}"));
        }
        if self.turn > 0 {
            status.push_str(&format!(" · t{}", self.turn));
        }
        if self.show_raw {
            status.push_str(" · RAW");
        }
        let hint = if let Some(ref req) = self.pending_req {
            if req.kind == "permission" {
                " · [y] allow  [n] deny"
            } else if !req.options.is_empty() {
                " · [1..9] pick or type answer"
            } else {
                " · enter to answer"
            }
        } else if self.interactive_stdin {
            " · enter send · esc interrupt · ctrl+r raw · ctrl+c×2 quit"
        } else {
            " · output-only · ctrl+r raw · ctrl+c quit"
        };
        status.push_str(hint);
        status.push_str("\x1b[0m");
        write!(out, "\x1b[?7l{status}\x1b[K\x1b[?7h")?;

        // Park the real terminal cursor back on the composer line (1 line up) at `target_col`.
        let target_col = prefix_width + cursor_offset;
        write!(out, "\x1b[1A\r\x1b[{target_col}C")?;
        out.flush()?;
        self.bar_drawn = true;
        Ok(())
    }

    /// Print a raw NDJSON line when `show_raw` (Ctrl+R) is enabled.
    pub fn print_raw_line<W: Write>(&mut self, out: &mut W, raw_line: &str) -> io::Result<()> {
        if !self.show_raw {
            return Ok(());
        }
        self.clear_bar(out)?;
        self.commit_partial_line(out)?;
        write!(out, "\x1b[2mjson: {}\x1b[0m\r\n", raw_line.trim())?;
        self.draw_bar(out)
    }

    /// Print a normalized `AyEvent` into terminal scrollback and refresh the bottom input box.
    pub fn print_event<W: Write>(&mut self, out: &mut W, event: &AyEvent) -> io::Result<()> {
        match event {
            AyEvent::Session { model, .. } => {
                if model.is_some() {
                    self.model = model.clone();
                }
            }
            AyEvent::TurnStart { turn, .. } => {
                self.turn = *turn;
                self.state = "active".into();
                self.pending_req = None;
            }
            AyEvent::Text { .. } | AyEvent::ToolCall { .. } | AyEvent::ToolResult { .. } => {
                self.state = "active".into();
                self.pending_req = None;
            }
            AyEvent::NeedsPermission {
                req_id,
                tool,
                input,
                options,
            } => {
                self.state = "needs_input".into();
                self.pending_req = Some(PendingRequest {
                    kind: "permission".into(),
                    req_id: req_id.clone(),
                    prompt: tool.clone(),
                    tool: Some(tool.clone()),
                    input: Some(input.clone()),
                    options: options.clone(),
                });
            }
            AyEvent::NeedsInput {
                req_id,
                question,
                options,
            } => {
                self.state = "needs_input".into();
                self.pending_req = Some(PendingRequest {
                    kind: "input".into(),
                    req_id: req_id.clone(),
                    prompt: question.clone(),
                    tool: None,
                    input: None,
                    options: options.clone().unwrap_or_default(),
                });
            }
            AyEvent::TurnEnd { cost_usd, .. } => {
                self.state = "idle".into();
                self.pending_req = None;
                if cost_usd.is_some() {
                    self.cost_usd = *cost_usd;
                }
            }
            AyEvent::Error { .. } => {
                self.state = "stuck".into();
            }
            AyEvent::User { .. } => {}
        }

        self.clear_bar(out)?;

        // Streaming partial text delta: commit any completed `\n` lines to scrollback,
        // keep only the unfinished tail in `partial_line`, and redraw the input box live!
        if let AyEvent::Text {
            text,
            partial: Some(true),
        } = event
        {
            self.partial_line.push_str(text);
            while let Some(nl) = self.partial_line.find('\n') {
                let complete = self.partial_line[..nl].trim_end_matches('\r').to_string();
                self.partial_line.drain(..=nl);
                write!(out, "{complete}\r\n")?;
            }
            return self.draw_bar(out);
        }

        // Any non-partial event flushes any pending partial line cleanly first.
        self.commit_partial_line(out)?;
        let rendered = render_event_ansi(event);
        let crlf = rendered.replace('\n', "\r\n");
        write!(out, "{crlf}")?;
        self.draw_bar(out)
    }

    /// Print an informational stderr/status line cleanly above the input box.
    pub fn print_notice<W: Write>(&mut self, out: &mut W, text: &str) -> io::Result<()> {
        self.clear_bar(out)?;
        self.commit_partial_line(out)?;
        let crlf = text.replace('\n', "\r\n");
        write!(out, "\x1b[2m{crlf}\x1b[0m")?;
        if !crlf.ends_with("\r\n") {
            write!(out, "\r\n")?;
        }
        self.draw_bar(out)
    }

    /// Flush any unfinished streaming line and clear the bottom input box on exit.
    pub fn finish<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        self.clear_bar(out)?;
        self.commit_partial_line(out)?;
        out.flush()
    }

    /// Process a single terminal key event and redraw the bottom input box as needed.
    pub fn handle_key<W: Write>(&mut self, out: &mut W, key: KeyEvent) -> io::Result<TuiAction> {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);

        match key.code {
            KeyCode::Char('c') if ctrl => {
                if !self.input.is_empty() {
                    self.input.clear();
                    self.cursor = 0;
                    self.draw_bar(out)?;
                    return Ok(TuiAction::None);
                }
                let now = Instant::now();
                let double_tap = self
                    .last_ctrl_c
                    .is_some_and(|t| now.duration_since(t).as_millis() < 1500);
                self.last_ctrl_c = Some(now);
                if double_tap || !self.interactive_stdin || self.state != "active" {
                    self.finish(out)?;
                    return Ok(TuiAction::Exit);
                }
                self.print_notice(out, "Interrupting… (press Ctrl+C again to exit)")?;
                return Ok(TuiAction::Interrupt);
            }
            KeyCode::Char('d') if ctrl => {
                if self.input.is_empty() {
                    self.finish(out)?;
                    return Ok(TuiAction::Exit);
                }
                if self.cursor < self.input.len() {
                    let next = next_char_boundary(&self.input, self.cursor);
                    self.input.drain(self.cursor..next);
                    self.draw_bar(out)?;
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Char('r') if ctrl => {
                self.show_raw = !self.show_raw;
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Char('a') if ctrl => {
                self.cursor = 0;
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Char('e') if ctrl => {
                self.cursor = self.input.len();
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Char('u') if ctrl => {
                self.input.drain(..self.cursor);
                self.cursor = 0;
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Char('w') if ctrl => {
                let new_cur = prev_word_boundary(&self.input, self.cursor);
                self.input.drain(new_cur..self.cursor);
                self.cursor = new_cur;
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Esc => {
                if !self.input.is_empty() {
                    self.input.clear();
                    self.cursor = 0;
                    self.draw_bar(out)?;
                    return Ok(TuiAction::None);
                }
                if self.state == "active" {
                    return Ok(TuiAction::Interrupt);
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Enter => {
                let text = self.input.trim().to_string();
                self.input.clear();
                self.cursor = 0;
                if text.is_empty() {
                    self.draw_bar(out)?;
                    return Ok(TuiAction::None);
                }
                if let Some(req) = self.pending_req.take() {
                    let choice = if req.kind == "permission" {
                        if text.eq_ignore_ascii_case("y")
                            || text.eq_ignore_ascii_case("yes")
                            || text.eq_ignore_ascii_case("allow")
                        {
                            "allow".into()
                        } else {
                            text
                        }
                    } else if let Ok(idx) = text.parse::<usize>() {
                        if idx >= 1 && idx <= req.options.len() {
                            req.options[idx - 1].clone()
                        } else {
                            text
                        }
                    } else {
                        text
                    };
                    self.state = "active".into();
                    self.draw_bar(out)?;
                    return Ok(TuiAction::Answer {
                        req_id: req.req_id,
                        choice,
                    });
                }
                self.draw_bar(out)?;
                return Ok(TuiAction::SendMessage(text));
            }
            KeyCode::Backspace => {
                if self.cursor > 0 {
                    let prev = prev_char_boundary(&self.input, self.cursor);
                    self.input.drain(prev..self.cursor);
                    self.cursor = prev;
                    self.draw_bar(out)?;
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Delete => {
                if self.cursor < self.input.len() {
                    let next = next_char_boundary(&self.input, self.cursor);
                    self.input.drain(self.cursor..next);
                    self.draw_bar(out)?;
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Left => {
                if self.cursor > 0 {
                    self.cursor = prev_char_boundary(&self.input, self.cursor);
                    self.draw_bar(out)?;
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Right => {
                if self.cursor < self.input.len() {
                    self.cursor = next_char_boundary(&self.input, self.cursor);
                    self.draw_bar(out)?;
                }
                return Ok(TuiAction::None);
            }
            KeyCode::Home => {
                self.cursor = 0;
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::End => {
                self.cursor = self.input.len();
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            KeyCode::Char(c) if !ctrl => {
                if self.input.is_empty() {
                    if let Some(ref req) = self.pending_req {
                        if req.kind == "permission" && matches!(c, 'y' | 'Y' | 'n' | 'N') {
                            let req_id = req.req_id.clone();
                            let choice = if matches!(c, 'y' | 'Y') {
                                "allow".to_string()
                            } else {
                                "Denied by user".to_string()
                            };
                            self.pending_req = None;
                            self.state = "active".into();
                            self.print_notice(
                                out,
                                &format!(
                                    "→ {}",
                                    if choice == "allow" {
                                        "allowed"
                                    } else {
                                        "denied"
                                    }
                                ),
                            )?;
                            return Ok(TuiAction::Answer { req_id, choice });
                        }
                        if req.kind == "input" && !req.options.is_empty() && c.is_ascii_digit() {
                            let idx = c.to_digit(10).unwrap_or(0) as usize;
                            if idx >= 1 && idx <= req.options.len() {
                                let req_id = req.req_id.clone();
                                let choice = req.options[idx - 1].clone();
                                self.pending_req = None;
                                self.state = "active".into();
                                self.print_notice(out, &format!("→ selected: {choice}"))?;
                                return Ok(TuiAction::Answer { req_id, choice });
                            }
                        }
                    }
                }
                self.input.insert(self.cursor, c);
                self.cursor += c.len_utf8();
                self.draw_bar(out)?;
                return Ok(TuiAction::None);
            }
            _ => {}
        }
        Ok(TuiAction::None)
    }
}

fn prev_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.saturating_sub(1);
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn next_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = (idx + 1).min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

fn prev_word_boundary(s: &str, idx: usize) -> usize {
    let before = &s[..idx];
    let trimmed = before.trim_end();
    if trimmed.is_empty() {
        return 0;
    }
    match trimmed.rfind(char::is_whitespace) {
        Some(pos) => next_char_boundary(trimmed, pos),
        None => 0,
    }
}

/// Slice `input` so the visible substring fits inside `max_chars` columns around `cursor`.
fn visible_window(input: &str, cursor_byte: usize, max_chars: usize) -> (String, usize) {
    let chars: Vec<(usize, char)> = input.char_indices().collect();
    let cursor_char = chars
        .iter()
        .position(|(b, _)| *b >= cursor_byte)
        .unwrap_or(chars.len());
    if chars.len() <= max_chars {
        return (input.to_string(), cursor_char);
    }
    let start = if cursor_char >= max_chars {
        cursor_char - max_chars + 1
    } else {
        0
    };
    let end = (start + max_chars).min(chars.len());
    let slice: String = chars[start..end].iter().map(|(_, c)| *c).collect();
    (slice, cursor_char - start)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyEventKind, KeyEventState};

    fn key(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
        KeyEvent {
            code,
            modifiers,
            kind: KeyEventKind::Press,
            state: KeyEventState::NONE,
        }
    }

    #[test]
    fn quick_approve_permission_and_send_message() {
        let mut tui = InlineTui::new("claude", StreamProtocol::Claude, true);
        let mut buf = Vec::new();
        tui.print_event(
            &mut buf,
            &AyEvent::NeedsPermission {
                req_id: "r1".into(),
                tool: "Bash".into(),
                input: serde_json::json!({"command": "ls"}),
                options: vec!["allow".into(), "deny".into()],
            },
        )
        .unwrap();

        let act = tui
            .handle_key(&mut buf, key(KeyCode::Char('y'), KeyModifiers::NONE))
            .unwrap();
        assert_eq!(
            act,
            TuiAction::Answer {
                req_id: "r1".into(),
                choice: "allow".into(),
            }
        );

        for c in "hello".chars() {
            let a = tui
                .handle_key(&mut buf, key(KeyCode::Char(c), KeyModifiers::NONE))
                .unwrap();
            assert_eq!(a, TuiAction::None);
        }
        let act = tui
            .handle_key(&mut buf, key(KeyCode::Enter, KeyModifiers::NONE))
            .unwrap();
        assert_eq!(act, TuiAction::SendMessage("hello".into()));
    }

    #[test]
    fn streaming_partial_deltas_keep_inputbox_visible_and_flush_on_turn_end() {
        let mut tui = InlineTui::new("claude", StreamProtocol::Claude, true);
        let mut buf = Vec::new();
        tui.draw_bar(&mut buf).unwrap();
        buf.clear();

        tui.print_event(
            &mut buf,
            &AyEvent::Text {
                text: "Hel".into(),
                partial: Some(true),
            },
        )
        .unwrap();
        let s1 = String::from_utf8_lossy(&buf).into_owned();
        assert!(s1.contains("Hel"), "partial delta should render live: {s1}");
        assert!(
            s1.contains("❯ "),
            "inputbox must remain visible while streaming: {s1}"
        );
        assert!(
            s1.contains("──"),
            "top border must remain visible while streaming: {s1}"
        );

        buf.clear();
        tui.print_event(
            &mut buf,
            &AyEvent::Text {
                text: "lo!\nNext".into(),
                partial: Some(true),
            },
        )
        .unwrap();
        let s2 = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            s2.contains("Hello!\r\n"),
            "completed line should commit to scrollback: {s2}"
        );
        assert!(
            s2.contains("Next"),
            "unfinished tail should render above inputbox: {s2}"
        );
        assert!(s2.contains("❯ "), "inputbox must remain visible: {s2}");

        buf.clear();
        tui.print_event(
            &mut buf,
            &AyEvent::TurnEnd {
                turn: 1,
                cost_usd: Some(0.01),
                usage: None,
                stop_reason: None,
            },
        )
        .unwrap();
        let s3 = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            s3.contains("Next\r\n"),
            "remaining partial tail must flush on turn_end: {s3}"
        );
        assert!(s3.contains("idle"), "status should flip to idle: {s3}");
        assert!(
            s3.contains("❯ "),
            "inputbox must stay visible while idle: {s3}"
        );
    }
}
