//! Runtime bridge that upgrades a PTY-launched agent into NDJSON stream mode
//! when [`super::detect::NdjsonSniffer`] detects JSON objects starting on line 1.
//!
//! Writes `<base>.native.jsonl`, `<base>.events.jsonl`, rendered plain text to
//! `LogWriter` + `live_output`, updates `pids.jsonl` (`mode: "stream"`), and
//! renders the interactive [`InlineTui`] while translating raw keyboard bytes
//! and FIFO JSON commands back to the child PTY.

use super::parser::NdjsonParser;
use super::state::{event_file_for, native_file_for};
use super::transcript::render_event_plain;
use super::tui::{InlineTui, TuiAction};
use super::types::{AyEvent, StreamProtocol};
use crate::live_output;
use crate::log_files::LogWriter;
use crate::pid_store::PidStore;
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyEventState, KeyModifiers};
use serde_json::Value;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

/// Actions returned when handling local keyboard or FIFO bytes in NDJSON PTY mode.
pub enum BridgeInputEffect {
    /// Bytes to write to the child PTY stdin (if any) and ANSI bytes to display (if any).
    Write {
        pty_bytes: Option<Vec<u8>>,
        display_ansi: Option<String>,
    },
    /// Send interrupt signal / Ctrl+C to child.
    Interrupt {
        pty_bytes: Option<Vec<u8>>,
        display_ansi: Option<String>,
    },
    /// User requested exit (Ctrl+C×2 or Ctrl+D on empty input).
    Exit { display_ansi: Option<String> },
}

pub struct NdjsonPtyBridge {
    pid: u32,
    parser: NdjsonParser,
    tui: Option<InlineTui>,
    events_file: Option<File>,
    native_file: Option<File>,
    line_buf: String,
    fifo_buf: String,
    live_status: &'static str,
    open_tools: usize,
    pending_steer: Option<String>,
    outbound_pty: Vec<u8>,
}

impl NdjsonPtyBridge {
    pub fn start(
        pid: u32,
        cli: &str,
        cwd: &str,
        raw_log_path: Option<&PathBuf>,
        render_plain: bool,
    ) -> Self {
        let log_str = raw_log_path.map(|p| p.to_string_lossy().into_owned());
        let events_path = event_file_for(log_str.as_deref(), cwd, pid);
        let native_path = native_file_for(log_str.as_deref(), cwd, pid);
        let events_file = open_append(&events_path);
        let native_file = open_append(&native_path);

        // Promote the live record in pids.jsonl to mode: "stream".
        PidStore::new().set_mode(pid, "stream");

        let protocol = StreamProtocol::from_cli_hint(cli);
        let tui = if render_plain {
            None
        } else {
            Some(InlineTui::new(cli, protocol, true))
        };

        Self {
            pid,
            parser: NdjsonParser::new_with_context(protocol, cli, cwd),
            tui,
            events_file,
            native_file,
            line_buf: String::new(),
            fifo_buf: String::new(),
            live_status: "active",
            open_tools: 0,
            pending_steer: None,
            outbound_pty: Vec::new(),
        }
    }

