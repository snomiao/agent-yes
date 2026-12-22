//! Inline scrollback + persistent bordered bottom input box TUI for NDJSON sessions.
//!
//! Uses `crossterm` without entering the alternate screen so native terminal
//! scrollback, hyperlinks, and mouse copy/paste keep working naturally (like
//! Claude Code and Codex CLI).
//!
//! Layout anchored at the bottom at all times (even while streaming tokens):
//! ```text
//! <scrollback + live streaming partial line>
//!   · rate_limit: rejected · org_level_disabled
//!   · command_lifecycle: completed (×3)
//! ── events (4 · limit 3 · ctrl+o) ───────────────────────────────────
//! ❯ <human input composer with cursor>
//! ● idle · claude · claude-opus · $0.0123 · esc interrupt · ctrl+r raw
//! ```

use super::transcript::render_event_ansi;
use super::types::{AyEvent, PendingRequest, StreamProtocol};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::collections::VecDeque;
use std::io::{self, Write};
use std::time::Instant;

const DEFAULT_META_LIMIT: usize = 3;
const MAX_RETAINED_META: usize = 64;

fn default_meta_limit() -> usize {
    std::env::var("AGENT_YES_TUI_EVENTS_LIMIT")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .map(|n| n.min(32))
        .unwrap_or(DEFAULT_META_LIMIT)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MetaTrayItem {
    kind: String,
    summary: String,
    count: u64,
}

/// Actions emitted by keyboard input in [`InlineTui`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuiAction {
    None,
    SendMessage(String),
    Answer { req_id: String, choice: String },
    SetModel(String),
    SetEffort(String),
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
    effort: Option<String>,
    cost_usd: Option<f64>,
    turn: u64,
    pending_req: Option<PendingRequest>,
    input: String,
    /// Byte index into `self.input` (always on a UTF-8 char boundary).
    cursor: usize,
    /// Whether the 3-line input box (plus any `partial_rows`) is currently drawn.
    bar_drawn: bool,
    /// Unfinished streaming line since the last `\n`, rendered right above the tray/input box.
    partial_line: String,
    /// Number of visual terminal rows `partial_line` occupied when last drawn.
    partial_rows: usize,
    /// Bounded rolling in-place tray for auxiliary/telemetry `AyEvent::Meta` events.
    recent_meta: VecDeque<MetaTrayItem>,
    /// Total count of `AyEvent::Meta` events received in this session.
    total_meta: u64,
    /// Maximum visible rows in the in-place event tray (`0` hides tray; cycle with Ctrl+O).
    meta_limit: usize,
    /// Number of visual terminal rows the event tray occupied when last drawn.
    tray_rows: usize,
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
            effort: None,
            cost_usd: None,
            turn: 0,
            pending_req: None,
            input: String::new(),
            cursor: 0,
            bar_drawn: false,
            partial_line: String::new(),
            partial_rows: 0,
            recent_meta: VecDeque::new(),
            total_meta: 0,
            meta_limit: default_meta_limit(),
            tray_rows: 0,
            show_raw: false,
            last_ctrl_c: None,
        }
    }

    pub fn set_protocol(&mut self, protocol: StreamProtocol) {
        self.protocol = protocol;
    }

    pub fn set_model_label(&mut self, model: String) {
        self.model = Some(model);
    }

    pub fn set_effort_label(&mut self, effort: String) {
        self.effort = Some(effort);
    }

    /// Override the max visible rows in the in-place event tray (`0` hides it).
    pub fn set_meta_limit(&mut self, limit: usize) {
        self.meta_limit = limit.min(32);
    }

    fn cycle_meta_limit(&mut self) {
        self.meta_limit = match self.meta_limit {
            0 => DEFAULT_META_LIMIT,
            1..=3 => 8,
            _ => 0,
        };
    }

    /// Record a meta/telemetry event in the bounded rolling tray, coalescing
    /// repeated events of the same `kind` into a single line with a `(×N)` badge.
    fn push_meta(&mut self, kind: &str, summary: &str) {
        self.total_meta += 1;
        if let Some(pos) = self.recent_meta.iter().position(|m| m.kind == kind) {
            if let Some(mut existing) = self.recent_meta.remove(pos) {
                existing.count += 1;
                if !summary.is_empty() {
                    existing.summary = summary.to_string();
                }
                self.recent_meta.push_back(existing);
                return;
            }
        }
        self.recent_meta.push_back(MetaTrayItem {
            kind: kind.to_string(),
            summary: summary.to_string(),
            count: 1,
        });
        while self.recent_meta.len() > MAX_RETAINED_META {
            self.recent_meta.pop_front();
        }
    }

    /// Clear the active bottom region (any drawn `partial_line` + event tray + 3-line input box).
    /// On entry, cursor sits on the middle line of the 3-line box (the `❯ ` composer line).
    pub fn clear_bar<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if !self.bar_drawn {
            return Ok(());
        }
        // Cursor is on row `partial_rows + tray_rows + 1` (composer line, below top border).
        // Moving up `1 + tray_rows + partial_rows` puts cursor at column 0 of the top of the region.
        let up = 1 + self.tray_rows + self.partial_rows;
        write!(out, "\r\x1b[{up}A\x1b[J")?;
        out.flush()?;
        self.bar_drawn = false;
        self.partial_rows = 0;
        self.tray_rows = 0;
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

        // 0. If we have an unfinished streaming line, render it right above the tray/box.
        if !self.partial_line.is_empty() {
            let char_count = self.partial_line.chars().count();
            self.partial_rows = char_count.max(1).div_ceil(cols);
            write!(out, "{}\x1b[K\r\n", self.partial_line)?;
        } else {
            self.partial_rows = 0;
        }

        // 0b. Bounded in-place tray for recent auxiliary/telemetry events (strictly 1 row each).
        let visible_tray = if self.meta_limit == 0 {
            0
        } else {
            self.recent_meta.len().min(self.meta_limit)
        };
        self.tray_rows = visible_tray;
        if visible_tray > 0 {
            let skip = self.recent_meta.len() - visible_tray;
            for item in self.recent_meta.iter().skip(skip) {
                let mut text = if item.summary.is_empty() {
                    format!("  · {}", item.kind)
                } else {
                    format!("  · {}: {}", item.kind, item.summary)
                };
                if item.count > 1 {
                    text.push_str(&format!(" (×{})", item.count));
                }
                let clipped = clip_to_cols(&text, cols);
                write!(out, "\x1b[?7l\x1b[2m{clipped}\x1b[0m\x1b[K\x1b[?7h\r\n")?;
            }
        }

        // 1. Top border rule (embeds bounded event tray counter & Ctrl+O hint when active)
        let rule_width = cols.min(200);
        let rule = if self.total_meta > 0 {
            let label = if self.meta_limit == 0 {
                format!("── events hidden ({} · ctrl+o) ", self.total_meta)
            } else if self.recent_meta.len() > visible_tray {
                format!(
                    "── events {}/{} ({} total · ctrl+o) ",
                    visible_tray,
                    self.recent_meta.len(),
                    self.total_meta
                )
            } else {
                format!(
                    "── events ({} · max {} · ctrl+o) ",
                    self.total_meta, self.meta_limit
                )
            };
            let label_chars = label.chars().count();
            if label_chars >= rule_width {
                clip_to_cols(&label, rule_width)
            } else {
                format!("{label}{}", "─".repeat(rule_width - label_chars))
            }
        } else {
            "─".repeat(rule_width)
        };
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
                    "type to steer mid-turn (Enter to steer)…"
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
        if let Some(ref e) = self.effort {
            status.push_str(&format!(" · effort:{e}"));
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
            AyEvent::Meta { kind, summary } => {
                // Keep auxiliary/telemetry events inside the bounded in-place TUI tray:
                // never mutate turn/idle state, never break a streaming `partial_line`,
                // and never pollute permanent conversation scrollback.
                self.push_meta(kind, summary);
                return self.draw_bar(out);
            }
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
            KeyCode::Char('o') if ctrl => {
                self.cycle_meta_limit();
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
                // Built-in stream TUI slash commands (`/model`, `/effort`, `/events`, `/raw`, `/help`).
                if let Some(cmd_action) = self.handle_slash_command(out, &text)? {
                    return Ok(cmd_action);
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

    /// Intercept common slash commands in the stream TUI so `/model`, `/effort`,
    /// `/events`, `/raw`, and `/help` work consistently across harnesses instead
    /// of being sent to the LLM as plain chat text.
    fn handle_slash_command<W: Write>(
        &mut self,
        out: &mut W,
        text: &str,
    ) -> io::Result<Option<TuiAction>> {
        if !text.starts_with('/') {
            return Ok(None);
        }
        let mut parts = text.splitn(2, char::is_whitespace);
        let cmd = parts.next().unwrap_or("");
        let arg = parts.next().map(str::trim).unwrap_or("");
        match cmd {
            "/model" => {
                if arg.is_empty() {
                    let cur = self.model.as_deref().unwrap_or("(default)");
                    self.print_notice(
                        out,
                        &format!("current model: {cur} — usage: /model <name>"),
                    )?;
                    return Ok(Some(TuiAction::None));
                }
                self.model = Some(arg.to_string());
                self.draw_bar(out)?;
                Ok(Some(TuiAction::SetModel(arg.to_string())))
            }
            "/effort" => {
                if arg.is_empty() {
                    let cur = self.effort.as_deref().unwrap_or("(default)");
                    self.print_notice(
                        out,
                        &format!(
                            "current effort: {cur} — usage: /effort <none|low|medium|high|xhigh|max>"
                        ),
                    )?;
                    return Ok(Some(TuiAction::None));
                }
                self.effort = Some(arg.to_string());
                self.draw_bar(out)?;
                Ok(Some(TuiAction::SetEffort(arg.to_string())))
            }
            "/events" => {
                if arg.is_empty() {
                    self.cycle_meta_limit();
                } else if arg.eq_ignore_ascii_case("off") || arg == "0" {
                    self.set_meta_limit(0);
                } else if let Ok(n) = arg.parse::<usize>() {
                    self.set_meta_limit(n);
                } else {
                    self.print_notice(out, "usage: /events [0|3|8|off]")?;
                    return Ok(Some(TuiAction::None));
                }
                self.draw_bar(out)?;
                Ok(Some(TuiAction::None))
            }
            "/raw" => {
                self.show_raw = !self.show_raw;
                self.draw_bar(out)?;
                Ok(Some(TuiAction::None))
            }
            "/help" => {
                self.print_notice(
                    out,
                    "stream commands: /model <name> · /effort <low|medium|high|xhigh|max> · /events [n|off] · /raw · esc interrupt · ctrl+o events · ctrl+r raw",
                )?;
                Ok(Some(TuiAction::None))
            }
            _ => Ok(None),
        }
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

fn clip_to_cols(s: &str, max_cols: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_cols.saturating_sub(1)).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        s.to_string()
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

    #[test]
    fn meta_events_coalesce_and_respect_bounded_tray_limit_and_ctrl_o() {
        let mut tui = InlineTui::new("claude", StreamProtocol::Claude, true);
        tui.set_meta_limit(2);
        let mut buf = Vec::new();

        // Repeated command_lifecycle events coalesce into one row with (×3) and never break idle state.
        for state in ["queued", "started", "completed"] {
            tui.print_event(
                &mut buf,
                &AyEvent::Meta {
                    kind: "command_lifecycle".into(),
                    summary: state.into(),
                },
            )
            .unwrap();
        }
        buf.clear();
        tui.print_event(
            &mut buf,
            &AyEvent::Meta {
                kind: "rate_limit".into(),
                summary: "rejected · org_level_disabled".into(),
            },
        )
        .unwrap();
        let s1 = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            s1.contains("command_lifecycle: completed (×3)"),
            "got: {s1}"
        );
        assert!(
            s1.contains("rate_limit: rejected · org_level_disabled"),
            "got: {s1}"
        );
        assert!(s1.contains("events (4 · max 2 · ctrl+o)"), "got: {s1}");

        // A third distinct kind evicts the oldest visible row from the 2-row tray.
        buf.clear();
        tui.print_event(
            &mut buf,
            &AyEvent::Meta {
                kind: "system:hook_response".into(),
                summary: "ok".into(),
            },
        )
        .unwrap();
        let s2 = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            !s2.contains("command_lifecycle: completed"),
            "oldest row should roll out of 2-row tray: {s2}"
        );
        assert!(s2.contains("rate_limit: rejected"), "got: {s2}");
        assert!(s2.contains("system:hook_response: ok"), "got: {s2}");
        assert!(s2.contains("events 2/3 (5 total · ctrl+o)"), "got: {s2}");

        // Ctrl+O cycles 2 -> 8 (revealing all 3), then 8 -> 0 (hidden).
        buf.clear();
        tui.handle_key(&mut buf, key(KeyCode::Char('o'), KeyModifiers::CONTROL))
            .unwrap();
        let s3 = String::from_utf8_lossy(&buf).into_owned();
        assert!(
            s3.contains("command_lifecycle: completed (×3)"),
            "expanding limit should reveal older retained items: {s3}"
        );

        buf.clear();
        tui.handle_key(&mut buf, key(KeyCode::Char('o'), KeyModifiers::CONTROL))
            .unwrap();
        let s4 = String::from_utf8_lossy(&buf).into_owned();
        assert!(s4.contains("events hidden (5 · ctrl+o)"), "got: {s4}");
        assert!(!s4.contains("rate_limit: rejected"), "got: {s4}");
    }
}
