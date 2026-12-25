//! Native Rust pipe-backed NDJSON stream runner (`run_stream`).
//!
//! Spawns any NDJSON-emitting agent over clean pipes (`Stdio::piped()`), writes
//! `<base>.native.jsonl`, `<base>.events.jsonl`, and `<base>.raw.log`, exposes
//! a FIFO for `ay send` / WebUI control, publishes to `live_output`, mirrors
//! live `active`/`idle` transitions to `pids.jsonl`, and renders an inline
//! human-interactive TUI when attached to a TTY.

use super::detect::StreamLaunchPlan;
use super::parser::NdjsonParser;
use super::state::{event_file_for, native_file_for};
use super::transcript::render_event_plain;
use super::tui::{InlineTui, TuiAction};
use super::types::{AyEvent, StreamProtocol};
use crate::agent_permissions::AgentPermissions;
use crate::fifo;
use crate::live_output;
use crate::log_files::LogWriter;
use crate::pid_store::PidStore;
use crate::reaper;
use anyhow::{Context, Result};
use crossterm::event::{self, Event, KeyEvent};
use crossterm::terminal;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

pub struct StreamRunConfig {
    pub plan: StreamLaunchPlan,
    pub cwd: String,
    pub binary: Option<String>,
    pub extra_env: HashMap<String, String>,
    pub permissions: Option<AgentPermissions>,
    pub no_tty: bool,
    pub force_tty: bool,
}