    /// Drain any outbound bytes queued while processing stream output (e.g. a
    /// parked mid-turn steer message flushed once `TurnEnd` arrives).
    pub fn take_outbound_pty(&mut self) -> Option<Vec<u8>> {
        if self.outbound_pty.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.outbound_pty))
        }
    }

    /// Feed raw NDJSON output chunk from the child PTY.
    /// Returns optional terminal display string (ANSI when TTY, plain when `render_plain`).
    pub fn feed_output(&mut self, chunk: &str, log_writer: &LogWriter) -> Option<String> {
        self.line_buf.push_str(chunk);
        let mut display = Vec::<u8>::new();
        while let Some(nl) = self.line_buf.find('\n') {
            let line = self.line_buf[..nl].trim_end_matches('\r').to_string();
            self.line_buf.drain(..=nl);
            self.process_line(&line, log_writer, &mut display);
        }
        if display.is_empty() {
            None
        } else {
            Some(String::from_utf8_lossy(&display).into_owned())
        }
    }

    /// Flush any remaining partial line at EOF and clear the bottom TUI bar.
    pub fn finish(&mut self, log_writer: &LogWriter) -> Option<String> {
        let mut display = Vec::<u8>::new();
        let rem = std::mem::take(&mut self.line_buf);
        let trimmed = rem.trim();
        if !trimmed.is_empty() {
            self.process_line(trimmed, log_writer, &mut display);
        }
        if let Some(ref mut tui) = self.tui {
            let _ = tui.finish(&mut display);
        }
        if display.is_empty() {
            None
        } else {
            Some(String::from_utf8_lossy(&display).into_owned())
        }
    }

    fn process_line(&mut self, raw_line: &str, log_writer: &LogWriter, display: &mut Vec<u8>) {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some(f) = self.native_file.as_mut() {
            let _ = writeln!(f, "{trimmed}");
            let _ = f.flush();
        }
        if let Some(ref mut tui) = self.tui {
            let _ = tui.print_raw_line(display, trimmed);
        }
        let events = self.parser.parse_line(trimmed);
        for wire in self.parser.take_outbound_messages() {
            self.outbound_pty.extend_from_slice(wire.as_bytes());
        }
        if let Some(ref mut tui) = self.tui {
            tui.set_protocol(self.parser.protocol());
        }
        let mut saw_turn_end = false;
        for ev in &events {
            match ev {
                AyEvent::ToolCall { .. } => self.open_tools += 1,
                AyEvent::ToolResult { .. } => {
                    self.open_tools = self.open_tools.saturating_sub(1);
                }
                AyEvent::TurnEnd { .. } => {
                    saw_turn_end = true;
                    self.open_tools = 0;
                }
                _ => {}
            }
            if let Some(f) = self.events_file.as_mut() {
                if let Ok(json_line) = serde_json::to_string(ev) {
                    let _ = writeln!(f, "{json_line}");
                    let _ = f.flush();
                }
            }
            let plain = render_event_plain(ev);
            if !plain.is_empty() {
                if let Some(end_off) = log_writer.write(&plain) {
                    live_output::publish(self.pid, end_off, plain.as_bytes());
                }
            }
            if let Some(ref mut tui) = self.tui {
                let _ = tui.print_event(display, ev);
            } else if !plain.is_empty() {
                display.extend_from_slice(plain.as_bytes());
            }
            let next = match ev {
                AyEvent::TurnEnd { .. } => "idle",
                AyEvent::TurnStart { .. } => "active",
                _ => self.live_status,
            };
            if next != self.live_status {
                self.live_status = next;
                PidStore::new().update_status(self.pid, next, None, None, None);
            }
        }
        if saw_turn_end {
            if let Some(steered) = self.pending_steer.take() {
                let (_id, wire) = self.parser.encode_user_msg(&steered, None);
                if !wire.is_empty() {
                    self.outbound_pty.extend_from_slice(wire.as_bytes());
                }
            }
        }
    }

    /// Translate raw local keyboard bytes (from raw-mode stdin) through the inline TUI.
    pub fn handle_local_bytes(&mut self, bytes: &[u8]) -> BridgeInputEffect {
        let Some(ref mut tui) = self.tui else {
            return BridgeInputEffect::Write {
                pty_bytes: Some(bytes.to_vec()),
                display_ansi: None,
            };
        };
        let keys = parse_raw_keys(bytes);
        let mut ansi = Vec::<u8>::new();
        let mut pty_out = Vec::<u8>::new();
        for key in keys {
            match tui.handle_key(&mut ansi, key) {
                Ok(TuiAction::None) => {}
                Ok(TuiAction::SendMessage(text)) => {
                    if self.parser.is_active()
                        && self.open_tools == 0
                        && self.parser.protocol() != StreamProtocol::CodexAppServer
                    {
                        if let Some(int_wire) = self.parser.encode_interrupt_msg() {
                            pty_out.extend_from_slice(int_wire.as_bytes());
                            match self.pending_steer.as_mut() {
                                Some(prev) => {
                                    prev.push('\n');
                                    prev.push_str(&text);
                                }
                                None => self.pending_steer = Some(text),
                            }
                            continue;
                        }
                    }
                    let (_id, wire) = self.parser.encode_user_msg(&text, None);
                    pty_out.extend_from_slice(wire.as_bytes());
                }
                Ok(TuiAction::Answer { req_id, choice }) => {
                    if let Some(wire) = self.parser.encode_answer(&req_id, &choice) {
                        pty_out.extend_from_slice(wire.as_bytes());
                    } else {
                        pty_out.extend_from_slice(format!("{choice}\n").as_bytes());
                    }
                }
                Ok(TuiAction::SetModel(model)) => {
                    let (wire, notice) = self.parser.apply_set_model(&model);
                    if let Some(w) = wire {
                        pty_out.extend_from_slice(w.as_bytes());
                    }
                    let _ = tui.print_notice(&mut ansi, &notice);
                }
                Ok(TuiAction::SetEffort(effort)) => {
                    let (wire, notice) = self.parser.apply_set_effort(&effort);
                    if let Some(w) = wire {
                        pty_out.extend_from_slice(w.as_bytes());
                    }
                    let _ = tui.print_notice(&mut ansi, &notice);
                }
                Ok(TuiAction::Interrupt) => {
                    let wire = self.parser.encode_interrupt_msg().map(|w| w.into_bytes());
                    return BridgeInputEffect::Interrupt {
                        pty_bytes: wire,
                        display_ansi: to_opt_string(ansi),
                    };
                }
                Ok(TuiAction::Exit) => {
                    return BridgeInputEffect::Exit {
                        display_ansi: to_opt_string(ansi),
                    };
                }
                Err(_) => {}
            }
        }
        BridgeInputEffect::Write {
            pty_bytes: if pty_out.is_empty() {
                None
            } else {
                Some(pty_out)
            },
            display_ansi: to_opt_string(ansi),
        }
    }

    /// Translate FIFO bytes (from `ay send` / WebUI) into the harness's stdin format.
    pub fn handle_fifo_bytes(&mut self, bytes: &[u8]) -> BridgeInputEffect {
        self.fifo_buf.push_str(&String::from_utf8_lossy(bytes));
        let mut pty_out = Vec::<u8>::new();
        while let Some(nl) = self.fifo_buf.find('\n') {
            let line = self.fifo_buf[..nl].trim().to_string();
            self.fifo_buf.drain(..=nl);
            if line.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "user" => {
                        if let Some(text) = v
                            .get("message")
                            .and_then(|m| m.get("content"))
                            .and_then(Value::as_str)
                        {
                            let uuid = v.get("uuid").and_then(Value::as_str);
                            let (_id, wire) = self.parser.encode_user_msg(text, uuid);
                            pty_out.extend_from_slice(wire.as_bytes());
                        }
                    }
                    "control_request" | "control_response" => {
                        pty_out.extend_from_slice(format!("{line}\n").as_bytes());
                    }
                    "ay_interrupt" => {
                        let wire = self.parser.encode_interrupt_msg().map(|w| w.into_bytes());
                        return BridgeInputEffect::Interrupt {
                            pty_bytes: wire,
                            display_ansi: None,
                        };
                    }
                    "ay_answer" => {
                        let req_id = v.get("reqId").and_then(Value::as_str).unwrap_or("");
                        let choice = v.get("choice").and_then(Value::as_str).unwrap_or("deny");
                        if let Some(wire) = self.parser.encode_answer(req_id, choice) {
                            pty_out.extend_from_slice(wire.as_bytes());
                        }
                    }
                    _ => {
                        pty_out.extend_from_slice(format!("{line}\n").as_bytes());
                    }
                }
            } else {
                pty_out.extend_from_slice(format!("{line}\n").as_bytes());
            }
        }
        BridgeInputEffect::Write {
            pty_bytes: if pty_out.is_empty() {
                None
            } else {
                Some(pty_out)
            },
            display_ansi: None,
        }
    }
}

