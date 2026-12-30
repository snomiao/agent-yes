//! Core types for Rust-first NDJSON / JSON-stream sessions.
//!
//! The `AyEvent` JSONL schema mirrors `ts/stream/types.ts` so Rust and
//! TypeScript readers/writers stay wire-compatible on `<pid>.events.jsonl`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AyEvent {
    TurnStart {
        turn: u64,
        ts: i64,
    },
    User {
        id: String,
        text: String,
    },
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        partial: Option<bool>,
    },
    ToolCall {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        id: String,
        ok: bool,
        summary: String,
    },
    #[serde(rename = "needs_permission")]
    NeedsPermission {
        #[serde(rename = "reqId")]
        req_id: String,
        tool: String,
        input: Value,
        options: Vec<String>,
    },
    #[serde(rename = "needs_input")]
    NeedsInput {
        #[serde(rename = "reqId")]
        req_id: String,
        question: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        options: Option<Vec<String>>,
    },
    TurnEnd {
        turn: u64,
        #[serde(rename = "costUsd", default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(
            rename = "stopReason",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        stop_reason: Option<String>,
    },
    Error {
        message: String,
        fatal: bool,
    },
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    /// Auxiliary / telemetry / lifecycle event (e.g. `command_lifecycle`,
    /// `rate_limit_event`, non-init `system` subtypes). Rendered in the
    /// bounded TUI event tray rather than permanent conversation scrollback,
    /// and never mutates turn or idle/active state.
    Meta {
        kind: String,
        summary: String,
    },
}

/// Detected or configured NDJSON dialect for a running agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamProtocol {
    /// Claude Code / GLM / Amp / Cursor / Qwen Anthropic-style stream-json.
    Claude,
    /// OpenAI Codex one-shot (`codex exec --json`).
    Codex,
    /// OpenAI Codex bidirectional JSON-RPC (`codex app-server`) with live token streaming.
    CodexAppServer,
    /// OpenCode (`opencode run --format json`).
    OpenCode,
    /// Pi (`pi --mode json` / `--mode rpc`).
    Pi,
    /// Gemini CLI (`gemini -p --output-format stream-json`).
    Gemini,
    /// Google Antigravity CLI (`agy --input-format stream-json --output-format stream-json`).
    Agy,
    /// Google Antigravity CLI ACP JSON-RPC (`agy acp`) with live streaming & `session/cancel` steer.
    AgyAcp,
    /// Any other CLI emitting NDJSON lines (auto-detected from line 1).
    Generic,
}

impl StreamProtocol {
    pub fn from_cli_hint(cli: &str) -> Self {
        match cli {
            "claude" | "glm" | "amp" | "cursor" => Self::Claude,
            "codex" | "codex-cloud" | "codex-ds" | "codex-ds-direct" => Self::Codex,
            "opencode" => Self::OpenCode,
            "pi" => Self::Pi,
            "gemini" | "qwen" => Self::Gemini,
            "agy" => Self::Agy,
            _ => Self::Generic,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::CodexAppServer => "codex-rpc",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Gemini => "gemini",
            Self::Agy => "agy",
            Self::AgyAcp => "agy-acp",
            Self::Generic => "generic",
        }
    }
}

/// What interactive stdin/control features the launched stream process accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StreamCapabilities {
    /// Stdin accepts NDJSON envelopes (e.g. Claude `--input-format stream-json`, Pi `--mode rpc`).
    pub json_stdin: bool,
    /// Agent echoes user message UUIDs for receipt-confirmed `ay send`.
    pub replay_receipts: bool,
    /// Agent accepts in-band JSON interrupt requests (`control_request: interrupt`).
    pub json_interrupt: bool,
    /// Agent sends permission prompts over stdio (`--permission-prompt-tool stdio`).
    pub stdio_permissions: bool,
}

/// Pending human interaction request surfaced by the stream event log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub kind: String, // "permission" | "input"
    pub req_id: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default)]
    pub options: Vec<String>,
}
