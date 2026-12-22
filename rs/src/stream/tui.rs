//! Inline scrollback + fixed bottom status/input bar TUI for NDJSON sessions.
//!
//! Uses `crossterm` without entering the alternate screen so native terminal
//! scrollback, hyperlinks, and mouse copy/paste keep working naturally (like
//! Claude Code and Codex CLI).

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

/// Interactive inline TUI state.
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
    /// Whether the bottom bar is currently drawn on screen (2 lines).
    bar_drawn: bool,
    /// True while coalescing `partial: Some(true)` text deltas without trailing `\n`.
    in_partial_text: bool,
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
            in_partial_text: false,
            show_raw: false,
            last_ctrl_c: None,
        }
    }

    pub fn set_protocol(&mut self, protocol: StreamProtocol) {
        self.protocol = protocol;
    }

    /// Clear the 2-line bottom bar before writing scrollback or exiting.
    pub fn clear_bar<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if !self.bar_drawn {
            return Ok(());
        }
        // Cursor sits on line 2 (the composer). Move up 1 line, column 0, clear to end.
        write!(out, "\r\x1b[1A\x1b[J")?;
        out.flush()?;
        self.bar_drawn = false;
        Ok(())
    }

    /// Draw the 2-line bottom bar (status line + human input composer).
    pub fn draw_bar<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if self.bar_drawn {
            self.clear_bar(out)?;
        }
        if self.in_partial_text {
            // Leave the partial line visually above the bar by printing a newline
            // only if we want the bar on its own line; keep it clean.
            write!(out, "\r\n")?;
            self.in_partial_text = false;
        }
        let cols = crossterm::terminal::size()
            .map(|(c, _)| c as usize)
            .unwrap_or(80)
            .max(20);

        let (dot_color, label) = match self.state.as_str() {
            "idle" => ("\x1b[32m", "idle"),
            "needs_input" => ("\x1b[33m", "needs input"),
            "stuck" => ("\x1b[31m", "stuck"),
            _ => ("\x1b[36m", "active"),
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
                " · type answer + Enter"
            }
        } else if self.interactive_stdin {
            " · esc interrupt · ctrl+r raw · ctrl+c×2 quit"
        } else {
            " · output-only · ctrl+r raw · ctrl+c quit"
        };
        status.push_str(hint);
        status.push_str("\x1b[0m");

        // Line 1: status bar (truncated visually via line wrap disable)
        write!(out, "\x1b[?7l{status}\x1b[K\x1b[?7h\r\n")?;

        // Line 2: composer
        let prompt_prefix = if let Some(ref req) = self.pending_req {
            if req.kind == "permission" {
                "\x1b[1;33mallow? [y/n] › \x1b[0m"
            } else {
                "\x1b[1;35manswer › \x1b[0m"
            }
        } else if self.interactive_stdin {
            "\x1b[1;36m❯ \x1b[0m"
        } else {
            "\x1b[2m› \x1b[0m"
        };
        let prefix_width = if let Some(ref req) = self.pending_req {
            if req.kind == "permission" {
                15
            } else {
                9
            }
        } else {
            2
        };

        // Keep the visible slice within terminal width so the composer stays 1 line.
        let avail = cols.saturating_sub(prefix_width + 1).max(8);
        let (visible, cursor_offset) = visible_window(&self.input, self.cursor, avail);

        write!(out, "{prompt_prefix}{visible}\x1b[K")?;
        let target_col = prefix_width + cursor_offset;
        write!(out, "\r\x1b[{}C", target_col)?;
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
        if self.in_partial_text {
            write!(out, "\r\n")?;
            self.in_partial_text = false;
        }
        write!(out, "\x1b[2mjson: {}\x1b[0m\r\n", raw_line.trim())?;
        self.draw_bar(out)
    }

    /// Print a normalized `AyEvent` into terminal scrollback and refresh the bottom bar.
    pub fn print_event<W: Write>(&mut self, out: &mut W, event: &AyEvent) -> io::Result<()> {
        // Update tracked status first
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
                    prompt: format!("{tool}"),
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
        let rendered = render_event_ansi(event);
        let is_partial = matches!(
            event,
            AyEvent::Text {
                partial: Some(true),
                ..
            }
        );
        if !is_partial && self.in_partial_text {
            write!(out, "\r\n")?;
            self.in_partial_text = false;
        }
        // In raw mode, `\n` needs `\r\n` so the cursor returns to column 0.
        let crlf = rendered.replace('\n', "\r\n");
        write!(out, "{crlf}")?;
        if is_partial {
            self.in_partial_text = !rendered.ends_with('\n');
            out.flush()?;
            // Don't redraw the bar mid-token unless we hit a newline, so streaming
            // feels crisp and doesn't flicker.
            if !self.in_partial_text {
                self.draw_bar(out)?;
            }
            return Ok(());
        }
        self.draw_bar(out)
    }

    /// Print an informational stderr/status line cleanly above the bar.
    pub fn print_notice<W: Write>(&mut self, out: &mut W, text: &str) -> io::Result<()> {
        self.clear_bar(out)?;
        if self.in_partial_text {
            write!(out, "\r\n")?;
            self.in_partial_text = false;
        }
        let crlf = text.replace('\n', "\r\n");
        write!(out, "\x1b[2m{crlf}\x1b[0m")?;
        if !crlf.ends_with("\r\n") {
            write!(out, "\r\n")?;
        }
        self.draw_bar(out)
    }

    /// Process a single terminal key event and redraw the bottom bar as needed.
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
                    self.clear_bar(out)?;
                    return Ok(TuiAction::Exit);
                }
                self.print_notice(out, "Interrupting… (press Ctrl+C again to exit)")?;
                return Ok(TuiAction::Interrupt);
            }
            KeyCode::Char('d') if ctrl => {
                if self.input.is_empty() {
                    self.clear_bar(out)?;
                    return Ok(TuiAction::Exit);
                }
                // Delete char at cursor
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
                // Single-key quick-approve for pending permissions when input is empty.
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
}
