//! Pre-spawn NDJSON flag planning and runtime first-line auto-detection.
//!
//! Two layers ensure universal NDJSON support across every agent:
//! 1. Pre-spawn (`plan_stream_launch`): detects explicit `--stream` or native
//!    NDJSON flags across Claude, Codex, OpenCode, Cursor, Pi, Amp, Qwen,
//!    Gemini, etc., so the child spawns over clean pipes instead of a PTY.
//! 2. Runtime (`NdjsonSniffer`): inspects the very first non-empty output line
//!    of *any* PTY-launched agent. If line 1 is a JSON object `{...}`, the
//!    session automatically promotes to `mode: "stream"` and switches to the
//!    human-interactive TUI + event-log pipeline. If the first non-whitespace
//!    byte is not `{`, the sniffer locks into `Passthrough` immediately with
//!    zero buffering latency.

use super::types::{StreamCapabilities, StreamProtocol};
use serde_json::Value;

/// Plan produced when pre-spawn args request NDJSON pipe mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamLaunchPlan {
    pub cli: String,
    pub protocol: StreamProtocol,
    pub args: Vec<String>,
    pub prompt: Option<String>,
    pub caps: StreamCapabilities,
}

/// Read the last native flag value before `--`, supporting both `--flag val`
/// and `--flag=val`.
pub fn native_flag_value<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    let mut value: Option<&'a str> = None;
    let prefix = format!("{flag}=");
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--" {
            break;
        }
        if a == flag {
            if i + 1 < args.len() {
                value = Some(args[i + 1].as_str());
                i += 2;
                continue;
            }
        } else if let Some(rest) = a.strip_prefix(&prefix) {
            value = Some(rest);
        }
        i += 1;
    }
    value
}

fn has_flag_before_sep(args: &[String], flag: &str) -> bool {
    for a in args {
        if a == "--" {
            break;
        }
        if a == flag {
            return true;
        }
    }
    false
}

/// Append native NDJSON flags when the user passes `ay --stream <cli> ...`.
pub fn with_stream_flags(cli: &str, args: &[String]) -> Vec<String> {
    let mut out = args.to_vec();
    match cli {
        "claude" | "glm" => {
            out.extend(
                [
                    "-p",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--include-partial-messages",
                    "--replay-user-messages",
                    "--permission-prompt-tool",
                    "stdio",
                ]
                .into_iter()
                .map(String::from),
            );
        }
        "codex" | "codex-ds" | "codex-ds-direct" => {
            let has_exec = out.first().map(|s| s.as_str()) == Some("exec");
            let has_app_server = out.first().map(|s| s.as_str()) == Some("app-server");
            if !has_exec && !has_app_server {
                let mut prefixed = vec!["exec".to_string(), "--json".to_string()];
                prefixed.extend(out);
                return prefixed;
            }
            if has_exec && !has_flag_before_sep(&out, "--json") {
                out.insert(1, "--json".to_string());
            }
        }
        "opencode" => {
            let has_run = out.first().map(|s| s.as_str()) == Some("run");
            if !has_run {
                let mut prefixed = vec![
                    "run".to_string(),
                    "--format".to_string(),
                    "json".to_string(),
                ];
                prefixed.extend(out);
                return prefixed;
            }
            if native_flag_value(&out, "--format") != Some("json") {
                out.insert(1, "json".to_string());
                out.insert(1, "--format".to_string());
            }
        }
        "cursor" => {
            out.extend(
                [
                    "-p",
                    "--output-format",
                    "stream-json",
                    "--stream-partial-output",
                ]
                .into_iter()
                .map(String::from),
            );
        }
        "pi" => {
            if native_flag_value(&out, "--mode").is_none() {
                out.extend(["--mode", "json"].into_iter().map(String::from));
            }
        }
        "amp" => {
            out.extend(
                ["-x", "--stream-json", "--stream-json-input"]
                    .into_iter()
                    .map(String::from),
            );
        }
        "qwen" | "gemini" => {
            out.extend(
                [
                    "-p",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                ]
                .into_iter()
                .map(String::from),
            );
        }
        _ => {
            // Unknown CLI with explicit `--stream`: pass through args unchanged
            // and let the pipe runner + universal NDJSON parser handle output.
        }
    }
    out
}

