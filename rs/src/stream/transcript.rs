//! Human-readable rendering for normalized `AyEvent`s.
//!
//! Provides both plain-text rendering (written to `<pid>.raw.log` and non-TTY
//! stdout, matching `ts/stream/transcript.ts`) and ANSI-styled rendering (for
//! the inline human TUI).

use super::types::AyEvent;
use serde_json::Value;

/// Plain-text rendering matching `ts/stream/transcript.ts`.
pub fn render_event_plain(event: &AyEvent) -> String {
    match event {
        AyEvent::TurnStart { turn, .. } => format!("── turn {turn} ──\n"),
        AyEvent::User { text, .. } => format!("user: {text}\n"),
        AyEvent::Text { text, partial } => {
            if partial == &Some(true) {
                text.clone()
            } else {
                format!("assistant: {text}\n")
            }
        }
        AyEvent::ToolCall { name, input, .. } => {
            format!(
                "● {name}({})\n",
                serde_json::to_string(input).unwrap_or_default()
            )
        }
        AyEvent::ToolResult { ok, summary, .. } => {
            let mark = if *ok { "✓" } else { "✗" };
            format!("  {mark} {summary}\n")
        }
        AyEvent::NeedsPermission { tool, input, .. } => {
            format!(
                "permission: {tool}({})\n",
                serde_json::to_string(input).unwrap_or_default()
            )
        }
        AyEvent::NeedsInput { question, .. } => format!("question: {question}\n"),
        AyEvent::TurnEnd {
            cost_usd, usage, ..
        } => {
            let mut s = String::from("── end");
            if let Some(c) = cost_usd {
                s.push_str(&format!(" · ${c:.4}"));
            }
            if let Some(u) = usage {
                s.push_str(&format!(
                    " · {} in / {} out",
                    u.input_tokens, u.output_tokens
                ));
            }
            s.push_str(" ──\n");
            s
        }
        AyEvent::Error { message, .. } => format!("error: {message}\n"),
        AyEvent::Session { session_id, model } => match model {
            Some(m) => format!("session: {session_id} ({m})\n"),
            None => format!("session: {session_id}\n"),
        },
        AyEvent::Meta { .. } => String::new(),
    }
}

/// ANSI-styled rendering for the interactive inline terminal TUI.
pub fn render_event_ansi(event: &AyEvent) -> String {
    const RESET: &str = "\x1b[0m";
    const DIM: &str = "\x1b[2m";
    const BOLD: &str = "\x1b[1m";
    const CYAN: &str = "\x1b[36m";
    const GREEN: &str = "\x1b[32m";
    const RED: &str = "\x1b[31m";
    const YELLOW: &str = "\x1b[33m";
    const MAGENTA: &str = "\x1b[35m";
    const BLUE: &str = "\x1b[34m";

    match event {
        AyEvent::TurnStart { turn, .. } => format!("{DIM}── turn {turn} ──{RESET}\n"),
        AyEvent::User { text, .. } => format!("{BOLD}{CYAN}you ›{RESET} {text}\n"),
        AyEvent::Text { text, partial } => {
            if partial == &Some(true) {
                text.clone()
            } else {
                format!("{text}\n")
            }
        }
        AyEvent::ToolCall { name, input, .. } => {
            let brief = summarize_tool_input(input, 120);
            format!("{BLUE}●{RESET} {BOLD}{name}{RESET} {DIM}{brief}{RESET}\n")
        }
        AyEvent::ToolResult { ok, summary, .. } => {
            let (color, mark) = if *ok { (GREEN, "✓") } else { (RED, "✗") };
            let brief = summarize_multiline(summary, 160);
            format!("  {color}{mark}{RESET} {DIM}{brief}{RESET}\n")
        }
        AyEvent::NeedsPermission { tool, input, .. } => {
            let brief = summarize_tool_input(input, 140);
            format!(
                "{BOLD}{YELLOW}⚠ permission:{RESET} {BOLD}{tool}{RESET} {DIM}{brief}{RESET}\n  {YELLOW}[y]{RESET} allow  {YELLOW}[n]{RESET} deny\n"
            )
        }
        AyEvent::NeedsInput {
            question, options, ..
        } => {
            let mut out = format!("{BOLD}{MAGENTA}? question:{RESET} {question}\n");
            if let Some(opts) = options {
                for (idx, opt) in opts.iter().enumerate() {
                    out.push_str(&format!("  {MAGENTA}[{}]{RESET} {opt}\n", idx + 1));
                }
            }
            out
        }
        AyEvent::TurnEnd {
            cost_usd, usage, ..
        } => {
            let mut s = format!("{DIM}── idle");
            if let Some(c) = cost_usd {
                s.push_str(&format!(" · ${c:.4}"));
            }
            if let Some(u) = usage {
                s.push_str(&format!(
                    " · {} in / {} out",
                    format_tokens(u.input_tokens),
                    format_tokens(u.output_tokens)
                ));
            }
            s.push_str(&format!(" ──{RESET}\n"));
            s
        }
        AyEvent::Error { message, fatal } => {
            let label = if *fatal { "fatal error" } else { "error" };
            format!("{BOLD}{RED}✗ {label}:{RESET} {message}\n")
        }
        AyEvent::Session { session_id, model } => {
            let short = &session_id[..session_id.len().min(12)];
            match model {
                Some(m) => format!("{DIM}◆ session {short} · {m}{RESET}\n"),
                None => format!("{DIM}◆ session {short}{RESET}\n"),
            }
        }
        AyEvent::Meta { kind, summary } => {
            if summary.is_empty() {
                format!("{DIM}· {kind}{RESET}\n")
            } else {
                format!("{DIM}· {kind}: {summary}{RESET}\n")
            }
        }
    }
}

fn summarize_tool_input(input: &Value, max_chars: usize) -> String {
    if let Some(obj) = input.as_object() {
        for key in [
            "command",
            "file_path",
            "path",
            "pattern",
            "query",
            "url",
            "description",
        ] {
            if let Some(v) = obj.get(key).and_then(Value::as_str) {
                return truncate_single_line(v, max_chars);
            }
        }
    }
    let s = serde_json::to_string(input).unwrap_or_default();
    truncate_single_line(&s, max_chars)
}

fn summarize_multiline(s: &str, max_chars: usize) -> String {
    let lines: Vec<&str> = s.lines().collect();
    if lines.len() <= 1 {
        return truncate_single_line(s, max_chars);
    }
    let first = truncate_single_line(lines[0], max_chars.saturating_sub(20));
    format!("{first} (+{} lines)", lines.len() - 1)
}

fn truncate_single_line(s: &str, max_chars: usize) -> String {
    let clean: String = s
        .chars()
        .map(|c| {
            if c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    let mut chars = clean.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

fn format_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}
