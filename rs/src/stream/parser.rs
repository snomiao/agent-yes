//! Universal schema-fingerprinted NDJSON parser and protocol encoder.
//!
//! Normalizes output from Claude Code, OpenAI Codex (`exec --json`), OpenCode
//! (`run --format json`), Pi (`--mode json` / `rpc`), Gemini/Qwen (`stream-json`),
//! and arbitrary generic NDJSON agents into `AyEvent`s.

use super::types::{AyEvent, StreamProtocol, Usage};
use super::wasm_adapter::WasmAdapter;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Stateful per-session parser that converts native NDJSON lines into `AyEvent`s
/// and tracks pending control requests (such as Claude `can_use_tool`) so human
/// responses from TUI / WebUI / `ay send` can be encoded back accurately.
#[derive(Debug)]
pub struct NdjsonParser {
    protocol: StreamProtocol,
    cli_hint: Option<String>,
    cwd_hint: Option<String>,
    wasm_probed: bool,
    wasm_adapter: Option<WasmAdapter>,
    turn: u64,
    active: bool,
    /// True once `stream_event` text_delta tokens have already been emitted for
    /// the current assistant message, so the trailing full `assistant` text
    /// block is not emitted a second time.
    streamed_text_this_msg: bool,
    receipts: HashSet<String>,
    pending_requests: HashMap<String, Value>,
    cumulative_cost: Option<f64>,
}

impl NdjsonParser {
    pub fn new(protocol: StreamProtocol) -> Self {
        Self {
            protocol,
            cli_hint: None,
            cwd_hint: None,
            wasm_probed: true,
            wasm_adapter: None,
            turn: 0,
            active: false,
            streamed_text_this_msg: false,
            receipts: HashSet::new(),
            pending_requests: HashMap::new(),
            cumulative_cost: None,
        }
    }

    /// Create a parser that automatically discovers and probes precompiled
    /// `.wasm` stream adapters (`AGENT_YES_ADAPTERS_DIR`, `<cwd>/.agent-yes/adapters/`,
    /// `~/.agent-yes/adapters/`) on the first NDJSON line.
    pub fn new_with_context(
        protocol: StreamProtocol,
        cli: impl Into<String>,
        cwd: impl Into<String>,
    ) -> Self {
        Self {
            protocol,
            cli_hint: Some(cli.into()),
            cwd_hint: Some(cwd.into()),
            wasm_probed: false,
            wasm_adapter: None,
            turn: 0,
            active: false,
            streamed_text_this_msg: false,
            receipts: HashSet::new(),
            pending_requests: HashMap::new(),
            cumulative_cost: None,
        }
    }

    /// Attach an explicitly loaded [`WasmAdapter`] (useful in tests or embedded callers).
    pub fn with_wasm_adapter(mut self, adapter: WasmAdapter) -> Self {
        self.wasm_probed = true;
        self.wasm_adapter = Some(adapter);
        self
    }

    pub fn wasm_adapter_name(&self) -> Option<&str> {
        self.wasm_adapter.as_ref().map(WasmAdapter::name)
    }

    pub fn protocol(&self) -> StreamProtocol {
        self.protocol
    }

    /// Encode a user message using the active Wasm adapter (if it exports
    /// `ay_encode_user`), falling back to the built-in protocol encoder.
    pub fn encode_user_msg(&mut self, text: &str, id: Option<&str>) -> (String, String) {
        let msg_id = id
            .map(String::from)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if let Some(ref mut wasm) = self.wasm_adapter {
            if let Some(wire) = wasm.encode_user(&msg_id, text) {
                return (msg_id, wire);
            }
        }
        Self::encode_user_message(self.protocol, text, Some(&msg_id))
    }

    /// Encode an interrupt using the active Wasm adapter (if exported), falling
    /// back to the built-in protocol encoder.
    pub fn encode_interrupt_msg(&mut self) -> Option<String> {
        if let Some(ref mut wasm) = self.wasm_adapter {
            if let Some(wire) = wasm.encode_interrupt() {
                return Some(wire);
            }
        }
        Self::encode_interrupt(self.protocol)
    }

    pub fn take_pending_request(&mut self, req_id: &str) -> Option<Value> {
        self.pending_requests.remove(req_id)
    }