/// Detect whether `cli` + `args` explicitly request NDJSON output mode.
pub fn detect_protocol_from_args(cli: &str, args: &[String]) -> Option<StreamProtocol> {
    if native_flag_value(args, "--output-format") == Some("stream-json") {
        return Some(StreamProtocol::from_cli_hint(cli));
    }
    if has_flag_before_sep(args, "--stream-json") {
        return Some(StreamProtocol::from_cli_hint(cli));
    }
    match cli {
        "codex" | "codex-ds" | "codex-ds-direct" => {
            let is_exec = args
                .iter()
                .take_while(|a| a.as_str() != "--")
                .any(|a| a == "exec");
            if is_exec && has_flag_before_sep(args, "--json") {
                return Some(StreamProtocol::Codex);
            }
            if args.first().map(|s| s.as_str()) == Some("app-server") {
                return Some(StreamProtocol::Codex);
            }
        }
        "opencode" => {
            if native_flag_value(args, "--format") == Some("json") {
                return Some(StreamProtocol::OpenCode);
            }
        }
        "pi" => {
            if matches!(native_flag_value(args, "--mode"), Some("json" | "rpc")) {
                return Some(StreamProtocol::Pi);
            }
        }
        _ => {}
    }
    None
}

/// Determine capabilities from CLI protocol + final native args.
pub fn derive_capabilities(protocol: StreamProtocol, args: &[String]) -> StreamCapabilities {
    match protocol {
        StreamProtocol::Claude | StreamProtocol::Gemini => {
            let json_stdin = native_flag_value(args, "--input-format") == Some("stream-json")
                || has_flag_before_sep(args, "--stream-json-input");
            let replay_receipts = json_stdin && has_flag_before_sep(args, "--replay-user-messages");
            let stdio_permissions =
                native_flag_value(args, "--permission-prompt-tool") == Some("stdio");
            StreamCapabilities {
                json_stdin,
                replay_receipts,
                json_interrupt: json_stdin && protocol == StreamProtocol::Claude,
                stdio_permissions,
            }
        }
        StreamProtocol::Pi => {
            let rpc = native_flag_value(args, "--mode") == Some("rpc");
            StreamCapabilities {
                json_stdin: rpc,
                replay_receipts: false,
                json_interrupt: rpc,
                stdio_permissions: false,
            }
        }
        StreamProtocol::Codex | StreamProtocol::OpenCode | StreamProtocol::Generic => {
            StreamCapabilities::default()
        }
    }
}

/// Plan a native pipe-backed stream launch if `--stream` was requested or
/// native NDJSON flags are present. Returns `None` for normal PTY launches
/// (which still get runtime first-line NDJSON auto-sniffing!).
pub fn plan_stream_launch(
    cli: &str,
    native_args: &[String],
    explicit_prompt: Option<&str>,
    stream_sugar: bool,
) -> Option<StreamLaunchPlan> {
    // When invoked as `ay claude -- -p --output-format stream-json ...`, the leading
    // `--` is the wrapper separator, not the CLI's own positional separator.
    let native_args = if native_args.first().map(|s| s.as_str()) == Some("--") {
        &native_args[1..]
    } else {
        native_args
    };
    let sep = native_args.iter().position(|a| a == "--");
    let end = sep.unwrap_or(native_args.len());
    let candidate: Vec<String> = if stream_sugar {
        let mut expanded = with_stream_flags(cli, &native_args[..end]);
        if let Some(idx) = sep {
            expanded.extend_from_slice(&native_args[idx..]);
        }
        expanded
    } else {
        native_args.to_vec()
    };

    let protocol = match detect_protocol_from_args(cli, &candidate) {
        Some(p) => p,
        None if stream_sugar => StreamProtocol::from_cli_hint(cli),
        None => return None,
    };

    // Split flags from positional prompt words for Claude/GLM/Gemini/Cursor/Amp
    // so bidirectional JSON stdin receives the initial prompt via `send()` rather
    // than as a positional CLI arg.
    let (args, prompt) = match protocol {
        StreamProtocol::Claude | StreamProtocol::Gemini => {
            split_claude_args(&candidate, explicit_prompt)
        }
        _ => {
            let mut args = Vec::new();
            let mut words = Vec::new();
            let mut after_sep = false;
            for arg in &candidate {
                if !after_sep && arg == "--" {
                    after_sep = true;
                    continue;
                }
                if after_sep {
                    words.push(arg.clone());
                } else {
                    args.push(arg.clone());
                }
            }
            let prompt = join_prompt(explicit_prompt, &words);
            (args, prompt)
        }
    };

    let caps = derive_capabilities(protocol, &args);
    Some(StreamLaunchPlan {
        cli: cli.to_string(),
        protocol,
        args,
        prompt,
        caps,
    })
}