/// Run a pipe-backed NDJSON stream session to completion and return its exit code.
pub async fn run_stream(cfg: StreamRunConfig) -> Result<i32> {
    let binary = cfg.binary.clone().unwrap_or_else(|| cfg.plan.cli.clone());

    // Decide interactive inline TUI vs plain transcript mode BEFORE spawning so
    // interactive human sessions automatically enable token-by-token partial
    // streaming on Claude/Cursor while non-TTY scripted runs stay 100% verbatim.
    let use_tui =
        !cfg.no_tty && (cfg.force_tty || (io::stdout().is_terminal() && io::stdin().is_terminal()));

    let mut args = cfg.plan.args.clone();
    if use_tui
        && cfg.plan.protocol == StreamProtocol::Claude
        && !args.iter().any(|a| a == "--include-partial-messages")
    {
        args.push("--include-partial-messages".to_string());
    }
    if !cfg.plan.caps.json_stdin {
        if let Some(ref prompt) = cfg.plan.prompt {
            args.push(prompt.clone());
        }
    }

    let mut cmd = Command::new(&binary);
    cmd.args(&args)
        .current_dir(&cfg.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("AGENT_YES_PID", std::process::id().to_string())
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_SESSION_ID")
        .env_remove("AGENT_YES_AGENT_ID");

    for (k, v) in &cfg.extra_env {
        cmd.env(k, v);
    }

    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to spawn stream CLI `{binary}`"))?;

    let pid = child.id().unwrap_or(0);
    let mut child_stdin = child.stdin.take();
    let child_stdout = child.stdout.take().context("child stdout was not piped")?;
    let child_stderr = child.stderr.take().context("child stderr was not piped")?;

    if pid > 1 {
        reaper::register(std::process::id(), pid as i32);
    }

    // Create durable logs matching the existing `<cwd>/.agent-yes/<ts>-<pid>` scheme.
    let log_writer = LogWriter::new(pid, &cfg.cwd);
    let log_path_str = log_writer
        .raw_log_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned());
    let events_path = event_file_for(log_path_str.as_deref(), &cfg.cwd, pid);
    let native_path = native_file_for(log_path_str.as_deref(), &cfg.cwd, pid);

    let mut events_file = open_append_file(&events_path);
    let mut native_file = open_append_file(&native_path);

    // Expose FIFO in pids.jsonl only when bidirectional replay-confirmed input is enabled
    // (or non-Claude protocols with writable JSON stdin), matching ts/stream/runner.ts.
    let (fifo_tx, mut fifo_rx) = mpsc::channel::<Vec<u8>>(64);
    let mut fifo_path_opt: Option<PathBuf> = None;
    let writable_fifo = (cfg.plan.caps.json_stdin && cfg.plan.caps.replay_receipts)
        || (cfg.plan.caps.json_stdin && cfg.plan.protocol != StreamProtocol::Claude);
    if writable_fifo {
        if let Some(fp) = fifo::fifo_path(pid) {
            if fifo::create_fifo(&fp).is_ok()
                && fifo::spawn_fifo_reader(fp.clone(), fifo_tx).is_ok()
            {
                fifo_path_opt = Some(fp);
            }
        }
    }

    let fifo_str = fifo_path_opt
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned());

    let pid_store = PidStore::new();
    pid_store.register_stream(
        pid,
        &cfg.plan.cli,
        cfg.plan.prompt.as_deref(),
        &cfg.cwd,
        log_path_str.as_deref(),
        fifo_str.as_deref(),
        cfg.permissions.clone(),
    );

    let mut parser = NdjsonParser::new_with_context(cfg.plan.protocol, &cfg.plan.cli, &cfg.cwd);

    // Detached WebConsole / daemon stream spawns set AGENT_YES_STREAM_KEEP_OPEN=1 so
    // they stay alive listening on their FIFO even with `/dev/null` caller stdio and
    // after an initial prompt finishes.
    let keep_open = std::env::var("AGENT_YES_STREAM_KEEP_OPEN").ok().as_deref() == Some("1");

    // Start Codex app-server / AGY ACP JSON-RPC handshake or send initial prompt for bidirectional stdin.
    if cfg.plan.protocol == StreamProtocol::CodexAppServer {
        let init_wire = parser.start_codex_app_server(
            cfg.cwd.clone(),
            cfg.plan.model.clone(),
            cfg.plan.sandbox.clone(),
            cfg.plan.bypass_approvals,
            cfg.plan.prompt.clone(),
        );
        if let Some(ref mut stdin) = child_stdin {
            let _ = stdin.write_all(init_wire.as_bytes()).await;
            let _ = stdin.flush().await;
        }
    } else if cfg.plan.protocol == StreamProtocol::AgyAcp {
        let init_wire = parser.start_agy_acp(
            cfg.cwd.clone(),
            cfg.plan.model.clone(),
            cfg.plan.effort.clone(),
            cfg.plan.prompt.clone(),
        );
        if let Some(ref mut stdin) = child_stdin {
            let _ = stdin.write_all(init_wire.as_bytes()).await;
            let _ = stdin.flush().await;
        }
    } else if cfg.plan.caps.json_stdin {
        if let Some(ref prompt) = cfg.plan.prompt {
            let (_id, wire) = NdjsonParser::encode_user_message(cfg.plan.protocol, prompt, None);
            if let Some(ref mut stdin) = child_stdin {
                let _ = stdin.write_all(wire.as_bytes()).await;
                let _ = stdin.flush().await;
            }
            // In non-TTY one-shot mode on `agy` (no piped caller stdin), close stdin
            // after sending the initial prompt so `agy` exits cleanly after turn 1.
            if !use_tui
                && !keep_open
                && cfg.plan.protocol == StreamProtocol::Agy
                && io::stdin().is_terminal()
            {
                child_stdin.take();
            }
        }
    }

    // Activate interactive inline TUI (with persistent bordered inputbox) when on a TTY.
    let mut last_key_touch: Option<std::time::Instant> = None;
    let mut tui = if use_tui {
        let _ = terminal::enable_raw_mode();
        let mut t = InlineTui::new(&cfg.plan.cli, cfg.plan.protocol, cfg.plan.caps.json_stdin);
        let mut out = io::stdout();
        let _ = t.draw_bar(&mut out);
        Some(t)
    } else {
        None
    };

    // Spawn keyboard reader thread when in interactive TUI mode, or piped stdin reader when non-TTY.
    let (key_tx, mut key_rx) = mpsc::channel::<KeyEvent>(64);
    let (stdin_tx, mut stdin_rx) = mpsc::channel::<Vec<u8>>(32);
    let mut stdin_pipe_active = false;
    if use_tui {
        std::thread::spawn(move || loop {
            match event::poll(std::time::Duration::from_millis(50)) {
                Ok(true) => match event::read() {
                    Ok(Event::Key(k)) => {
                        if key_tx.blocking_send(k).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                },
                Ok(false) => {
                    if key_tx.is_closed() {
                        break;
                    }
                }
                Err(_) => break,
            }
        });
    } else if !keep_open && !io::stdin().is_terminal() {
        stdin_pipe_active = true;
        std::thread::spawn(move || {
            use std::io::Read;
            let mut stdin = io::stdin();
            let mut buf = [0u8; 8192];
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if stdin_tx.blocking_send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
    } else {
        drop(stdin_tx);
    }

    // For output-only streams (`codex exec --json`, `opencode run --format json`,
    // etc.) when no piped caller stdin is active, close child stdin immediately so
    // CLIs that read optional extra prompt from piped stdin don't block forever.
    if (!cfg.plan.caps.json_stdin
        || (!use_tui && !keep_open && cfg.plan.protocol == StreamProtocol::Agy))
        && !stdin_pipe_active
    {
        child_stdin.take();
    }

    // Non-TTY one-shot RPC (`codex app-server` / `agy acp`) run with an initial prompt:
    // it exits once its turn finishes (interactive TTY and detached keep-open sessions
    // stay open for follow-ups over the FIFO).
    let rpc_one_shot = !use_tui
        && !keep_open
        && cfg.plan.prompt.is_some()
        && matches!(
            cfg.plan.protocol,
            StreamProtocol::CodexAppServer | StreamProtocol::AgyAcp
        );
    let mut rpc_turn_ended = false;

    let mut stdout_lines = BufReader::new(child_stdout).lines();
    let mut stderr_lines = BufReader::new(child_stderr).lines();
    let mut stdout_done = false;
    let mut stderr_done = false;
    let mut fifo_buf = String::new();
    let mut live_status = "active";
    let mut plain_partial_open = false;
    let mut open_tools: usize = 0;
    // Tool-aware TUI steer for protocols without native `turn/steer` (Claude / Pi / AGY ACP):
    // when no foreground tool is running (`open_tools == 0`), mid-turn Enter interrupts and
    // flushes the steered message on `TurnEnd`; while a tool/bash is running, Enter queues
    // safely without killing the command (`Esc` still interrupts anytime).
    // Holds `(message id, text)`; the id is the sender's when the message came over the FIFO.
    let mut pending_steer: Option<(Option<String>, String)> = None;
    let mut steer_deadline: Option<tokio::time::Instant> = None;
    let mut exit_code: Option<i32> = None;
    let mut drain_deadline: Option<tokio::time::Instant> = None;

    let emit_event = |event: &AyEvent,
                      events_file: &mut Option<File>,
                      log_writer: &LogWriter,
                      tui: &mut Option<InlineTui>,
                      live_status: &mut &str,
                      plain_partial_open: &mut bool,
                      pid_store: &PidStore| {
        if let Some(f) = events_file.as_mut() {
            if let Ok(line) = serde_json::to_string(event) {
                let _ = writeln!(f, "{line}");
                let _ = f.flush();
            }
        }
        let is_partial = matches!(
            event,
            AyEvent::Text {
                partial: Some(true),
                ..
            }
        );
        let raw_plain = render_event_plain(event);
        let plain = if !raw_plain.is_empty() && !is_partial && *plain_partial_open {
            *plain_partial_open = false;
            format!("\n{raw_plain}")
        } else {
            if is_partial {
                *plain_partial_open = !raw_plain.ends_with('\n');
            }
            raw_plain
        };
        if !plain.is_empty() {
            if let Some(end_off) = log_writer.write(&plain) {
                live_output::publish(pid, end_off, plain.as_bytes());
            }
        }
        if let Some(ref mut t) = tui {
            let mut out = io::stdout();
            let _ = t.print_event(&mut out, event);
        } else if !plain.is_empty() {
            let mut out = io::stdout();
            let _ = out.write_all(plain.as_bytes());
            let _ = out.flush();
        }
        let next = match event {
            AyEvent::TurnEnd { .. } => "idle",
            AyEvent::TurnStart { .. } => "active",
            _ => *live_status,
        };
        if next != *live_status {
            *live_status = next;
            pid_store.update_stream_status(pid, next, None, None, None);
        }
    };

    loop {
        tokio::select! {
            line = stdout_lines.next_line(), if !stdout_done => {
                match line {
                    Ok(Some(raw_line)) => {
                        if let Some(f) = native_file.as_mut() {
                            let _ = writeln!(f, "{raw_line}");
                            let _ = f.flush();
                        }
                        if let Some(ref mut t) = tui {
                            let mut out = io::stdout();
                            let _ = t.print_raw_line(&mut out, &raw_line);
                        }
                        let events = parser.parse_line(&raw_line);
                        for wire in parser.take_outbound_messages() {
                            write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                        }
                        if let Some(ref mut t) = tui {
                            t.set_protocol(parser.protocol());
                        }
                        let mut saw_turn_end = false;
                        for ev in &events {
                            match ev {
                                AyEvent::ToolCall { .. } => open_tools += 1,
                                AyEvent::ToolResult { .. } => {
                                    open_tools = open_tools.saturating_sub(1);
                                }
                                AyEvent::TurnEnd { .. } => {
                                    saw_turn_end = true;
                                    open_tools = 0;
                                }
                                _ => {}
                            }
                            emit_event(ev, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                        }
                        // Flush any parked mid-turn steer message right after the interrupted turn ends.
                        if saw_turn_end {
                            if let Some((id, steered)) = pending_steer.take() {
                                steer_deadline = None;
                                // The session is not finished: the steered turn starts now.
                                saw_turn_end = false;
                                let (echo, wire) =
                                    parser.encode_user_msg_with_echo(&steered, id.as_deref());
                                for ev in &echo {
                                    emit_event(ev, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                }
                                if !wire.is_empty() {
                                    write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                                }
                            }
                        }
                        if rpc_one_shot {
                            let failed = events.iter().any(|ev| match ev {
                                AyEvent::Error { fatal, .. } => *fatal,
                                AyEvent::TurnEnd { stop_reason, .. } => {
                                    stop_reason.as_deref() == Some("failed")
                                }
                                _ => false,
                            });
                            // A handshake failure means no turn will ever end.
                            let setup_failed = failed && !parser.is_active() && !saw_turn_end;
                            if setup_failed || (saw_turn_end && !stdin_pipe_active) {
                                exit_code = Some(i32::from(failed));
                                break;
                            }
                            rpc_turn_ended |= saw_turn_end;
                        }
                    }
                    Ok(None) | Err(_) => {
                        stdout_done = true;
                        if stderr_done && exit_code.is_some() {
                            break;
                        }
                    }
                }
            }
            line = stderr_lines.next_line(), if !stderr_done => {
                match line {
                    Ok(Some(err_line)) => {
                        let with_nl = format!("{err_line}\n");
                        if let Some(end_off) = log_writer.write(&with_nl) {
                            live_output::publish(pid, end_off, with_nl.as_bytes());
                        }
                        if let Some(ref mut t) = tui {
                            let mut out = io::stdout();
                            let _ = t.print_notice(&mut out, &err_line);
                        } else {
                            let _ = writeln!(io::stderr(), "{err_line}");
                        }
                    }
                    Ok(None) | Err(_) => {
                        stderr_done = true;
                        if stdout_done && exit_code.is_some() {
                            break;
                        }
                    }
                }
            }
            maybe_chunk = stdin_rx.recv(), if stdin_pipe_active => {
                match maybe_chunk {
                    Some(chunk) => {
                        write_child_stdin(&mut child_stdin, &chunk).await;
                    }
                    None => {
                        stdin_pipe_active = false;
                        // An RPC run still needs child stdin for its handshake, prompt and
                        // answers until its turn ends.
                        let rpc_pending =
                            rpc_one_shot && (!rpc_turn_ended || parser.is_active());
                        if !cfg.plan.caps.replay_receipts && !rpc_pending {
                            child_stdin.take();
                        }
                    }
                }
            }
            Some(bytes) = fifo_rx.recv() => {
                fifo_buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(nl) = fifo_buf.find('\n') {
                    let line = fifo_buf[..nl].trim().to_string();
                    fifo_buf.drain(..=nl);
                    if line.is_empty() {
                        continue;
                    }
                    if let Ok(v) = serde_json::from_str::<Value>(&line) {
                        let kind = v.get("type").and_then(Value::as_str).unwrap_or("");
                        match kind {
                            "user" => {
                                let content = v
                                    .get("message")
                                    .and_then(|m| m.get("content"))
                                    .and_then(Value::as_str);
                                let uuid = v.get("uuid").and_then(Value::as_str);
                                let steer = v.get("steer").and_then(Value::as_bool).unwrap_or(false);
                                if let Some(text) = content {
                                    // Support `/model <name>` and `/effort <level>` slash commands
                                    // from WebConsole / FIFO just like the inline TUI.
                                    let trimmed = text.trim();
                                    if let Some(arg) = trimmed
                                        .strip_prefix("/model")
                                        .filter(|r| r.is_empty() || r.starts_with(char::is_whitespace))
                                        .map(str::trim)
                                        .filter(|a| !a.is_empty())
                                    {
                                        let (wire, notice) = parser.apply_set_model(arg);
                                        if let Some(w) = wire {
                                            write_child_stdin(&mut child_stdin, w.as_bytes()).await;
                                        }
                                        let meta = AyEvent::Meta {
                                            kind: "command".into(),
                                            summary: notice,
                                        };
                                        emit_event(&meta, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                        continue;
                                    }
                                    if let Some(arg) = trimmed
                                        .strip_prefix("/effort")
                                        .filter(|r| r.is_empty() || r.starts_with(char::is_whitespace))
                                        .map(str::trim)
                                        .filter(|a| !a.is_empty())
                                    {
                                        let (wire, notice) = parser.apply_set_effort(arg);
                                        if let Some(w) = wire {
                                            write_child_stdin(&mut child_stdin, w.as_bytes()).await;
                                        }
                                        let meta = AyEvent::Meta {
                                            kind: "command".into(),
                                            summary: notice,
                                        };
                                        emit_event(&meta, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                        continue;
                                    }
                                    // Tool-aware mid-turn steer when requested (e.g. WebConsole human input):
                                    // matches inline TUI behavior 1:1. Non-steer sends (e.g. `ay send`) keep
                                    // non-interrupting delivery.
                                    if parser.is_active()
                                        && parser.protocol() != StreamProtocol::CodexAppServer
                                    {
                                        if steer && open_tools == 0 {
                                            if let Some(int_wire) = parser.encode_interrupt_msg() {
                                                let already_steering = pending_steer.is_some();
                                                park_message(&mut pending_steer, uuid, text);
                                                if !already_steering {
                                                    write_child_stdin(
                                                        &mut child_stdin,
                                                        int_wire.as_bytes(),
                                                    )
                                                    .await;
                                                    steer_deadline = Some(
                                                        tokio::time::Instant::now()
                                                            + std::time::Duration::from_millis(1500),
                                                    );
                                                    let meta = AyEvent::Meta {
                                                        kind: "steer".into(),
                                                        summary: "interrupting turn…".into(),
                                                    };
                                                    emit_event(&meta, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                                }
                                                continue;
                                            }
                                        } else if parser.protocol() == StreamProtocol::AgyAcp {
                                            // ACP allows one active `session/prompt`; send on `TurnEnd`.
                                            park_message(&mut pending_steer, uuid, text);
                                            if steer {
                                                let meta = AyEvent::Meta {
                                                    kind: "steer".into(),
                                                    summary: "queued after running tool (interrupt to cancel)".into(),
                                                };
                                                emit_event(&meta, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                            }
                                            continue;
                                        }
                                    }
                                    let (echo, wire) = parser.encode_user_msg_with_echo(text, uuid);
                                    for ev in &echo {
                                        emit_event(ev, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                                    }
                                    if !wire.is_empty() {
                                        write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                                    }
                                }
                            }
                            "control_request" => {
                                let wire = format!("{line}\n");
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            }
                            "ay_interrupt" => {
                                if let Some(wire) = parser.encode_interrupt_msg() {
                                    write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                                } else {
                                    signal_child(pid, false);
                                }
                            }
                            "ay_answer" => {
                                let req_id = v.get("reqId").and_then(Value::as_str).unwrap_or("");
                                let choice = v.get("choice").and_then(Value::as_str).unwrap_or("deny");
                                if let Some(wire) = parser.encode_answer(req_id, choice) {
                                    write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                                }
                            }
                            "control_response" => {
                                let wire = format!("{line}\n");
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            }
                            _ => {
                                let err = AyEvent::Error {
                                    message: "Unsupported stream FIFO input".into(),
                                    fatal: false,
                                };
                                emit_event(&err, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                            }
                        }
                    } else if !cfg.plan.caps.json_stdin {
                        // Plain-text stdin fallback for harnesses without JSON stdin.
                        let wire = format!("{line}\n");
                        write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                    } else {
                        let err = AyEvent::Error {
                            message: "Invalid stream input JSON".into(),
                            fatal: false,
                        };
                        emit_event(&err, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                    }
                }
            }
            Some(key) = key_rx.recv(), if tui.is_some() => {
                // Human typing in the composer counts as stdin activity even before
                // a message is sent, so `--idle-over` never treats an actively edited
                // draft as idle.
                stamp_keystroke_activity(pid, &mut last_key_touch, std::time::Instant::now());
                if let Some(ref mut t) = tui {
                    let mut out = io::stdout();
                    match t.handle_key(&mut out, key) {
                        Ok(TuiAction::None) => {}
                        Ok(TuiAction::SendMessage(text)) => {
                            fifo::touch_stdin_activity(pid);
                            // Tool-aware mid-turn steer:
                            // - Codex app-server always uses native `turn/steer` (safe during tools).
                            // - Claude / Pi / AGY ACP: if no foreground tool is running (`open_tools == 0`),
                            //   interrupt + flush steered message on `TurnEnd`. While a tool is running,
                            //   never kill it on Enter: Claude delivers queued messages natively at the
                            //   next step boundary, and AGY ACP queues until `TurnEnd`.
                            if parser.is_active()
                                && parser.protocol() != StreamProtocol::CodexAppServer
                            {
                                if open_tools == 0 {
                                    if let Some(int_wire) = parser.encode_interrupt_msg() {
                                        let already_steering = pending_steer.is_some();
                                        park_message(&mut pending_steer, None, &text);
                                        if !already_steering {
                                            write_child_stdin(&mut child_stdin, int_wire.as_bytes())
                                                .await;
                                            steer_deadline = Some(
                                                tokio::time::Instant::now()
                                                    + std::time::Duration::from_millis(1500),
                                            );
                                            let meta = AyEvent::Meta {
                                                kind: "steer".into(),
                                                summary: "interrupting turn…".into(),
                                            };
                                            let _ = t.print_event(&mut out, &meta);
                                        }
                                        continue;
                                    }
                                } else if parser.protocol() == StreamProtocol::AgyAcp {
                                    // ACP only allows one active `session/prompt` at a time; park until
                                    // the running tool/turn completes rather than cancelling the tool.
                                    park_message(&mut pending_steer, None, &text);
                                    let meta = AyEvent::Meta {
                                        kind: "steer".into(),
                                        summary: "queued after running tool (esc to cancel)".into(),
                                    };
                                    let _ = t.print_event(&mut out, &meta);
                                    continue;
                                }
                            }
                            let (echo, wire) = parser.encode_user_msg_with_echo(&text, None);
                            for ev in &echo {
                                emit_event(ev, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                            }
                            if !wire.is_empty() {
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            }
                        }
                        Ok(TuiAction::SetModel(model)) => {
                            let (wire, notice) = parser.apply_set_model(&model);
                            if let Some(w) = wire {
                                write_child_stdin(&mut child_stdin, w.as_bytes()).await;
                            }
                            let _ = t.print_notice(&mut out, &notice);
                        }
                        Ok(TuiAction::SetEffort(effort)) => {
                            let (wire, notice) = parser.apply_set_effort(&effort);
                            if let Some(w) = wire {
                                write_child_stdin(&mut child_stdin, w.as_bytes()).await;
                            }
                            let _ = t.print_notice(&mut out, &notice);
                        }
                        Ok(TuiAction::Answer { req_id, choice }) => {
                            fifo::touch_stdin_activity(pid);
                            if let Some(wire) = parser.encode_answer(&req_id, &choice) {
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            } else {
                                let wire = format!("{choice}\n");
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            }
                        }
                        Ok(TuiAction::Interrupt) => {
                            if let Some(wire) = parser.encode_interrupt_msg() {
                                write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                            } else {
                                signal_child(pid, false);
                            }
                        }
                        Ok(TuiAction::Exit) => {
                            signal_child(pid, false);
                            break;
                        }
                        Err(_) => {}
                    }
                }
            }
            status = child.wait(), if exit_code.is_none() => {
                let code = match status {
                    Ok(st) => st.code().unwrap_or(1),
                    Err(_) => 1,
                };
                exit_code = Some(code);
                if stdout_done && stderr_done {
                    break;
                }
                // Keep draining stdout/stderr inside select! until EOF or a bounded deadline.
                drain_deadline = Some(tokio::time::Instant::now() + std::time::Duration::from_secs(2));
            }
            _ = async {
                if let Some(deadline) = steer_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }, if steer_deadline.is_some() => {
                steer_deadline = None;
                if let Some((id, steered)) = pending_steer.take() {
                    let (echo, wire) = parser.encode_user_msg_with_echo(&steered, id.as_deref());
                    for ev in &echo {
                        emit_event(ev, &mut events_file, &log_writer, &mut tui, &mut live_status, &mut plain_partial_open, &pid_store);
                    }
                    if !wire.is_empty() {
                        write_child_stdin(&mut child_stdin, wire.as_bytes()).await;
                    }
                }
            }
            _ = async {
                if let Some(deadline) = drain_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }, if drain_deadline.is_some() => {
                break;
            }
        }
    }

    if let Some(ref mut t) = tui {
        let mut out = io::stdout();
        let _ = t.finish(&mut out);
        let _ = terminal::disable_raw_mode();
    }

    // Reap remaining descendants in the child's process group.
    signal_child(pid, true);

    let code = exit_code.unwrap_or(0);
    if code != 0 {
        let err = AyEvent::Error {
            message: format!("{} exited ({code})", cfg.plan.cli),
            fatal: true,
        };
        if let Some(f) = events_file.as_mut() {
            if let Ok(line) = serde_json::to_string(&err) {
                let _ = writeln!(f, "{line}");
                let _ = f.flush();
            }
        }
        let plain = render_event_plain(&err);
        let _ = log_writer.write(&plain);
    }

    if let Some(fp) = fifo_path_opt {
        fifo::cleanup_fifo(&fp);
    }
    fifo::cleanup_stdin_activity(pid);

    // Rename `<base>.raw.log` -> `<base>.log` (rendered transcript is already plain text).
    log_writer.flush();
    let final_log = log_writer.raw_log_path.as_ref().and_then(|raw| {
        let raw_s = raw.to_string_lossy();
        let target = raw_s.strip_suffix(".raw.log").map(|b| format!("{b}.log"))?;
        if std::fs::rename(raw, &target).is_ok() {
            Some(target)
        } else {
            Some(raw_s.into_owned())
        }
    });

    pid_store.update_stream_status(
        pid,
        "exited",
        Some(code),
        Some("stream-exit"),
        final_log.as_deref(),
    );

    Ok(code)
}

/// Minimum gap between `.stdin` stamps for keystrokes (matches the PTY runtime).
const KEYSTROKE_STAMP_THROTTLE_MS: u64 = 250;

/// Stamp `.stdin` for a keystroke, throttled: the first key after a pause stamps at
/// once, a fast burst coalesces to one write per window. Returns whether it stamped.
fn stamp_keystroke_activity(
    pid: u32,
    last: &mut Option<std::time::Instant>,
    now: std::time::Instant,
) -> bool {
    let due = last.is_none_or(|t| {
        now.duration_since(t) >= std::time::Duration::from_millis(KEYSTROKE_STAMP_THROTTLE_MS)
    });
    if due {
        fifo::touch_stdin_activity(pid);
        *last = Some(now);
    }
    due
}

/// Park a message until the current turn ends, joining it onto one already parked.
fn park_message(pending: &mut Option<(Option<String>, String)>, id: Option<&str>, text: &str) {
    match pending {
        Some((_, prev)) => {
            prev.push('\n');
            prev.push_str(text);
        }
        None => *pending = Some((id.map(String::from), text.to_string())),
    }
}

async fn write_child_stdin(stdin: &mut Option<tokio::process::ChildStdin>, data: &[u8]) {
    if let Some(ref mut s) = stdin {
        let _ = s.write_all(data).await;
        let _ = s.flush().await;
    }
}

fn open_append_file(path: &PathBuf) -> Option<File> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

#[cfg(unix)]
fn signal_child(pid: u32, kill: bool) {
    if pid <= 1 {
        return;
    }
    let sig = if kill { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: `pid > 1` is our detached child process group leader.
    unsafe {
        let _ = libc::kill(-(pid as i32), sig);
    }
}

#[cfg(not(unix))]
fn signal_child(_pid: u32, _kill: bool) {}

#[cfg(test)]
mod keystroke_stamp_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn keystrokes_stamp_stdin_activity_throttled() {
        let _guard = crate::log_files::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::set_var("AGENT_YES_HOME", dir.path());

        let pid = 4343;
        let path = fifo::stdin_activity_path(pid).unwrap();
        let mut last = None;
        let t0 = Instant::now();

        assert!(
            stamp_keystroke_activity(pid, &mut last, t0),
            "first key stamps"
        );
        assert!(path.exists());

        // Replace the stamp with a sentinel: a key inside the window must not rewrite it.
        std::fs::write(&path, "1").unwrap();
        assert!(!stamp_keystroke_activity(
            pid,
            &mut last,
            t0 + Duration::from_millis(100)
        ));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "1");

        // After the window the next key stamps again, with a real timestamp.
        assert!(stamp_keystroke_activity(
            pid,
            &mut last,
            t0 + Duration::from_millis(400)
        ));
        let ms: i64 = std::fs::read_to_string(&path)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(ms > 1_000_000_000_000);

        fifo::cleanup_stdin_activity(pid);
        match prev {
            Some(v) => std::env::set_var("AGENT_YES_HOME", v),
            None => std::env::remove_var("AGENT_YES_HOME"),
        }
    }
}