    /// Encode a human/API user message into the harness's native stdin wire format.
    pub fn encode_user_message(
        protocol: StreamProtocol,
        text: &str,
        id: Option<&str>,
    ) -> (String, String) {
        let msg_id = id
            .map(String::from)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let wire = match protocol {
            StreamProtocol::Claude | StreamProtocol::Gemini => {
                format!(
                    "{}\n",
                    json!({
                        "type": "user",
                        "uuid": msg_id,
                        "message": { "role": "user", "content": text }
                    })
                )
            }
            StreamProtocol::Pi => {
                format!(
                    "{}\n",
                    json!({
                        "type": "prompt",
                        "id": msg_id,
                        "message": text
                    })
                )
            }
            _ => format!("{text}\n"),
        };
        (msg_id, wire)
    }

    /// Encode an in-band interrupt request (if supported by the protocol).
    pub fn encode_interrupt(protocol: StreamProtocol) -> Option<String> {
        match protocol {
            StreamProtocol::Claude => Some(format!(
                "{}\n",
                json!({
                    "type": "control_request",
                    "request_id": Uuid::new_v4().to_string(),
                    "request": { "subtype": "interrupt" }
                })
            )),
            StreamProtocol::Pi => Some(format!("{}\n", json!({ "type": "abort" }))),
            _ => None,
        }
    }