fn split_claude_args(
    candidate: &[String],
    explicit_prompt: Option<&str>,
) -> (Vec<String>, Option<String>) {
    let booleans = [
        "-p",
        "--print",
        "--verbose",
        "--replay-user-messages",
        "--continue",
        "-c",
        "--dangerously-skip-permissions",
        "--allow-dangerously-skip-permissions",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--include-partial-messages",
        "--include-hook-events",
        "-x",
        "--stream-json",
        "--stream-json-input",
        "--stream-partial-output",
    ];
    let mut args = Vec::new();
    let mut words = Vec::new();
    let mut i = 0;
    while i < candidate.len() {
        let arg = &candidate[i];
        if arg == "--" {
            words.extend(candidate[i + 1..].iter().cloned());
            break;
        }
        if !arg.starts_with('-') {
            words.push(arg.clone());
            i += 1;
            continue;
        }
        args.push(arg.clone());
        let is_bool = booleans.contains(&arg.as_str());
        if !arg.contains('=')
            && !is_bool
            && i + 1 < candidate.len()
            && !candidate[i + 1].starts_with('-')
        {
            args.push(candidate[i + 1].clone());
            i += 2;
            continue;
        }
        i += 1;
    }
    (args, join_prompt(explicit_prompt, &words))
}

fn join_prompt(explicit_prompt: Option<&str>, words: &[String]) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    if let Some(p) = explicit_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(p);
    }
    for w in words {
        if !w.is_empty() {
            parts.push(w.as_str());
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" "))
    }
}

/// Decision returned by [`NdjsonSniffer::push`].
#[derive(Debug, PartialEq, Eq)]
pub enum SniffDecision {
    /// Still inspecting the very first line (which starts with `{`).
    Pending,
    /// First non-empty line is a valid JSON object — switch to NDJSON stream mode!
    /// Returns all buffered lines/bytes accumulated so far to feed into the NDJSON parser.
    Ndjson(String),
    /// Output is normal terminal / text output — lock into PTY passthrough forever.
    /// Returns all buffered bytes (including this chunk) so nothing is lost.
    Passthrough(String),
}

/// Zero-latency runtime NDJSON sniffer for PTY-launched agents.
///
/// Only buffers if the very first non-whitespace byte is `{` (up to `MAX_SNIFF_BYTES`).
/// Any ANSI escape (`\x1b`), prompt, banner, or non-JSON text immediately locks into
/// `Passthrough` on the very first chunk with zero added latency.
#[derive(Debug)]
pub struct NdjsonSniffer {
    state: SnifferState,
    buf: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SnifferState {
    Undecided,
    Ndjson,
    Passthrough,
}

const MAX_SNIFF_BYTES: usize = 64 * 1024;

impl Default for NdjsonSniffer {
    fn default() -> Self {
        Self::new()
    }
}

impl NdjsonSniffer {
    pub fn new() -> Self {
        Self {
            state: SnifferState::Undecided,
            buf: String::new(),
        }
    }

    pub fn is_ndjson(&self) -> bool {
        self.state == SnifferState::Ndjson
    }

    pub fn is_passthrough(&self) -> bool {
        self.state == SnifferState::Passthrough
    }

    pub fn is_undecided(&self) -> bool {
        self.state == SnifferState::Undecided
    }

    /// Force flush if still undecided (e.g. on stream timeout or EOF).
    pub fn flush_pending(&mut self) -> Option<SniffDecision> {
        if self.state != SnifferState::Undecided || self.buf.is_empty() {
            return None;
        }
        let trimmed = strip_leading_noise(&self.buf).trim();
        if is_ndjson_object_line(trimmed) {
            self.state = SnifferState::Ndjson;
            Some(SniffDecision::Ndjson(std::mem::take(&mut self.buf)))
        } else {
            self.state = SnifferState::Passthrough;
            Some(SniffDecision::Passthrough(std::mem::take(&mut self.buf)))
        }
    }