fn to_opt_string(v: Vec<u8>) -> Option<String> {
    if v.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&v).into_owned())
    }
}

fn open_append(path: &PathBuf) -> Option<File> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn make_key(code: KeyCode, modifiers: KeyModifiers) -> KeyEvent {
    KeyEvent {
        code,
        modifiers,
        kind: KeyEventKind::Press,
        state: KeyEventState::NONE,
    }
}

/// Parse raw VT/Unix stdin bytes into `crossterm::event::KeyEvent`s for [`InlineTui`].
fn parse_raw_keys(bytes: &[u8]) -> Vec<KeyEvent> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            0x03 => {
                out.push(make_key(KeyCode::Char('c'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x04 => {
                out.push(make_key(KeyCode::Char('d'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x01 => {
                out.push(make_key(KeyCode::Char('a'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x05 => {
                out.push(make_key(KeyCode::Char('e'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x0f => {
                out.push(make_key(KeyCode::Char('o'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x12 => {
                out.push(make_key(KeyCode::Char('r'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x15 => {
                out.push(make_key(KeyCode::Char('u'), KeyModifiers::CONTROL));
                i += 1;
            }
            0x17 => {
                out.push(make_key(KeyCode::Char('w'), KeyModifiers::CONTROL));
                i += 1;
            }
            b'\r' | b'\n' => {
                out.push(make_key(KeyCode::Enter, KeyModifiers::NONE));
                i += 1;
            }
            0x7f | 0x08 => {
                out.push(make_key(KeyCode::Backspace, KeyModifiers::NONE));
                i += 1;
            }
            0x1b => {
                if i + 2 < bytes.len() && bytes[i + 1] == b'[' {
                    match bytes[i + 2] {
                        b'C' => {
                            out.push(make_key(KeyCode::Right, KeyModifiers::NONE));
                            i += 3;
                        }
                        b'D' => {
                            out.push(make_key(KeyCode::Left, KeyModifiers::NONE));
                            i += 3;
                        }
                        b'H' => {
                            out.push(make_key(KeyCode::Home, KeyModifiers::NONE));
                            i += 3;
                        }
                        b'F' => {
                            out.push(make_key(KeyCode::End, KeyModifiers::NONE));
                            i += 3;
                        }
                        b'3' if i + 3 < bytes.len() && bytes[i + 3] == b'~' => {
                            out.push(make_key(KeyCode::Delete, KeyModifiers::NONE));
                            i += 4;
                        }
                        _ => {
                            i += 3;
                        }
                    }
                } else {
                    out.push(make_key(KeyCode::Esc, KeyModifiers::NONE));
                    i += 1;
                }
            }
            b if b < 0x20 => {
                i += 1;
            }
            _ => {
                let rest = &bytes[i..];
                if let Ok(s) = std::str::from_utf8(rest) {
                    if let Some(ch) = s.chars().next() {
                        out.push(make_key(KeyCode::Char(ch), KeyModifiers::NONE));
                        i += ch.len_utf8();
                        continue;
                    }
                }
                i += 1;
            }
        }
    }
    out
}