    /// Encode a permission or question response for `req_id`.
    pub fn encode_answer(&mut self, req_id: &str, choice: &str) -> Option<String> {
        if let Some(ref mut wasm) = self.wasm_adapter {
            if let Some(wire) = wasm.encode_answer(req_id, choice) {
                return Some(wire);
            }
        }
        match self.protocol {
            StreamProtocol::Claude => {
                let input = self
                    .pending_requests
                    .remove(req_id)
                    .unwrap_or_else(|| json!({}));
                let resp = if choice.eq_ignore_ascii_case("allow")
                    || choice.eq_ignore_ascii_case("y")
                    || choice.eq_ignore_ascii_case("yes")
                {
                    json!({ "behavior": "allow", "updatedInput": input })
                } else {
                    json!({ "behavior": "deny", "message": choice })
                };
                Some(format!(
                    "{}\n",
                    json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "success",
                            "request_id": req_id,
                            "response": resp
                        }
                    })
                ))
            }
            _ => None,
        }
    }

    fn ensure_turn_started(&mut self, events: &mut Vec<AyEvent>) {
        if !self.active {
            self.active = true;
            self.turn += 1;
            events.push(AyEvent::TurnStart {
                turn: self.turn,
                ts: now_ms(),
            });
        }
    }

    /// Parse one NDJSON line into zero or more normalized `AyEvent`s.
    pub fn parse_line(&mut self, raw_line: &str) -> Vec<AyEvent> {
        let line = raw_line.trim();
        if line.is_empty() {
            return Vec::new();
        }

        // Probe precompiled `.wasm` adapters once on the very first NDJSON line.
        if !self.wasm_probed {
            self.wasm_probed = true;
            let cli = self.cli_hint.as_deref().unwrap_or("");
            self.wasm_adapter = WasmAdapter::probe_for_session(cli, line, self.cwd_hint.as_deref());
        }
        if let Some(ref mut wasm) = self.wasm_adapter {
            return match wasm.parse_line(line) {
                Ok(events) => events,
                Err(err) => vec![AyEvent::Error {
                    message: err.to_string(),
                    fatal: false,
                }],
            };
        }

        let Ok(d) = serde_json::from_str::<Value>(line) else {
            return vec![AyEvent::Error {
                message: format!("Invalid stream JSON: {}", truncate(line, 120)),
                fatal: false,
            }];
        };
        let Some(obj) = d.as_object() else {
            return Vec::new();
        };

        // Dynamically fingerprint dialect from JSON structure when generic or ambiguous.
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(detected) = fingerprint_dialect(kind, obj) {
            if self.protocol == StreamProtocol::Generic {
                self.protocol = detected;
            }
            match detected {
                StreamProtocol::Claude => return self.parse_claude(kind, obj),
                StreamProtocol::Codex => return self.parse_codex(kind, obj),
                StreamProtocol::OpenCode => return self.parse_opencode(kind, obj),
                StreamProtocol::Pi => return self.parse_pi(kind, obj),
                StreamProtocol::Gemini => return self.parse_gemini(kind, obj),
                StreamProtocol::Generic => {}
            }
        }

        // Fall back to hinted protocol first, then generic extractor.
        let events = match self.protocol {
            StreamProtocol::Claude => self.parse_claude(kind, obj),
            StreamProtocol::Codex => self.parse_codex(kind, obj),
            StreamProtocol::OpenCode => self.parse_opencode(kind, obj),
            StreamProtocol::Pi => self.parse_pi(kind, obj),
            StreamProtocol::Gemini => self.parse_gemini(kind, obj),
            StreamProtocol::Generic => Vec::new(),
        };
        if !events.is_empty() {
            return events;
        }
        self.parse_generic(kind, obj)
    }

    fn parse_claude(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        match kind {
            "system" => {
                if obj.get("subtype").and_then(Value::as_str) == Some("init") {
                    if let Some(sid) = obj.get("session_id").and_then(Value::as_str) {
                        events.push(AyEvent::Session {
                            session_id: sid.to_string(),
                            model: obj.get("model").and_then(Value::as_str).map(String::from),
                        });
                    }
                }
            }
            "user" => {
                let content = obj.get("message").and_then(|m| m.get("content"));
                let text = extract_text_content(content);
                if !text.is_empty() {
                    if let Some(uuid) = obj.get("uuid").and_then(Value::as_str) {
                        if self.receipts.insert(uuid.to_string()) {
                            self.ensure_turn_started(&mut events);
                            events.push(AyEvent::User {
                                id: uuid.to_string(),
                                text,
                            });
                        }
                    }
                }
                if let Some(blocks) = content.and_then(Value::as_array) {
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                            let id = b
                                .get("tool_use_id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let ok = !b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                            let summary = match b.get("content") {
                                Some(Value::String(s)) => s.clone(),
                                Some(v) => v.to_string(),
                                None => String::new(),
                            };
                            events.push(AyEvent::ToolResult { id, ok, summary });
                        }
                    }
                }
            }
            "assistant" => {
                if let Some(blocks) = obj
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                {
                    self.ensure_turn_started(&mut events);
                    let already_streamed = std::mem::take(&mut self.streamed_text_this_msg);
                    for b in blocks {
                        match b.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if !already_streamed {
                                    if let Some(t) = b.get("text").and_then(Value::as_str) {
                                        events.push(AyEvent::Text {
                                            text: t.to_string(),
                                            partial: None,
                                        });
                                    }
                                }
                            }
                            Some("tool_use") => {
                                events.push(AyEvent::ToolCall {
                                    id: b
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    name: b
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("tool")
                                        .to_string(),
                                    input: b.get("input").cloned().unwrap_or(Value::Null),
                                });
                            }
                            _ => {}
                        }
                    }
                    if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
                        let msg = err
                            .as_str()
                            .map(String::from)
                            .unwrap_or_else(|| err.to_string());
                        events.push(AyEvent::Error {
                            message: msg,
                            fatal: false,
                        });
                    }
                }
            }
            "stream_event" => {
                // Support --include-partial-messages token-by-token text deltas cleanly.
                if let Some(ev) = obj.get("event") {
                    if let Some(delta) = ev.get("delta") {
                        if delta.get("type").and_then(Value::as_str) == Some("text_delta") {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    self.ensure_turn_started(&mut events);
                                    self.streamed_text_this_msg = true;
                                    events.push(AyEvent::Text {
                                        text: t.to_string(),
                                        partial: Some(true),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            "control_request" => {
                if let Some(req) = obj.get("request") {
                    if req.get("subtype").and_then(Value::as_str) == Some("can_use_tool") {
                        let req_id = obj
                            .get("request_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let tool_name = req
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool");
                        let input = req.get("input").cloned().unwrap_or(Value::Null);
                        self.pending_requests.insert(req_id.clone(), input.clone());
                        if tool_name == "AskUserQuestion" {
                            let questions = input
                                .get("questions")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            let question = questions
                                .iter()
                                .filter_map(|q| q.get("question").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n");
                            let options: Vec<String> = questions
                                .iter()
                                .filter_map(|q| q.get("options").and_then(Value::as_array))
                                .flatten()
                                .filter_map(|o| o.get("label").and_then(Value::as_str))
                                .map(String::from)
                                .collect();
                            events.push(AyEvent::NeedsInput {
                                req_id,
                                question,
                                options: if options.is_empty() {
                                    None
                                } else {
                                    Some(options)
                                },
                            });
                        } else {
                            events.push(AyEvent::NeedsPermission {
                                req_id,
                                tool: tool_name.to_string(),
                                input,
                                options: vec!["allow".into(), "deny".into()],
                            });
                        }
                    }
                }
            }
            "result" => {
                self.ensure_turn_started(&mut events);
                let cost_usd = obj.get("total_cost_usd").and_then(Value::as_f64);
                if let Some(c) = cost_usd {
                    self.cumulative_cost = Some(c);
                }
                let usage = obj.get("usage").map(|u| Usage {
                    input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                    output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                    cache_read_tokens: u.get("cache_read_input_tokens").and_then(Value::as_u64),
                    cache_creation_tokens: u
                        .get("cache_creation_input_tokens")
                        .and_then(Value::as_u64),
                });
                let stop_reason = obj
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("subtype").and_then(Value::as_str))
                    .map(String::from);
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd,
                    usage,
                    stop_reason,
                });
                self.active = false;
                self.streamed_text_this_msg = false;
                if obj
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    let message = obj
                        .get("errors")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .filter(|s| !s.is_empty())
                        .or_else(|| obj.get("result").and_then(Value::as_str).map(String::from))
                        .or_else(|| obj.get("subtype").and_then(Value::as_str).map(String::from))
                        .unwrap_or_else(|| "Claude error".into());
                    events.push(AyEvent::Error {
                        message,
                        fatal: false,
                    });
                }
            }
            _ => {}
        }
        events
    }

    fn parse_codex(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        match kind {
            "thread.started" => {
                if let Some(tid) = obj.get("thread_id").and_then(Value::as_str) {
                    events.push(AyEvent::Session {
                        session_id: tid.to_string(),
                        model: obj.get("model").and_then(Value::as_str).map(String::from),
                    });
                }
            }
            "turn.started" => {
                self.ensure_turn_started(&mut events);
            }
            "item.started" | "item.updated" | "item.completed" => {
                let completed = kind == "item.completed";
                let started = kind == "item.started";
                if let Some(item) = obj.get("item").and_then(Value::as_object) {
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                    let item_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    self.ensure_turn_started(&mut events);
                    match item_type {
                        "agent_message" | "message" => {
                            if completed {
                                if let Some(text) = item.get("text").and_then(Value::as_str) {
                                    events.push(AyEvent::Text {
                                        text: text.to_string(),
                                        partial: None,
                                    });
                                } else if let Some(content) = item.get("content") {
                                    let text = extract_text_content(Some(content));
                                    if !text.is_empty() {
                                        events.push(AyEvent::Text {
                                            text,
                                            partial: None,
                                        });
                                    }
                                }
                            }
                        }
                        "command_execution" => {
                            let cmd = item.get("command").and_then(Value::as_str).unwrap_or("");
                            if started {
                                events.push(AyEvent::ToolCall {
                                    id: item_id,
                                    name: "Shell".into(),
                                    input: json!({ "command": cmd }),
                                });
                            } else if completed {
                                let exit_code =
                                    item.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
                                let out = item
                                    .get("aggregated_output")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                events.push(AyEvent::ToolResult {
                                    id: item_id,
                                    ok: exit_code == 0,
                                    summary: if out.is_empty() {
                                        format!("exit {exit_code}")
                                    } else {
                                        out.to_string()
                                    },
                                });
                            }
                        }
                        "mcp_tool_call" | "function_call" => {
                            let name = item
                                .get("tool")
                                .or_else(|| item.get("name"))
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            if started {
                                let input = item
                                    .get("arguments")
                                    .or_else(|| item.get("input"))
                                    .cloned()
                                    .unwrap_or(Value::Null);
                                events.push(AyEvent::ToolCall {
                                    id: item_id,
                                    name,
                                    input,
                                });
                            } else if completed {
                                let err = item.get("error").filter(|v| !v.is_null());
                                let summary = if let Some(e) = err {
                                    e.to_string()
                                } else {
                                    item.get("result")
                                        .or_else(|| item.get("output"))
                                        .map(|v| {
                                            v.as_str()
                                                .map(String::from)
                                                .unwrap_or_else(|| v.to_string())
                                        })
                                        .unwrap_or_default()
                                };
                                events.push(AyEvent::ToolResult {
                                    id: item_id,
                                    ok: err.is_none(),
                                    summary,
                                });
                            }
                        }
                        "file_change" => {
                            if completed {
                                let changes = item
                                    .get("changes")
                                    .cloned()
                                    .unwrap_or_else(|| Value::Object(item.clone()));
                                events.push(AyEvent::ToolCall {
                                    id: item_id.clone(),
                                    name: "FileChange".into(),
                                    input: changes,
                                });
                                let status = item
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("completed");
                                events.push(AyEvent::ToolResult {
                                    id: item_id,
                                    ok: status != "failed",
                                    summary: status.to_string(),
                                });
                            }
                        }
                        "error" => {
                            if completed {
                                let msg = item
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Codex item error")
                                    .to_string();
                                events.push(AyEvent::Error {
                                    message: msg,
                                    fatal: false,
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "turn.completed" => {
                self.ensure_turn_started(&mut events);
                let usage = obj.get("usage").map(|u| Usage {
                    input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                    output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                    cache_read_tokens: u.get("cached_input_tokens").and_then(Value::as_u64),
                    cache_creation_tokens: None,
                });
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd: obj.get("cost_usd").and_then(Value::as_f64),
                    usage,
                    stop_reason: Some("completed".into()),
                });
                self.active = false;
            }
            "turn.failed" | "error" => {
                let msg = obj
                    .get("error")
                    .and_then(|e| e.get("message").or(Some(e)))
                    .or_else(|| obj.get("message"))
                    .map(|v| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_else(|| "Codex error".into());
                events.push(AyEvent::Error {
                    message: msg,
                    fatal: kind == "error",
                });
                if kind == "turn.failed" && self.active {
                    events.push(AyEvent::TurnEnd {
                        turn: self.turn,
                        cost_usd: None,
                        usage: None,
                        stop_reason: Some("failed".into()),
                    });
                    self.active = false;
                }
            }
            _ => {}
        }
        events
    }

    fn parse_opencode(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        let part = obj.get("part").and_then(Value::as_object);
        match kind {
            "step_start" => {
                if let Some(sid) = obj.get("sessionID").and_then(Value::as_str) {
                    if self.turn == 0 {
                        events.push(AyEvent::Session {
                            session_id: sid.to_string(),
                            model: None,
                        });
                    }
                }
                self.ensure_turn_started(&mut events);
            }
            "text" => {
                if let Some(t) = part
                    .and_then(|p| p.get("text"))
                    .or_else(|| obj.get("text"))
                    .and_then(Value::as_str)
                {
                    self.ensure_turn_started(&mut events);
                    events.push(AyEvent::Text {
                        text: t.to_string(),
                        partial: None,
                    });
                }
            }
            "tool_use" => {
                if let Some(p) = part {
                    self.ensure_turn_started(&mut events);
                    let id = p
                        .get("callID")
                        .or_else(|| p.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let name = p
                        .get("tool")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let state = p.get("state").and_then(Value::as_object);
                    let input = state
                        .and_then(|s| s.get("input"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    events.push(AyEvent::ToolCall {
                        id: id.clone(),
                        name,
                        input,
                    });
                    if let Some(st) = state {
                        if let Some(status) = st.get("status").and_then(Value::as_str) {
                            if status == "completed" || status == "error" {
                                let summary = st
                                    .get("output")
                                    .or_else(|| st.get("error"))
                                    .map(|v| {
                                        v.as_str()
                                            .map(String::from)
                                            .unwrap_or_else(|| v.to_string())
                                    })
                                    .unwrap_or_default();
                                events.push(AyEvent::ToolResult {
                                    id,
                                    ok: status == "completed",
                                    summary,
                                });
                            }
                        }
                    }
                }
            }
            "step_finish" => {
                self.ensure_turn_started(&mut events);
                let step_cost = part.and_then(|p| p.get("cost")).and_then(Value::as_f64);
                let cost_usd = match (self.cumulative_cost, step_cost) {
                    (Some(prev), Some(c)) => {
                        let sum = prev + c;
                        self.cumulative_cost = Some(sum);
                        Some(sum)
                    }
                    (None, Some(c)) => {
                        self.cumulative_cost = Some(c);
                        Some(c)
                    }
                    (prev, None) => prev,
                };
                let usage = part
                    .and_then(|p| p.get("tokens"))
                    .and_then(Value::as_object)
                    .map(|t| Usage {
                        input_tokens: t.get("input").and_then(Value::as_u64).unwrap_or(0),
                        output_tokens: t.get("output").and_then(Value::as_u64).unwrap_or(0),
                        cache_read_tokens: t
                            .get("cache")
                            .and_then(|c| c.get("read"))
                            .and_then(Value::as_u64),
                        cache_creation_tokens: t
                            .get("cache")
                            .and_then(|c| c.get("write"))
                            .and_then(Value::as_u64),
                    });
                let stop_reason = part
                    .and_then(|p| p.get("reason"))
                    .and_then(Value::as_str)
                    .map(String::from);
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd,
                    usage,
                    stop_reason,
                });
                self.active = false;
                self.streamed_text_this_msg = false;
            }
            "error" => {
                let msg = obj
                    .get("error")
                    .or_else(|| obj.get("message"))
                    .map(|v| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_else(|| "OpenCode error".into());
                events.push(AyEvent::Error {
                    message: msg,
                    fatal: false,
                });
            }
            _ => {}
        }
        events
    }

    fn parse_pi(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        match kind {
            "session" => {
                if let Some(id) = obj.get("id").and_then(Value::as_str) {
                    events.push(AyEvent::Session {
                        session_id: id.to_string(),
                        model: obj.get("model").and_then(Value::as_str).map(String::from),
                    });
                }
            }
            "turn_start" => self.ensure_turn_started(&mut events),
            "message_update" => {
                if let Some(ev) = obj.get("assistantMessageEvent").and_then(Value::as_object) {
                    if ev.get("type").and_then(Value::as_str) == Some("text_delta") {
                        if let Some(delta) = ev.get("delta").and_then(Value::as_str) {
                            self.ensure_turn_started(&mut events);
                            events.push(AyEvent::Text {
                                text: delta.to_string(),
                                partial: Some(true),
                            });
                        }
                    }
                }
            }
            "tool_execution_start" => {
                self.ensure_turn_started(&mut events);
                events.push(AyEvent::ToolCall {
                    id: obj
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    name: obj
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string(),
                    input: obj.get("args").cloned().unwrap_or(Value::Null),
                });
            }
            "tool_execution_end" => {
                let id = obj
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ok = !obj.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let summary = obj
                    .get("result")
                    .map(|v| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_default();
                events.push(AyEvent::ToolResult { id, ok, summary });
            }
            "turn_end" | "agent_end" => {
                if self.active {
                    events.push(AyEvent::TurnEnd {
                        turn: self.turn,
                        cost_usd: None,
                        usage: None,
                        stop_reason: Some(kind.to_string()),
                    });
                    self.active = false;
                }
            }
            _ => {}
        }
        events
    }

    fn parse_gemini(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        match kind {
            "init" => {
                if let Some(sid) = obj.get("session_id").and_then(Value::as_str) {
                    events.push(AyEvent::Session {
                        session_id: sid.to_string(),
                        model: obj.get("model").and_then(Value::as_str).map(String::from),
                    });
                }
            }
            "message" => {
                let role = obj.get("role").and_then(Value::as_str).unwrap_or("");
                let content = obj.get("content").and_then(Value::as_str).unwrap_or("");
                let delta = obj.get("delta").and_then(Value::as_bool).unwrap_or(false);
                if !content.is_empty() {
                    self.ensure_turn_started(&mut events);
                    if role == "user" {
                        let id = obj
                            .get("id")
                            .and_then(Value::as_str)
                            .map(String::from)
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        events.push(AyEvent::User {
                            id,
                            text: content.to_string(),
                        });
                    } else {
                        events.push(AyEvent::Text {
                            text: content.to_string(),
                            partial: if delta { Some(true) } else { None },
                        });
                    }
                }
            }
            "tool_use" => {
                self.ensure_turn_started(&mut events);
                events.push(AyEvent::ToolCall {
                    id: obj
                        .get("tool_id")
                        .or_else(|| obj.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    name: obj
                        .get("tool_name")
                        .or_else(|| obj.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string(),
                    input: obj
                        .get("parameters")
                        .or_else(|| obj.get("input"))
                        .cloned()
                        .unwrap_or(Value::Null),
                });
            }
            "tool_result" => {
                let id = obj
                    .get("tool_id")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let ok = obj.get("status").and_then(Value::as_str) != Some("error");
                let summary = obj
                    .get("output")
                    .or_else(|| obj.get("content"))
                    .map(|v| {
                        v.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| v.to_string())
                    })
                    .unwrap_or_default();
                events.push(AyEvent::ToolResult { id, ok, summary });
            }
            "result" => {
                self.ensure_turn_started(&mut events);
                let usage = obj.get("stats").and_then(Value::as_object).map(|s| Usage {
                    input_tokens: s.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                    output_tokens: s.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                    cache_read_tokens: None,
                    cache_creation_tokens: None,
                });
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd: obj.get("total_cost_usd").and_then(Value::as_f64),
                    usage,
                    stop_reason: obj.get("status").and_then(Value::as_str).map(String::from),
                });
                self.active = false;
            }
            _ => {}
        }
        events
    }

    /// Best-effort normalizer for any unknown NDJSON agent so every agent
    /// emitting JSON lines still gets a clean TUI & WebUI rendering.
    fn parse_generic(&mut self, kind: &str, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        let event_name = if !kind.is_empty() {
            kind
        } else {
            obj.get("event").and_then(Value::as_str).unwrap_or("")
        };

        if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
            let msg = err
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| err.to_string());
            events.push(AyEvent::Error {
                message: msg,
                fatal: false,
            });
            return events;
        }

        if let Some(delta) = obj.get("delta").and_then(Value::as_str) {
            if !delta.is_empty() {
                self.ensure_turn_started(&mut events);
                events.push(AyEvent::Text {
                    text: delta.to_string(),
                    partial: Some(true),
                });
                return events;
            }
        }

        if let Some(text) = obj
            .get("text")
            .or_else(|| obj.get("content"))
            .or_else(|| obj.get("message"))
            .and_then(Value::as_str)
        {
            if !text.is_empty() {
                self.ensure_turn_started(&mut events);
                events.push(AyEvent::Text {
                    text: text.to_string(),
                    partial: None,
                });
                return events;
            }
        }

        if matches!(
            event_name,
            "done" | "end" | "complete" | "completed" | "finish" | "result"
        ) {
            if self.active {
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd: obj
                        .get("cost_usd")
                        .or_else(|| obj.get("total_cost_usd"))
                        .and_then(Value::as_f64),
                    usage: None,
                    stop_reason: Some(event_name.to_string()),
                });
                self.active = false;
                return events;
            }
        }

        // Format compact key=value summary so arbitrary JSON events stay readable.
        let mut summary_parts = Vec::new();
        if !event_name.is_empty() {
            summary_parts.push(format!("[{event_name}]"));
        }
        for (k, v) in obj {
            if k == "type" || k == "event" {
                continue;
            }
            let rendered = match v {
                Value::String(s) => truncate(s, 100),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                Value::Null => continue,
                other => truncate(&other.to_string(), 100),
            };
            summary_parts.push(format!("{k}={rendered}"));
            if summary_parts.len() >= 6 {
                break;
            }
        }
        if !summary_parts.is_empty() {
            self.ensure_turn_started(&mut events);
            events.push(AyEvent::Text {
                text: summary_parts.join(" "),
                partial: None,
            });
        }
        events
    }
}

fn fingerprint_dialect(kind: &str, obj: &serde_json::Map<String, Value>) -> Option<StreamProtocol> {
    match kind {
        "system" if obj.contains_key("subtype") => Some(StreamProtocol::Claude),
        "assistant" | "control_request" | "stream_event" => Some(StreamProtocol::Claude),
        "user" if obj.contains_key("message") => Some(StreamProtocol::Claude),
        "result" if obj.contains_key("total_cost_usd") || obj.contains_key("subtype") => {
            Some(StreamProtocol::Claude)
        }
        "thread.started" | "turn.started" | "turn.completed" | "turn.failed" | "item.started"
        | "item.updated" | "item.completed" => Some(StreamProtocol::Codex),
        "step_start" | "step_finish" => Some(StreamProtocol::OpenCode),
        "text" | "tool_use" if obj.contains_key("part") => Some(StreamProtocol::OpenCode),
        "message_update" | "tool_execution_start" | "tool_execution_end" | "agent_end" => {
            Some(StreamProtocol::Pi)
        }
        "init" if obj.contains_key("session_id") => Some(StreamProtocol::Gemini),
        "message" if obj.contains_key("role") && obj.contains_key("content") => {
            Some(StreamProtocol::Gemini)
        }
        "result" if obj.contains_key("stats") => Some(StreamProtocol::Gemini),
        _ => None,
    }
}

fn extract_text_content(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter(|b| {
                matches!(
                    b.get("type").and_then(Value::as_str),
                    Some("text" | "output_text" | "input_text")
                )
            })
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn truncate(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_events_and_encodes_permission_answer() {
        let mut p = NdjsonParser::new(StreamProtocol::Generic);
        let init = p.parse_line(
            r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-sonnet"}"#,
        );
        assert_eq!(p.protocol(), StreamProtocol::Claude);
        assert!(matches!(&init[0], AyEvent::Session { session_id, .. } if session_id == "s1"));

        let perm = p.parse_line(r#"{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}}"#);
        assert!(
            matches!(&perm[0], AyEvent::NeedsPermission { req_id, tool, .. } if req_id == "req-1" && tool == "Bash")
        );

        let resp = p.encode_answer("req-1", "allow").unwrap();
        let v: Value = serde_json::from_str(resp.trim()).unwrap();
        assert_eq!(v["type"], "control_response");
        assert_eq!(v["response"]["request_id"], "req-1");
        assert_eq!(v["response"]["response"]["behavior"], "allow");
        assert_eq!(v["response"]["response"]["updatedInput"]["command"], "ls");
    }

    #[test]
    fn parses_codex_ndjson_automatically_without_hint() {
        let mut p = NdjsonParser::new(StreamProtocol::Generic);
        let evs = p.parse_line(r#"{"type":"thread.started","thread_id":"th_123"}"#);
        assert_eq!(p.protocol(), StreamProtocol::Codex);
        assert!(matches!(&evs[0], AyEvent::Session { session_id, .. } if session_id == "th_123"));

        let evs = p.parse_line(r#"{"type":"item.started","item":{"id":"cmd1","type":"command_execution","command":"git status"}}"#);
        assert!(evs
            .iter()
            .any(|e| matches!(e, AyEvent::ToolCall { name, .. } if name == "Shell")));

        let evs = p.parse_line(r#"{"type":"item.completed","item":{"id":"msg1","type":"agent_message","text":"All clean!"}}"#);
        assert!(evs
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, .. } if text == "All clean!")));

        let evs = p.parse_line(
            r#"{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":42}}"#,
        );
        assert!(evs.iter().any(|e| matches!(
            e,
            AyEvent::TurnEnd {
                usage: Some(Usage {
                    input_tokens: 100,
                    output_tokens: 42,
                    ..
                }),
                ..
            }
        )));
    }

    #[test]
    fn parses_opencode_and_generic_ndjson() {
        let mut p = NdjsonParser::new(StreamProtocol::Generic);
        let evs = p.parse_line(r#"{"type":"step_start","sessionID":"oc_1"}"#);
        assert_eq!(p.protocol(), StreamProtocol::OpenCode);
        assert!(evs
            .iter()
            .any(|e| matches!(e, AyEvent::Session { session_id, .. } if session_id == "oc_1")));

        let mut g = NdjsonParser::new(StreamProtocol::Generic);
        let evs = g.parse_line(r#"{"event":"progress","message":"Working on step 1"}"#);
        assert!(evs
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, .. } if text == "Working on step 1")));
    }

    #[test]
    fn claude_stream_event_deltas_suppress_duplicate_final_assistant_text() {
        let mut p = NdjsonParser::new(StreamProtocol::Claude);
        let d1 = p.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}"#,
        );
        assert!(d1
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "Hel")));
        let d2 = p.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo!"}}}"#,
        );
        assert!(d2
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "lo!")));
        // Trailing complete assistant message must not re-emit "Hello!", while still emitting tool calls.
        let final_msg = p.parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello!"},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}"#,
        );
        assert!(!final_msg.iter().any(|e| matches!(e, AyEvent::Text { .. })));
        assert!(final_msg
            .iter()
            .any(|e| matches!(e, AyEvent::ToolCall { name, .. } if name == "Bash")));
    }
}