    /// Feed a chunk of UTF-8 output from the child process.
    pub fn push(&mut self, chunk: &str) -> SniffDecision {
        match self.state {
            SnifferState::Ndjson => return SniffDecision::Ndjson(chunk.to_string()),
            SnifferState::Passthrough => return SniffDecision::Passthrough(chunk.to_string()),
            SnifferState::Undecided => {}
        }

        self.buf.push_str(chunk);
        let stripped = strip_leading_noise(&self.buf);

        // Only whitespace / harmless empty lines so far — keep waiting up to cap.
        if stripped.is_empty() {
            if self.buf.len() > 256 {
                self.state = SnifferState::Passthrough;
                return SniffDecision::Passthrough(std::mem::take(&mut self.buf));
            }
            return SniffDecision::Pending;
        }

        // Fast reject: if the first meaningful byte isn't `{`, this is NOT NDJSON.
        if !stripped.starts_with('{') {
            self.state = SnifferState::Passthrough;
            return SniffDecision::Passthrough(std::mem::take(&mut self.buf));
        }

        // Wait until we see a newline completing line 1 (or exceed MAX_SNIFF_BYTES).
        if let Some(nl) = stripped.find('\n') {
            let first_line = stripped[..nl].trim();
            if is_ndjson_object_line(first_line) {
                self.state = SnifferState::Ndjson;
                SniffDecision::Ndjson(std::mem::take(&mut self.buf))
            } else {
                self.state = SnifferState::Passthrough;
                SniffDecision::Passthrough(std::mem::take(&mut self.buf))
            }
        } else if self.buf.len() > MAX_SNIFF_BYTES {
            self.state = SnifferState::Passthrough;
            SniffDecision::Passthrough(std::mem::take(&mut self.buf))
        } else {
            SniffDecision::Pending
        }
    }
}

/// Strip leading UTF-8 BOM and blank whitespace lines (`\r`, `\n`, spaces).
/// Does NOT strip ANSI escapes — if the child emitted CSI/OSC sequences before
/// line 1, it's a TUI, not NDJSON!
fn strip_leading_noise(s: &str) -> &str {
    let s = s.strip_prefix('\u{feff}').unwrap_or(s);
    s.trim_start_matches([' ', '\t', '\r', '\n'])
}

/// Check if a trimmed line is a valid non-empty JSON object (`{...}`).
pub fn is_ndjson_object_line(line: &str) -> bool {
    if !line.starts_with('{') || !line.ends_with('}') {
        return false;
    }
    matches!(serde_json::from_str::<Value>(line), Ok(Value::Object(map)) if !map.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffer_detects_first_line_ndjson_across_chunks() {
        let mut s = NdjsonSniffer::new();
        assert_eq!(s.push(r#"{"type":"system""#), SniffDecision::Pending);
        assert_eq!(
            s.push(r#","subtype":"init","session_id":"abc"}"#),
            SniffDecision::Pending
        );
        match s.push("\r\n{\"type\":\"assistant\"}\r\n") {
            SniffDecision::Ndjson(all) => {
                assert!(all.contains(r#""session_id":"abc""#));
                assert!(all.contains(r#""assistant""#));
            }
            other => panic!("expected Ndjson, got {other:?}"),
        }
        assert!(s.is_ndjson());
    }

    #[test]
    fn sniffer_immediately_passes_through_ansi_and_plain_text() {
        let mut s = NdjsonSniffer::new();
        assert_eq!(
            s.push("\x1b[?2004hWelcome to Claude"),
            SniffDecision::Passthrough("\x1b[?2004hWelcome to Claude".into())
        );
        assert!(s.is_passthrough());

        let mut s2 = NdjsonSniffer::new();
        assert_eq!(
            s2.push("hello world"),
            SniffDecision::Passthrough("hello world".into())
        );
    }

    #[test]
    fn sniffer_rejects_invalid_json_starting_with_brace() {
        let mut s = NdjsonSniffer::new();
        assert_eq!(
            s.push("{not json}\n"),
            SniffDecision::Passthrough("{not json}\n".into())
        );
        assert!(s.is_passthrough());
    }

    #[test]
    fn plan_stream_launch_detects_claude_codex_opencode_pi_amp() {
        let claude = plan_stream_launch(
            "claude",
            &["--model".into(), "haiku".into(), "fix bug".into()],
            None,
            true,
        )
        .unwrap();
        assert_eq!(claude.protocol, StreamProtocol::Claude);
        assert!(claude.caps.json_stdin);
        assert!(claude.caps.replay_receipts);
        assert_eq!(claude.prompt.as_deref(), Some("fix bug"));

        let codex = plan_stream_launch(
            "codex",
            &["exec".into(), "--json".into(), "fix bug".into()],
            None,
            false,
        )
        .unwrap();
        assert_eq!(codex.protocol, StreamProtocol::Codex);
        assert!(!codex.caps.json_stdin);

        let codex_sugar = plan_stream_launch("codex", &["fix bug".into()], None, true).unwrap();
        assert_eq!(codex_sugar.protocol, StreamProtocol::Codex);
        assert_eq!(codex_sugar.args[0], "exec");
        assert_eq!(codex_sugar.args[1], "--json");

        let oc = plan_stream_launch(
            "opencode",
            &["run".into(), "--format=json".into(), "hi".into()],
            None,
            false,
        )
        .unwrap();
        assert_eq!(oc.protocol, StreamProtocol::OpenCode);

        let pi = plan_stream_launch("pi", &["--mode".into(), "rpc".into()], None, false).unwrap();
        assert_eq!(pi.protocol, StreamProtocol::Pi);
        assert!(pi.caps.json_stdin);

        let amp =
            plan_stream_launch("amp", &["-x".into(), "--stream-json".into()], None, false).unwrap();
        assert_eq!(amp.protocol, StreamProtocol::Claude);
    }
}
