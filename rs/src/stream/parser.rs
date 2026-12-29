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

#[derive(Debug, Clone)]
struct CodexRpcConfig {
    cwd: String,
    model: Option<String>,
    sandbox: Option<String>,
    bypass_approvals: bool,
}

/// Stateful per-session parser that converts native NDJSON lines into `AyEvent`s
/// and tracks pending control requests (such as Claude `can_use_tool` and Codex
/// `app-server` JSON-RPC approvals) so human responses from TUI / WebUI / `ay send`
/// can be encoded back accurately.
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
    /// Last emitted `(session_id, model)` so repeated `system:init` frames on
    /// batched/resumed turns do not re-print the session banner mid-conversation.
    last_session: Option<(String, Option<String>)>,
    /// User message texts already emitted in the current turn so Claude Code's
    /// coalesced queued-message replay (`"msg1\nmsg2"`) only renders the new suffix.
    emitted_user_texts_in_turn: Vec<String>,
    /// True once Claude's synthetic `[Request interrupted by user…]` message was seen
    /// in the current turn, so the turn's `is_error` result is known to be the interrupt.
    claude_interrupted: bool,
    receipts: HashSet<String>,
    pending_requests: HashMap<String, Value>,
    cumulative_cost: Option<f64>,
    // Codex app-server JSON-RPC state:
    codex_rpc_cfg: Option<CodexRpcConfig>,
    codex_thread_id: Option<String>,
    codex_turn_id: Option<String>,
    codex_rpc_next_id: u64,
    codex_pending_prompts: Vec<(String, String)>,
    codex_outbound: Vec<String>,
    codex_last_usage: Option<Usage>,
    codex_streamed_items: HashSet<String>,
    codex_pending_approvals: HashMap<String, (Value, String)>,
    /// Active runtime model override (set via `/model` in TUI).
    codex_model_override: Option<String>,
    /// Active runtime reasoning effort override (set via `/effort` in TUI).
    codex_effort_override: Option<String>,
    // Antigravity ACP (`agy acp`) JSON-RPC state:
    acp_cwd: Option<String>,
    acp_session_id: Option<String>,
    acp_active_prompt_id: Option<u64>,
    acp_available_models: Vec<String>,
    acp_current_model: Option<String>,
    acp_initial_model: Option<String>,
    acp_initial_effort: Option<String>,
    acp_pending_permissions: HashMap<String, (Value, Vec<(String, String)>)>,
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
            last_session: None,
            emitted_user_texts_in_turn: Vec::new(),
            claude_interrupted: false,
            receipts: HashSet::new(),
            pending_requests: HashMap::new(),
            cumulative_cost: None,
            codex_rpc_cfg: None,
            codex_thread_id: None,
            codex_turn_id: None,
            codex_rpc_next_id: 10,
            codex_pending_prompts: Vec::new(),
            codex_outbound: Vec::new(),
            codex_last_usage: None,
            codex_streamed_items: HashSet::new(),
            codex_pending_approvals: HashMap::new(),
            codex_model_override: None,
            codex_effort_override: None,
            acp_cwd: None,
            acp_session_id: None,
            acp_active_prompt_id: None,
            acp_available_models: Vec::new(),
            acp_current_model: None,
            acp_initial_model: None,
            acp_initial_effort: None,
            acp_pending_permissions: HashMap::new(),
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
            last_session: None,
            emitted_user_texts_in_turn: Vec::new(),
            claude_interrupted: false,
            receipts: HashSet::new(),
            pending_requests: HashMap::new(),
            cumulative_cost: None,
            codex_rpc_cfg: None,
            codex_thread_id: None,
            codex_turn_id: None,
            codex_rpc_next_id: 10,
            codex_pending_prompts: Vec::new(),
            codex_outbound: Vec::new(),
            codex_last_usage: None,
            codex_streamed_items: HashSet::new(),
            codex_pending_approvals: HashMap::new(),
            codex_model_override: None,
            codex_effort_override: None,
            acp_cwd: None,
            acp_session_id: None,
            acp_active_prompt_id: None,
            acp_available_models: Vec::new(),
            acp_current_model: None,
            acp_initial_model: None,
            acp_initial_effort: None,
            acp_pending_permissions: HashMap::new(),
        }
    }

    /// Configure Codex `app-server` JSON-RPC session parameters and return the
    /// initial `initialize` JSON-RPC line to write to child stdin.
    pub fn start_codex_app_server(
        &mut self,
        cwd: String,
        model: Option<String>,
        sandbox: Option<String>,
        bypass_approvals: bool,
        initial_prompt: Option<String>,
    ) -> String {
        self.protocol = StreamProtocol::CodexAppServer;
        self.codex_rpc_cfg = Some(CodexRpcConfig {
            cwd,
            model,
            sandbox,
            bypass_approvals,
        });
        if let Some(p) = initial_prompt.filter(|s| !s.trim().is_empty()) {
            self.codex_pending_prompts
                .push((Uuid::new_v4().to_string(), p));
        }
        format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": {
                        "name": "agent-yes",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            })
        )
    }

    /// Configure Antigravity ACP (`agy acp`) JSON-RPC session parameters and return
    /// the initial `initialize` JSON-RPC line to write to child stdin.
    pub fn start_agy_acp(
        &mut self,
        cwd: String,
        model: Option<String>,
        effort: Option<String>,
        initial_prompt: Option<String>,
    ) -> String {
        self.protocol = StreamProtocol::AgyAcp;
        self.acp_cwd = Some(cwd);
        self.acp_initial_model = model;
        self.acp_initial_effort = effort;
        if let Some(p) = initial_prompt.filter(|s| !s.trim().is_empty()) {
            self.codex_pending_prompts
                .push((Uuid::new_v4().to_string(), p));
        }
        format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {
                        "name": "agent-yes",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }
            })
        )
    }

    /// Drain any outbound JSON-RPC handshake/follow-up lines queued by `parse_line`.
    pub fn take_outbound_messages(&mut self) -> Vec<String> {
        std::mem::take(&mut self.codex_outbound)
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

    /// True while a turn is currently in flight (`TurnStart` seen, `TurnEnd` not yet seen).
    pub fn is_active(&self) -> bool {
        self.active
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
        if self.protocol == StreamProtocol::CodexAppServer {
            if let Some(thread_id) = self.codex_thread_id.clone() {
                let rpc_id = self.next_codex_rpc_id();
                let wire = if self.active {
                    if let Some(turn_id) = self.codex_turn_id.clone() {
                        format!(
                            "{}\n",
                            json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "method": "turn/steer",
                                "params": {
                                    "threadId": thread_id,
                                    "expectedTurnId": turn_id,
                                    "clientUserMessageId": msg_id,
                                    "input": [{ "type": "text", "text": text }]
                                }
                            })
                        )
                    } else {
                        self.build_codex_turn_start(rpc_id, &thread_id, &msg_id, text)
                    }
                } else {
                    self.build_codex_turn_start(rpc_id, &thread_id, &msg_id, text)
                };
                return (msg_id, wire);
            }
            // Thread handshake not completed yet — queue until thread/start finishes.
            self.codex_pending_prompts
                .push((msg_id.clone(), text.to_string()));
            return (msg_id, String::new());
        }
        if self.protocol == StreamProtocol::AgyAcp {
            if let Some(sid) = self.acp_session_id.clone() {
                let rpc_id = self.next_codex_rpc_id();
                self.acp_active_prompt_id = Some(rpc_id);
                let wire = format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "method": "session/prompt",
                        "params": {
                            "sessionId": sid,
                            "prompt": [{ "type": "text", "text": text }]
                        }
                    })
                );
                return (msg_id, wire);
            }
            self.codex_pending_prompts
                .push((msg_id.clone(), text.to_string()));
            return (msg_id, String::new());
        }
        Self::encode_user_message(self.protocol, text, Some(&msg_id))
    }

    /// Encode a user message plus the events to show locally for it.
    ///
    /// `agy` / `agy acp` never echo user text back over stdout, so the message is
    /// emitted here, opening its turn first so `── turn N ──` precedes `you › …`.
    /// A message queued behind the ACP handshake (empty wire) is echoed when the
    /// handshake flushes it instead.
    pub fn encode_user_msg_with_echo(
        &mut self,
        text: &str,
        id: Option<&str>,
    ) -> (Vec<AyEvent>, String) {
        let (msg_id, wire) = self.encode_user_msg(text, id);
        let mut events = Vec::new();
        if !wire.is_empty() && matches!(self.protocol, StreamProtocol::Agy | StreamProtocol::AgyAcp)
        {
            // A Wasm adapter numbers its own turns.
            if self.wasm_adapter.is_none() {
                self.ensure_turn_started(&mut events);
            }
            events.push(AyEvent::User {
                id: msg_id,
                text: text.to_string(),
            });
        }
        (events, wire)
    }

    /// True for a JSON-RPC error response before any turn ran: the handshake or the
    /// first prompt was rejected, so no turn will follow.
    fn rpc_setup_failed(&self, obj: &serde_json::Map<String, Value>) -> bool {
        self.turn == 0 && obj.contains_key("id") && !obj.contains_key("method")
    }

    fn build_codex_turn_start(
        &self,
        rpc_id: u64,
        thread_id: &str,
        msg_id: &str,
        text: &str,
    ) -> String {
        let mut params = serde_json::Map::new();
        params.insert("threadId".into(), json!(thread_id));
        params.insert("clientUserMessageId".into(), json!(msg_id));
        params.insert("input".into(), json!([{ "type": "text", "text": text }]));
        if let Some(ref m) = self.codex_model_override {
            params.insert("model".into(), json!(m));
        }
        if let Some(ref e) = self.codex_effort_override {
            params.insert("effort".into(), json!(e));
        }
        format!(
            "{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "method": "turn/start",
                "params": Value::Object(params)
            })
        )
    }

    /// Apply a runtime `/model <name>` change. Returns `(wire_to_send, notice_message)`.
    pub fn apply_set_model(&mut self, model: &str) -> (Option<String>, String) {
        let m = model.trim();
        match self.protocol {
            StreamProtocol::CodexAppServer => {
                self.codex_model_override = Some(m.to_string());
                (None, format!("model set to `{m}` (applies on next turn)"))
            }
            StreamProtocol::Claude => {
                let wire = format!(
                    "{}\n",
                    json!({
                        "type": "control_request",
                        "request_id": Uuid::new_v4().to_string(),
                        "request": { "subtype": "set_model", "model": m }
                    })
                );
                (Some(wire), format!("switching model to `{m}`…"))
            }
            StreamProtocol::AgyAcp => {
                let resolved = self.resolve_acp_model(m);
                self.acp_current_model = Some(resolved.clone());
                if let Some(sid) = self.acp_session_id.clone() {
                    let rpc_id = self.next_codex_rpc_id();
                    let wire = format!(
                        "{}\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "method": "session/set_model",
                            "params": { "sessionId": sid, "modelId": resolved }
                        })
                    );
                    (Some(wire), format!("model switched to `{resolved}`"))
                } else {
                    self.acp_initial_model = Some(resolved.clone());
                    (None, format!("model queued: `{resolved}`"))
                }
            }
            _ => (
                None,
                format!(
                    "/model switching at runtime is not supported on `{}` yet (pass `--model {m}` at launch)",
                    self.protocol.as_str()
                ),
            ),
        }
    }

    /// Apply a runtime `/effort <level>` change. Returns `(wire_to_send, notice_message)`.
    pub fn apply_set_effort(&mut self, effort: &str) -> (Option<String>, String) {
        let lvl = effort.trim();
        match self.protocol {
            StreamProtocol::CodexAppServer => {
                self.codex_effort_override = Some(lvl.to_string());
                (
                    None,
                    format!("reasoning effort set to `{lvl}` (applies on next turn)"),
                )
            }
            StreamProtocol::Claude => {
                // Claude Code handles `/effort <level>` natively as a slash command.
                let (_id, wire) = Self::encode_user_message(
                    StreamProtocol::Claude,
                    &format!("/effort {lvl}"),
                    None,
                );
                (Some(wire), format!("setting reasoning effort to `{lvl}`…"))
            }
            StreamProtocol::AgyAcp => {
                let target = self.resolve_acp_effort_model(lvl);
                if let Some(resolved) = target {
                    self.acp_current_model = Some(resolved.clone());
                    if let Some(sid) = self.acp_session_id.clone() {
                        let rpc_id = self.next_codex_rpc_id();
                        let wire = format!(
                            "{}\n",
                            json!({
                                "jsonrpc": "2.0",
                                "id": rpc_id,
                                "method": "session/set_model",
                                "params": { "sessionId": sid, "modelId": resolved }
                            })
                        );
                        (
                            Some(wire),
                            format!("effort set to `{lvl}` (model `{resolved}`)"),
                        )
                    } else {
                        self.acp_initial_effort = Some(lvl.to_string());
                        (None, format!("effort queued: `{lvl}`"))
                    }
                } else {
                    (
                        None,
                        format!(
                            "no model variant matching effort `{lvl}` (available: {})",
                            self.acp_available_models.join(", ")
                        ),
                    )
                }
            }
            _ => (
                None,
                format!(
                    "/effort switching at runtime is not supported on `{}` yet (pass `--effort {lvl}` at launch)",
                    self.protocol.as_str()
                ),
            ),
        }
    }

    fn next_codex_rpc_id(&mut self) -> u64 {
        let id = self.codex_rpc_next_id;
        self.codex_rpc_next_id += 1;
        id
    }

    /// Encode an interrupt using the active Wasm adapter (if exported), falling
    /// back to the built-in protocol encoder.
    pub fn encode_interrupt_msg(&mut self) -> Option<String> {
        if let Some(ref mut wasm) = self.wasm_adapter {
            if let Some(wire) = wasm.encode_interrupt() {
                return Some(wire);
            }
        }
        if self.protocol == StreamProtocol::CodexAppServer {
            let thread_id = self.codex_thread_id.clone()?;
            let turn_id = self.codex_turn_id.clone()?;
            let rpc_id = self.next_codex_rpc_id();
            return Some(format!(
                "{}\n",
                json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "turn/interrupt",
                    "params": {
                        "threadId": thread_id,
                        "turnId": turn_id
                    }
                })
            ));
        }
        if self.protocol == StreamProtocol::AgyAcp {
            let sid = self.acp_session_id.clone()?;
            return Some(format!(
                "{}\n",
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid }
                })
            ));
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
            StreamProtocol::Agy => {
                format!(
                    "{}\n",
                    json!({
                        "event": "user",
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
            StreamProtocol::CodexAppServer => {
                let (raw_id, kind) = self.codex_pending_approvals.remove(req_id)?;
                let allow = choice.eq_ignore_ascii_case("allow")
                    || choice.eq_ignore_ascii_case("y")
                    || choice.eq_ignore_ascii_case("yes")
                    || choice.eq_ignore_ascii_case("accept");
                let result = match kind.as_str() {
                    "cmd" | "file" => json!({
                        "decision": if allow { "accept" } else { "decline" }
                    }),
                    _ => json!({
                        "answers": {
                            "answer": { "answers": [choice] }
                        }
                    }),
                };
                Some(format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": result
                    })
                ))
            }
            StreamProtocol::AgyAcp => {
                let (raw_id, opts) = self.acp_pending_permissions.remove(req_id)?;
                let allow = choice.eq_ignore_ascii_case("allow")
                    || choice.eq_ignore_ascii_case("y")
                    || choice.eq_ignore_ascii_case("yes")
                    || choice.eq_ignore_ascii_case("accept");
                let picked = if allow {
                    opts.iter()
                        .find(|(_, k)| k.contains("allow"))
                        .or_else(|| opts.first())
                } else {
                    opts.iter()
                        .find(|(_, k)| k.contains("reject") || k.contains("deny"))
                        .or_else(|| opts.last())
                };
                let result = match picked {
                    Some((opt_id, _)) => {
                        json!({ "outcome": { "outcome": "selected", "optionId": opt_id } })
                    }
                    None => json!({ "outcome": { "outcome": "cancelled" } }),
                };
                Some(format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": result
                    })
                ))
            }
            _ => None,
        }
    }

    fn record_session(&mut self, sid: &str, model: &Option<String>) -> bool {
        if let Some((ref prev_sid, ref prev_model)) = self.last_session {
            if prev_sid == sid && (model.is_none() || prev_model == model) {
                return false;
            }
        }
        let next_model = model
            .clone()
            .or_else(|| self.last_session.as_ref().and_then(|(_, m)| m.clone()));
        self.last_session = Some((sid.to_string(), next_model));
        true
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

        // Antigravity ACP (`agy acp`) JSON-RPC 2.0 notifications, requests, and responses.
        if self.protocol == StreamProtocol::AgyAcp
            || matches!(
                obj.get("method").and_then(Value::as_str),
                Some("session/update" | "session/request_permission")
            )
        {
            if self.protocol == StreamProtocol::Generic {
                self.protocol = StreamProtocol::AgyAcp;
            }
            return self.parse_agy_acp(obj);
        }

        // Codex app-server JSON-RPC 2.0 notifications, requests, and responses.
        if self.protocol == StreamProtocol::CodexAppServer
            || (obj.contains_key("method") && !obj.contains_key("type"))
        {
            if self.protocol == StreamProtocol::Generic {
                self.protocol = StreamProtocol::CodexAppServer;
            }
            return self.parse_codex_app_server(obj);
        }

        // Dynamically fingerprint dialect from JSON structure when generic or ambiguous.
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if let Some(detected) = fingerprint_dialect(kind, obj) {
            if self.protocol == StreamProtocol::Generic {
                self.protocol = detected;
            }
            match detected {
                StreamProtocol::Claude => return self.parse_claude(kind, obj),
                StreamProtocol::Codex => return self.parse_codex(kind, obj),
                StreamProtocol::CodexAppServer => return self.parse_codex_app_server(obj),
                StreamProtocol::OpenCode => return self.parse_opencode(kind, obj),
                StreamProtocol::Pi => return self.parse_pi(kind, obj),
                StreamProtocol::Gemini => return self.parse_gemini(kind, obj),
                StreamProtocol::Agy => return self.parse_agy(obj),
                StreamProtocol::AgyAcp => return self.parse_agy_acp(obj),
                StreamProtocol::Generic => {}
            }
        }

        // Fall back to hinted protocol first, then generic extractor.
        let events = match self.protocol {
            StreamProtocol::Claude => self.parse_claude(kind, obj),
            StreamProtocol::Codex => self.parse_codex(kind, obj),
            StreamProtocol::CodexAppServer => self.parse_codex_app_server(obj),
            StreamProtocol::OpenCode => self.parse_opencode(kind, obj),
            StreamProtocol::Pi => self.parse_pi(kind, obj),
            StreamProtocol::Gemini => self.parse_gemini(kind, obj),
            StreamProtocol::Agy => self.parse_agy(obj),
            StreamProtocol::AgyAcp => self.parse_agy_acp(obj),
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
                let subtype = obj.get("subtype").and_then(Value::as_str).unwrap_or("");
                if subtype == "init" {
                    if let Some(sid) = obj.get("session_id").and_then(Value::as_str) {
                        let model = obj.get("model").and_then(Value::as_str).map(String::from);
                        let key = (sid.to_string(), model.clone());
                        if self.last_session.as_ref() != Some(&key) {
                            self.last_session = Some(key);
                            events.push(AyEvent::Session {
                                session_id: sid.to_string(),
                                model,
                            });
                        }
                    }
                } else if subtype == "thinking_tokens" {
                    let est = obj.get("estimated_tokens").and_then(Value::as_u64);
                    let delta = obj.get("estimated_tokens_delta").and_then(Value::as_u64);
                    let summary = match (est, delta) {
                        (Some(e), Some(d)) => format!("{e} tok (+{d})"),
                        (Some(e), None) => format!("{e} tok"),
                        _ => summarize_meta_fields(obj, &["estimated_tokens"]),
                    };
                    events.push(AyEvent::Meta {
                        kind: "thinking".into(),
                        summary,
                    });
                } else if !subtype.is_empty() {
                    let summary = summarize_meta_fields(
                        obj,
                        &[
                            "status",
                            "hook_name",
                            "outcome",
                            "description",
                            "summary",
                            "trigger",
                            "message",
                        ],
                    );
                    events.push(AyEvent::Meta {
                        kind: format!("system:{subtype}"),
                        summary,
                    });
                }
            }
            "command_lifecycle" => {
                let summary =
                    summarize_meta_fields(obj, &["state", "status", "command", "exit_code"]);
                events.push(AyEvent::Meta {
                    kind: "command_lifecycle".into(),
                    summary,
                });
            }
            "rate_limit_event" => {
                let summary =
                    if let Some(info) = obj.get("rate_limit_info").and_then(Value::as_object) {
                        summarize_meta_fields(
                            info,
                            &[
                                "status",
                                "overageStatus",
                                "overageDisabledReason",
                                "rateLimitType",
                                "utilization",
                            ],
                        )
                    } else {
                        summarize_meta_fields(obj, &["status", "reason", "message"])
                    };
                events.push(AyEvent::Meta {
                    kind: "rate_limit".into(),
                    summary,
                });
            }
            "control_response" => {
                let resp = obj.get("response").and_then(Value::as_object);
                let subtype = resp
                    .and_then(|r| r.get("subtype"))
                    .and_then(Value::as_str)
                    .unwrap_or("ok");
                let err_msg = resp.and_then(|r| r.get("error")).and_then(Value::as_str);
                let summary = match err_msg {
                    Some(e) => format!("{subtype}: {}", truncate(e, 64)),
                    None => subtype.to_string(),
                };
                events.push(AyEvent::Meta {
                    kind: "control".into(),
                    summary,
                });
            }
            "user" => {
                let content = obj.get("message").and_then(|m| m.get("content"));
                let text = extract_text_content(content);
                if text.starts_with(CLAUDE_INTERRUPT_MARKER) {
                    self.claude_interrupted = true;
                }
                if !text.is_empty() {
                    if let Some(uuid) = obj.get("uuid").and_then(Value::as_str) {
                        if self.receipts.insert(uuid.to_string()) {
                            // When multiple user messages were queued mid-turn, Claude Code
                            // replays the first message alone and then replays the combined
                            // `"msg1\nmsg2"` under the second message's UUID. Strip prefixes
                            // already emitted in this turn so msg1 is never rendered twice.
                            let mut suffix = text.as_str();
                            for prev in &self.emitted_user_texts_in_turn {
                                if let Some(rest) = suffix.strip_prefix(prev.as_str()) {
                                    if let Some(after_nl) = rest.strip_prefix('\n') {
                                        suffix = after_nl;
                                    } else if rest.is_empty() {
                                        suffix = "";
                                    }
                                }
                            }
                            if !suffix.is_empty() {
                                self.ensure_turn_started(&mut events);
                                self.emitted_user_texts_in_turn.push(suffix.to_string());
                                events.push(AyEvent::User {
                                    id: uuid.to_string(),
                                    text: suffix.to_string(),
                                });
                            }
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
                self.emitted_user_texts_in_turn.clear();
                let interrupted = std::mem::take(&mut self.claude_interrupted);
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
                    if is_claude_interrupt_result(obj, interrupted) {
                        events.push(AyEvent::Meta {
                            kind: "interrupt".into(),
                            summary: message,
                        });
                    } else {
                        events.push(AyEvent::Error {
                            message,
                            fatal: false,
                        });
                    }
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

    /// Parse Codex `app-server` JSON-RPC 2.0 responses, server notifications, and
    /// server-initiated approval/input requests.
    fn parse_codex_app_server(&mut self, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();

        // 1. JSON-RPC error response
        if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| err.to_string());
            events.push(AyEvent::Error {
                message: msg,
                fatal: self.rpc_setup_failed(obj),
            });
            return events;
        }

        // 2. JSON-RPC responses to our handshake / RPC requests (`id` without `method`)
        if !obj.contains_key("method") {
            if let Some(id_num) = obj.get("id").and_then(Value::as_u64) {
                if id_num == 1 && obj.contains_key("result") {
                    // `initialize` succeeded -> send `initialized` + `thread/start`.
                    self.codex_outbound.push(format!(
                        "{}\n",
                        json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} })
                    ));
                    let mut params = serde_json::Map::new();
                    if let Some(ref cfg) = self.codex_rpc_cfg {
                        params.insert("cwd".into(), json!(cfg.cwd));
                        if let Some(ref m) = cfg.model {
                            params.insert("model".into(), json!(m));
                        }
                        if cfg.bypass_approvals {
                            params.insert("approvalPolicy".into(), json!("never"));
                            params.insert("sandbox".into(), json!("danger-full-access"));
                        } else if let Some(ref s) = cfg.sandbox {
                            params.insert("sandbox".into(), json!(s));
                        }
                    }
                    self.codex_outbound.push(format!(
                        "{}\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "thread/start",
                            "params": Value::Object(params)
                        })
                    ));
                    return events;
                }
                if id_num == 2 {
                    if let Some(res) = obj.get("result").and_then(Value::as_object) {
                        let tid = res
                            .get("thread")
                            .and_then(|t| t.get("id"))
                            .and_then(Value::as_str)
                            .map(String::from);
                        let model = res.get("model").and_then(Value::as_str).map(String::from);
                        if let Some(thread_id) = tid {
                            self.codex_thread_id = Some(thread_id.clone());
                            if self.record_session(&thread_id, &model) {
                                events.push(AyEvent::Session {
                                    session_id: thread_id.clone(),
                                    model,
                                });
                            }
                            let queued = std::mem::take(&mut self.codex_pending_prompts);
                            for (msg_id, prompt_text) in queued {
                                let rpc_id = self.next_codex_rpc_id();
                                self.codex_outbound.push(format!(
                                    "{}\n",
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "method": "turn/start",
                                        "params": {
                                            "threadId": thread_id,
                                            "clientUserMessageId": msg_id,
                                            "input": [{ "type": "text", "text": prompt_text }]
                                        }
                                    })
                                ));
                            }
                        }
                    }
                    return events;
                }
            }
            return events;
        }

        let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
        let params = obj.get("params").and_then(Value::as_object);

        // 3. Server-initiated JSON-RPC requests (`method` AND `id`) -> interactive approvals/input
        if let Some(raw_id) = obj.get("id") {
            let req_id = match raw_id {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                other => other.to_string(),
            };
            match method {
                "item/commandExecution/requestApproval" => {
                    let cmd = params
                        .and_then(|p| p.get("command"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let reason = params.and_then(|p| p.get("reason")).cloned();
                    let mut input = json!({ "command": cmd });
                    if let Some(r) = reason.filter(|v| !v.is_null()) {
                        input["reason"] = r;
                    }
                    self.codex_pending_approvals
                        .insert(req_id.clone(), (raw_id.clone(), "cmd".into()));
                    events.push(AyEvent::NeedsPermission {
                        req_id,
                        tool: "Shell".into(),
                        input,
                        options: vec!["allow".into(), "deny".into()],
                    });
                }
                "item/fileChange/requestApproval" => {
                    let input = params
                        .map(|p| Value::Object(p.clone()))
                        .unwrap_or(Value::Null);
                    self.codex_pending_approvals
                        .insert(req_id.clone(), (raw_id.clone(), "file".into()));
                    events.push(AyEvent::NeedsPermission {
                        req_id,
                        tool: "FileChange".into(),
                        input,
                        options: vec!["allow".into(), "deny".into()],
                    });
                }
                "item/tool/requestUserInput" => {
                    let question = params
                        .and_then(|p| p.get("questions"))
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|q| q.get("question").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "Codex requested input".into());
                    let options: Vec<String> = params
                        .and_then(|p| p.get("questions"))
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|q| q.get("options").and_then(Value::as_array))
                        .flatten()
                        .filter_map(|o| o.get("label").and_then(Value::as_str))
                        .map(String::from)
                        .collect();
                    self.codex_pending_approvals
                        .insert(req_id.clone(), (raw_id.clone(), "input".into()));
                    events.push(AyEvent::NeedsInput {
                        req_id,
                        question,
                        options: if options.is_empty() {
                            None
                        } else {
                            Some(options)
                        },
                    });
                }
                _ => {
                    events.push(AyEvent::Meta {
                        kind: method.to_string(),
                        summary: "request".into(),
                    });
                }
            }
            return events;
        }

        // 4. Server notifications (`method` without `id`)
        match method {
            "thread/started" => {
                if let Some(tid) = params
                    .and_then(|p| p.get("thread"))
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    self.codex_thread_id = Some(tid.to_string());
                    let model = params
                        .and_then(|p| p.get("model"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    if self.record_session(tid, &model) {
                        events.push(AyEvent::Session {
                            session_id: tid.to_string(),
                            model,
                        });
                    }
                }
            }
            "turn/started" => {
                if let Some(tid) = params
                    .and_then(|p| p.get("turn"))
                    .and_then(|t| t.get("id"))
                    .and_then(Value::as_str)
                {
                    self.codex_turn_id = Some(tid.to_string());
                }
                self.ensure_turn_started(&mut events);
            }
            "item/agentMessage/delta" => {
                if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str) {
                    if !delta.is_empty() {
                        if let Some(item_id) =
                            params.and_then(|p| p.get("itemId")).and_then(Value::as_str)
                        {
                            self.codex_streamed_items.insert(item_id.to_string());
                        }
                        self.ensure_turn_started(&mut events);
                        events.push(AyEvent::Text {
                            text: delta.to_string(),
                            partial: Some(true),
                        });
                    }
                }
            }
            "item/started" | "item/completed" => {
                let completed = method == "item/completed";
                let started = method == "item/started";
                if let Some(item) = params
                    .and_then(|p| p.get("item"))
                    .and_then(Value::as_object)
                {
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                    let item_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    match item_type {
                        "userMessage" if started => {
                            let text = extract_text_content(item.get("content"));
                            if !text.is_empty() {
                                let receipt_id = item
                                    .get("clientId")
                                    .or_else(|| item.get("clientUserMessageId"))
                                    .and_then(Value::as_str)
                                    .unwrap_or(&item_id)
                                    .to_string();
                                if self.receipts.insert(receipt_id.clone()) {
                                    self.ensure_turn_started(&mut events);
                                    events.push(AyEvent::User {
                                        id: receipt_id,
                                        text,
                                    });
                                }
                            }
                        }
                        "agentMessage" if completed => {
                            // If token deltas already streamed for this item, don't duplicate its
                            // text — just terminate the partial line cleanly so a subsequent
                            // agentMessage (e.g. `commentary` followed by `final_answer`) never
                            // glues onto the same line.
                            if self.codex_streamed_items.remove(&item_id) {
                                let ends_nl = item
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .is_some_and(|t| t.ends_with('\n'));
                                if !ends_nl {
                                    events.push(AyEvent::Text {
                                        text: "\n".into(),
                                        partial: Some(true),
                                    });
                                }
                            } else if let Some(text) = item.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    self.ensure_turn_started(&mut events);
                                    events.push(AyEvent::Text {
                                        text: text.to_string(),
                                        partial: None,
                                    });
                                }
                            }
                        }
                        "commandExecution" => {
                            self.ensure_turn_started(&mut events);
                            let cmd = item.get("command").and_then(Value::as_str).unwrap_or("");
                            if started {
                                events.push(AyEvent::ToolCall {
                                    id: item_id,
                                    name: "Shell".into(),
                                    input: json!({ "command": cmd }),
                                });
                            } else if completed {
                                let exit_code =
                                    item.get("exitCode").and_then(Value::as_i64).unwrap_or(0);
                                let out = item
                                    .get("aggregatedOutput")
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
                        "fileChange" => {
                            self.ensure_turn_started(&mut events);
                            if started {
                                let changes = item
                                    .get("changes")
                                    .cloned()
                                    .unwrap_or_else(|| Value::Object(item.clone()));
                                events.push(AyEvent::ToolCall {
                                    id: item_id,
                                    name: "FileChange".into(),
                                    input: changes,
                                });
                            } else if completed {
                                let status = item
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("completed");
                                events.push(AyEvent::ToolResult {
                                    id: item_id,
                                    ok: status != "failed" && status != "declined",
                                    summary: status.to_string(),
                                });
                            }
                        }
                        "mcpToolCall" | "dynamicToolCall" => {
                            self.ensure_turn_started(&mut events);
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
                        "reasoning" if completed => {
                            let brief = item
                                .get("summary")
                                .and_then(Value::as_array)
                                .and_then(|a| a.first())
                                .and_then(Value::as_str)
                                .unwrap_or("done");
                            events.push(AyEvent::Meta {
                                kind: "reasoning".into(),
                                summary: truncate(brief, 64),
                            });
                        }
                        _ => {}
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                if let Some(u) = params
                    .and_then(|p| p.get("tokenUsage"))
                    .and_then(|t| t.get("last").or_else(|| t.get("total")))
                    .and_then(Value::as_object)
                {
                    self.codex_last_usage = Some(Usage {
                        input_tokens: u.get("inputTokens").and_then(Value::as_u64).unwrap_or(0),
                        output_tokens: u.get("outputTokens").and_then(Value::as_u64).unwrap_or(0),
                        cache_read_tokens: u.get("cachedInputTokens").and_then(Value::as_u64),
                        cache_creation_tokens: u
                            .get("cacheWriteInputTokens")
                            .and_then(Value::as_u64),
                    });
                }
            }
            "turn/completed" => {
                self.ensure_turn_started(&mut events);
                let stop_reason = params
                    .and_then(|p| p.get("turn"))
                    .and_then(|t| t.get("status"))
                    .and_then(Value::as_str)
                    .map(String::from);
                events.push(AyEvent::TurnEnd {
                    turn: self.turn,
                    cost_usd: None,
                    usage: self.codex_last_usage.take(),
                    stop_reason,
                });
                self.active = false;
                self.codex_turn_id = None;
                self.codex_streamed_items.clear();
            }
            "error" => {
                let msg = params
                    .and_then(|p| {
                        p.get("error")
                            .and_then(|e| e.get("message"))
                            .or_else(|| p.get("message"))
                    })
                    .and_then(Value::as_str)
                    .unwrap_or("Codex app-server error")
                    .to_string();
                let will_retry = params
                    .and_then(|p| p.get("willRetry"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if will_retry {
                    events.push(AyEvent::Meta {
                        kind: "retrying".into(),
                        summary: truncate(&msg, 64),
                    });
                } else {
                    events.push(AyEvent::Error {
                        message: msg,
                        fatal: false,
                    });
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if let Some(d) = params.and_then(|p| p.get("delta")).and_then(Value::as_str) {
                    let clean = d.trim();
                    if !clean.is_empty() {
                        events.push(AyEvent::Meta {
                            kind: "reasoning".into(),
                            summary: truncate(clean, 64),
                        });
                    }
                }
            }
            "item/commandExecution/outputDelta" => {
                if let Some(d) = params.and_then(|p| p.get("delta")).and_then(Value::as_str) {
                    let clean = d.lines().last().unwrap_or("").trim();
                    if !clean.is_empty() {
                        events.push(AyEvent::Meta {
                            kind: "shell_out".into(),
                            summary: truncate(clean, 64),
                        });
                    }
                }
            }
            "thread/status/changed" => {
                let status = params
                    .and_then(|p| p.get("status"))
                    .and_then(|s| s.get("type").and_then(Value::as_str).or_else(|| s.as_str()))
                    .unwrap_or("updated");
                events.push(AyEvent::Meta {
                    kind: "thread".into(),
                    summary: status.to_string(),
                });
            }
            "account/rateLimits/updated" => {
                let summary = params
                    .and_then(|p| p.get("rateLimits"))
                    .and_then(|r| r.get("planType").and_then(Value::as_str))
                    .unwrap_or("updated");
                events.push(AyEvent::Meta {
                    kind: "rate_limits".into(),
                    summary: summary.to_string(),
                });
            }
            other if !other.is_empty() => {
                let summary = params
                    .map(|p| summarize_meta_fields(p, &["status", "phase", "reason", "delta"]))
                    .unwrap_or_default();
                events.push(AyEvent::Meta {
                    kind: other.to_string(),
                    summary,
                });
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
                self.emitted_user_texts_in_turn.clear();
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

    /// Parse Google Antigravity CLI (`agy --output-format stream-json`) NDJSON events.
    fn parse_agy(&mut self, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();
        let ev = obj.get("event").and_then(Value::as_str).unwrap_or("");
        match ev {
            "init" => {
                if let Some(cid) = obj.get("conversation_id").and_then(Value::as_str) {
                    let model = obj
                        .get("init")
                        .and_then(|i| i.get("model"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    if self.record_session(cid, &model) {
                        events.push(AyEvent::Session {
                            session_id: cid.to_string(),
                            model,
                        });
                    }
                }
            }
            "step_update" => {
                if let Some(su) = obj.get("step_update").and_then(Value::as_object) {
                    let step_type = su.get("step_type").and_then(Value::as_str).unwrap_or("");
                    let state = su.get("state").and_then(Value::as_str).unwrap_or("");
                    let step_idx = su.get("step_index").and_then(Value::as_u64).unwrap_or(0);
                    match step_type {
                        "user_input" => {
                            self.ensure_turn_started(&mut events);
                        }
                        "agent_response" => {
                            if let Some(delta) = su.get("text_delta").and_then(Value::as_str) {
                                if !delta.is_empty() {
                                    self.ensure_turn_started(&mut events);
                                    self.streamed_text_this_msg = true;
                                    events.push(AyEvent::Text {
                                        text: delta.to_string(),
                                        partial: Some(true),
                                    });
                                }
                            }
                        }
                        other if !other.is_empty() => {
                            if let Some(tool_name) = su.get("tool_name").and_then(Value::as_str) {
                                self.ensure_turn_started(&mut events);
                                let id = format!("step-{step_idx}");
                                if state == "ACTIVE" || state == "RUNNING" {
                                    let input = su
                                        .get("tool_args")
                                        .or_else(|| su.get("input"))
                                        .cloned()
                                        .unwrap_or(Value::Null);
                                    events.push(AyEvent::ToolCall {
                                        id,
                                        name: tool_name.to_string(),
                                        input,
                                    });
                                } else if state == "DONE" || state == "ERROR" {
                                    let summary = su
                                        .get("output")
                                        .or_else(|| su.get("summary"))
                                        .and_then(Value::as_str)
                                        .unwrap_or(state)
                                        .to_string();
                                    events.push(AyEvent::ToolResult {
                                        id,
                                        ok: state != "ERROR",
                                        summary,
                                    });
                                }
                            } else {
                                events.push(AyEvent::Meta {
                                    kind: format!("agy:{other}"),
                                    summary: state.to_lowercase(),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "result" => {
                if let Some(res) = obj.get("result").and_then(Value::as_object) {
                    let status = res
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("SUCCESS");
                    if status == "ERROR" {
                        let msg = res
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("agy stream error")
                            .to_string();
                        events.push(AyEvent::Error {
                            message: msg,
                            fatal: false,
                        });
                    } else if !self.streamed_text_this_msg {
                        if let Some(text) = res.get("response").and_then(Value::as_str) {
                            if !text.is_empty() {
                                self.ensure_turn_started(&mut events);
                                events.push(AyEvent::Text {
                                    text: text.to_string(),
                                    partial: None,
                                });
                            }
                        }
                    }
                    let usage = res.get("usage").and_then(Value::as_object).map(|u| Usage {
                        input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                        cache_read_tokens: u.get("cache_read_tokens").and_then(Value::as_u64),
                        cache_creation_tokens: None,
                    });
                    if self.active || status != "ERROR" {
                        self.ensure_turn_started(&mut events);
                        events.push(AyEvent::TurnEnd {
                            turn: self.turn,
                            cost_usd: None,
                            usage,
                            stop_reason: Some(status.to_lowercase()),
                        });
                    }
                    self.active = false;
                    self.streamed_text_this_msg = false;
                }
            }
            _ => {}
        }
        events
    }

    fn resolve_acp_model(&self, query: &str) -> String {
        let q = query.trim().to_ascii_lowercase();
        if let Some(exact) = self
            .acp_available_models
            .iter()
            .find(|m| m.eq_ignore_ascii_case(&q))
        {
            return exact.clone();
        }
        if let Some(sub) = self
            .acp_available_models
            .iter()
            .find(|m| m.to_ascii_lowercase().contains(&q))
        {
            return sub.clone();
        }
        query.trim().to_string()
    }

    fn resolve_acp_effort_model(&self, effort: &str) -> Option<String> {
        let lvl = effort.trim().to_ascii_lowercase();
        let suffix = format!("-{lvl}");
        // Prefer keeping the current model family (e.g. `gemini-4-neon-high` -> `gemini-4-neon-low`).
        if let Some(ref cur) = self.acp_current_model {
            if let Some((prefix, _)) = cur.rsplit_once('-') {
                let candidate = format!("{prefix}-{lvl}");
                if let Some(m) = self
                    .acp_available_models
                    .iter()
                    .find(|m| m.eq_ignore_ascii_case(&candidate))
                {
                    return Some(m.clone());
                }
            }
        }
        self.acp_available_models
            .iter()
            .find(|m| m.to_ascii_lowercase().ends_with(&suffix))
            .cloned()
    }

    /// Parse Antigravity ACP (`agy acp`) JSON-RPC 2.0 messages.
    fn parse_agy_acp(&mut self, obj: &serde_json::Map<String, Value>) -> Vec<AyEvent> {
        let mut events = Vec::new();

        if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| err.to_string());
            events.push(AyEvent::Error {
                message: msg,
                fatal: self.rpc_setup_failed(obj),
            });
            // A rejected `session/prompt` gets no other response, so it ends its turn here.
            let id = obj.get("id").and_then(Value::as_u64);
            if id.is_some() && id == self.acp_active_prompt_id {
                self.acp_active_prompt_id = None;
                if self.active {
                    events.push(AyEvent::TurnEnd {
                        turn: self.turn,
                        cost_usd: None,
                        usage: None,
                        stop_reason: Some("failed".into()),
                    });
                    self.active = false;
                }
            }
            return events;
        }

        // 1. JSON-RPC responses (`id` without `method`)
        if !obj.contains_key("method") {
            if let Some(id_num) = obj.get("id").and_then(Value::as_u64) {
                if id_num == 1 && obj.contains_key("result") {
                    let cwd = self.acp_cwd.clone().unwrap_or_else(|| ".".into());
                    self.codex_outbound.push(format!(
                        "{}\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "session/new",
                            "params": { "cwd": cwd, "mcpServers": [] }
                        })
                    ));
                    return events;
                }
                if id_num == 2 {
                    if let Some(res) = obj.get("result").and_then(Value::as_object) {
                        if let Some(sid) = res.get("sessionId").and_then(Value::as_str) {
                            self.acp_session_id = Some(sid.to_string());
                            if let Some(models) = res.get("models").and_then(Value::as_object) {
                                self.acp_current_model = models
                                    .get("currentModelId")
                                    .and_then(Value::as_str)
                                    .map(String::from);
                                self.acp_available_models = models
                                    .get("availableModels")
                                    .and_then(Value::as_array)
                                    .map(|arr| {
                                        arr.iter()
                                            .filter_map(|m| {
                                                m.get("modelId")
                                                    .and_then(Value::as_str)
                                                    .map(String::from)
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                            }
                            // Apply initial --model or --effort override via session/set_model.
                            let requested_model = if let Some(m) = self.acp_initial_model.take() {
                                Some(self.resolve_acp_model(&m))
                            } else if let Some(eff) = self.acp_initial_effort.take() {
                                self.resolve_acp_effort_model(&eff)
                            } else {
                                None
                            };
                            if let Some(target_model) = requested_model {
                                if self.acp_current_model.as_deref() != Some(target_model.as_str())
                                {
                                    let rpc_id = self.next_codex_rpc_id();
                                    self.codex_outbound.push(format!(
                                        "{}\n",
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": rpc_id,
                                            "method": "session/set_model",
                                            "params": { "sessionId": sid, "modelId": target_model }
                                        })
                                    ));
                                    self.acp_current_model = Some(target_model);
                                }
                            }
                            let model = self.acp_current_model.clone();
                            if self.record_session(sid, &model) {
                                events.push(AyEvent::Session {
                                    session_id: sid.to_string(),
                                    model,
                                });
                            }
                            let queued = std::mem::take(&mut self.codex_pending_prompts);
                            for (msg_id, prompt_text) in queued {
                                let rpc_id = self.next_codex_rpc_id();
                                self.acp_active_prompt_id = Some(rpc_id);
                                self.ensure_turn_started(&mut events);
                                events.push(AyEvent::User {
                                    id: msg_id,
                                    text: prompt_text.clone(),
                                });
                                self.codex_outbound.push(format!(
                                    "{}\n",
                                    json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "method": "session/prompt",
                                        "params": {
                                            "sessionId": sid,
                                            "prompt": [{ "type": "text", "text": prompt_text }]
                                        }
                                    })
                                ));
                            }
                        }
                    }
                    return events;
                }
                if self.acp_active_prompt_id == Some(id_num) {
                    self.acp_active_prompt_id = None;
                    let res = obj.get("result").and_then(Value::as_object);
                    let usage = res
                        .and_then(|r| r.get("usage"))
                        .and_then(Value::as_object)
                        .map(|u| Usage {
                            input_tokens: u.get("inputTokens").and_then(Value::as_u64).unwrap_or(0),
                            output_tokens: u
                                .get("outputTokens")
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            cache_read_tokens: u.get("cachedReadTokens").and_then(Value::as_u64),
                            cache_creation_tokens: u
                                .get("cachedWriteTokens")
                                .and_then(Value::as_u64),
                        });
                    let stop_reason = res
                        .and_then(|r| r.get("stopReason"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    self.ensure_turn_started(&mut events);
                    events.push(AyEvent::TurnEnd {
                        turn: self.turn,
                        cost_usd: None,
                        usage,
                        stop_reason,
                    });
                    self.active = false;
                    return events;
                }
            }
            return events;
        }

        let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
        let params = obj.get("params").and_then(Value::as_object);

        // 2. Server-initiated permission requests (`id` + `method`)
        if let Some(raw_id) = obj.get("id") {
            let req_id = match raw_id {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                other => other.to_string(),
            };
            if method == "session/request_permission" {
                let tool_call = params.and_then(|p| p.get("toolCall"));
                let tool = tool_call
                    .and_then(|t| t.get("title").or_else(|| t.get("name")))
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let input = tool_call
                    .and_then(|t| t.get("rawInput"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let opts: Vec<(String, String)> = params
                    .and_then(|p| p.get("options"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|o| {
                                let oid = o.get("optionId").and_then(Value::as_str)?;
                                let kind = o
                                    .get("kind")
                                    .or_else(|| o.get("name"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                Some((oid.to_string(), kind.to_ascii_lowercase()))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                self.acp_pending_permissions
                    .insert(req_id.clone(), (raw_id.clone(), opts));
                events.push(AyEvent::NeedsPermission {
                    req_id,
                    tool,
                    input,
                    options: vec!["allow".into(), "deny".into()],
                });
            }
            return events;
        }

        // 3. Server notifications (`session/update`)
        if method == "session/update" {
            if let Some(upd) = params
                .and_then(|p| p.get("update"))
                .and_then(Value::as_object)
            {
                let su = upd
                    .get("sessionUpdate")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                match su {
                    "agent_message_chunk" => {
                        if let Some(text) = upd
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(Value::as_str)
                        {
                            if !text.is_empty() {
                                self.ensure_turn_started(&mut events);
                                events.push(AyEvent::Text {
                                    text: text.to_string(),
                                    partial: Some(true),
                                });
                            }
                        }
                    }
                    "agent_thought_chunk" => {
                        if let Some(text) = upd
                            .get("content")
                            .and_then(|c| c.get("text"))
                            .and_then(Value::as_str)
                        {
                            let clean = text.trim();
                            if !clean.is_empty() {
                                events.push(AyEvent::Meta {
                                    kind: "thinking".into(),
                                    summary: truncate(clean, 64),
                                });
                            }
                        }
                    }
                    "tool_call" => {
                        self.ensure_turn_started(&mut events);
                        let id = upd
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let name = upd
                            .get("title")
                            .or_else(|| upd.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let input = upd.get("rawInput").cloned().unwrap_or(Value::Null);
                        events.push(AyEvent::ToolCall { id, name, input });
                    }
                    "tool_call_update" => {
                        let status = upd.get("status").and_then(Value::as_str).unwrap_or("");
                        if status == "completed" || status == "failed" {
                            let id = upd
                                .get("toolCallId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let summary = upd
                                .get("rawOutput")
                                .map(|v| {
                                    v.as_str()
                                        .map(String::from)
                                        .unwrap_or_else(|| v.to_string())
                                })
                                .unwrap_or_else(|| status.to_string());
                            events.push(AyEvent::ToolResult {
                                id,
                                ok: status == "completed",
                                summary,
                            });
                        }
                    }
                    "session_info_update" => {
                        if let Some(title) = upd.get("title").and_then(Value::as_str) {
                            events.push(AyEvent::Meta {
                                kind: "session".into(),
                                summary: truncate(title, 64),
                            });
                        }
                    }
                    "usage_update" => {
                        if let Some(used) = upd.get("used").and_then(Value::as_u64) {
                            events.push(AyEvent::Meta {
                                kind: "context".into(),
                                summary: format!("{used} tok"),
                            });
                        }
                    }
                    "available_commands_update" | "config_option_update" => {}
                    other if !other.is_empty() => {
                        events.push(AyEvent::Meta {
                            kind: format!("acp:{other}"),
                            summary: summarize_meta_fields(upd, &["status", "title", "mode"]),
                        });
                    }
                    _ => {}
                }
            }
        }
        events
    }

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

        // Format compact metadata event so auxiliary JSON frames go to the
        // bounded TUI event tray rather than polluting conversation scrollback
        // or starting phantom turns.
        let kind_label = if !event_name.is_empty() {
            event_name.to_string()
        } else {
            "event".to_string()
        };
        let summary = summarize_meta_fields(obj, &["state", "status", "reason", "name", "stage"]);
        if !summary.is_empty() || !event_name.is_empty() {
            events.push(AyEvent::Meta {
                kind: kind_label,
                summary,
            });
        }
        events
    }
}

fn summarize_meta_fields(obj: &serde_json::Map<String, Value>, preferred: &[&str]) -> String {
    const NOISE_KEYS: &[&str] = &[
        "type",
        "event",
        "subtype",
        "uuid",
        "session_id",
        "sessionId",
        "command_uuid",
        "parent_tool_use_id",
        "request_id",
        "hook_id",
        "user_message_uuid",
        "user_message_uuids",
        "api_message_id",
        "timestamp",
        "ts",
    ];
    let mut parts = Vec::new();
    for &key in preferred {
        if let Some(v) = obj.get(key) {
            if let Some(s) = format_meta_value(v) {
                parts.push(s);
                if parts.len() >= 3 {
                    return parts.join(" · ");
                }
            }
        }
    }
    if !parts.is_empty() {
        return parts.join(" · ");
    }
    for (k, v) in obj {
        if NOISE_KEYS.contains(&k.as_str()) {
            continue;
        }
        if let Some(s) = format_meta_value(v) {
            parts.push(format!("{k}={s}"));
            if parts.len() >= 4 {
                break;
            }
        }
    }
    parts.join(" · ")
}

fn format_meta_value(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) if s.is_empty() => None,
        Value::String(s) => Some(truncate(s, 64)),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        other => Some(truncate(&other.to_string(), 64)),
    }
}

fn fingerprint_dialect(kind: &str, obj: &serde_json::Map<String, Value>) -> Option<StreamProtocol> {
    if kind.is_empty() {
        if let Some(ev) = obj.get("event").and_then(Value::as_str) {
            if (ev == "init" && obj.contains_key("conversation_id"))
                || (ev == "step_update" && obj.contains_key("step_update"))
                || (ev == "result"
                    && obj
                        .get("result")
                        .and_then(|r| r.get("conversation_id"))
                        .is_some())
            {
                return Some(StreamProtocol::Agy);
            }
        }
    }
    match kind {
        "system" if obj.contains_key("subtype") => Some(StreamProtocol::Claude),
        "assistant" | "control_request" | "control_response" | "stream_event"
        | "command_lifecycle" | "rate_limit_event" => Some(StreamProtocol::Claude),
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

/// Prefix of the synthetic user message Claude Code emits when a turn is interrupted
/// (`[Request interrupted by user]`, `[Request interrupted by user for tool use]`).
const CLAUDE_INTERRUPT_MARKER: &str = "[Request interrupted by user";

/// True when an `is_error` Claude result only reports a user interrupt. The turn must
/// be known to be interrupted (`terminal_reason: "aborted_*"`, or the interrupt marker
/// was seen) and carry nothing but `[ede_diagnostic]` lines: Claude emits the same
/// diagnostic for genuine failures, and those must stay errors.
fn is_claude_interrupt_result(obj: &serde_json::Map<String, Value>, marker_seen: bool) -> bool {
    let aborted = obj
        .get("terminal_reason")
        .and_then(Value::as_str)
        .is_some_and(|r| r.starts_with("aborted_"));
    let only_diagnostics = obj
        .get("errors")
        .and_then(Value::as_array)
        .is_none_or(|errs| {
            errs.iter()
                .filter_map(Value::as_str)
                .all(|e| e.starts_with("[ede_diagnostic]"))
        });
    (aborted || marker_seen) && only_diagnostics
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

    #[test]
    fn claude_lifecycle_and_rate_limit_events_emit_meta_without_phantom_turns() {
        let mut p = NdjsonParser::new(StreamProtocol::Generic);
        let q = p.parse_line(
            r#"{"type":"command_lifecycle","command_uuid":"d25f","session_id":"0b42","state":"queued","uuid":"d0bf"}"#,
        );
        assert_eq!(p.protocol(), StreamProtocol::Claude);
        assert_eq!(
            q,
            vec![AyEvent::Meta {
                kind: "command_lifecycle".into(),
                summary: "queued".into(),
            }]
        );

        let rl = p.parse_line(
            r#"{"type":"rate_limit_event","rate_limit_info":{"isUsingOverage":false,"overageDisabledReason":"org_level_disabled","overageStatus":"rejected"},"session_id":"0b42","uuid":"c6f3"}"#,
        );
        assert_eq!(
            rl,
            vec![AyEvent::Meta {
                kind: "rate_limit".into(),
                summary: "rejected · org_level_disabled".into(),
            }]
        );

        // Turn 1 ends, then command_lifecycle completed arrives — must NOT start turn 2.
        let end =
            p.parse_line(r#"{"type":"result","total_cost_usd":0.09,"stop_reason":"end_turn"}"#);
        assert!(end
            .iter()
            .any(|e| matches!(e, AyEvent::TurnEnd { turn: 1, .. })));

        let done = p.parse_line(
            r#"{"type":"command_lifecycle","command_uuid":"d25f","session_id":"0b42","state":"completed","uuid":"3d6c"}"#,
        );
        assert_eq!(
            done,
            vec![AyEvent::Meta {
                kind: "command_lifecycle".into(),
                summary: "completed".into(),
            }]
        );
    }

    #[test]
    fn claude_coalesced_queued_user_messages_and_duplicate_init_are_deduped() {
        let mut p = NdjsonParser::new(StreamProtocol::Claude);
        let init1 = p.parse_line(
            r#"{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-opus-5-5"}"#,
        );
        assert_eq!(init1.len(), 1);

        // First queued message replayed alone
        let u1 = p.parse_line(
            r#"{"type":"user","uuid":"u1","isReplay":true,"message":{"role":"user","content":"and see if u can mid task respond me"}}"#,
        );
        assert!(u1.iter().any(|e| matches!(
            e,
            AyEvent::User { id, text } if id == "u1" && text == "and see if u can mid task respond me"
        )));

        // Repeated system:init with same session_id + model is suppressed
        let init2 = p.parse_line(
            r#"{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-opus-5-5"}"#,
        );
        assert!(init2.is_empty());

        // Second queued message arrives with Claude's concatenated "msg1\nmsg2" content —
        // only the new suffix should be emitted (keeping id = "u2" for receipt matching).
        let u2 = p.parse_line(
            r#"{"type":"user","uuid":"u2","isReplay":true,"message":{"role":"user","content":"and see if u can mid task respond me\noh seems its queued..."}}"#,
        );
        assert_eq!(
            u2,
            vec![AyEvent::User {
                id: "u2".into(),
                text: "oh seems its queued...".into(),
            }]
        );

        // system:thinking_tokens formats cleanly without user_message_uuid noise
        let th = p.parse_line(
            r#"{"type":"system","subtype":"thinking_tokens","estimated_tokens":249,"estimated_tokens_delta":199,"user_message_uuid":"u2"}"#,
        );
        assert_eq!(
            th,
            vec![AyEvent::Meta {
                kind: "thinking".into(),
                summary: "249 tok (+199)".into(),
            }]
        );
    }

    #[test]
    fn codex_app_server_handshake_streams_deltas_steers_and_approves() {
        let mut p = NdjsonParser::new(StreamProtocol::CodexAppServer);
        let init_wire = p.start_codex_app_server(
            "/tmp/repo".into(),
            Some("gpt-5.4".into()),
            None,
            true,
            Some("reply hello".into()),
        );
        assert!(init_wire.contains("\"method\":\"initialize\""));

        // 1. initialize response -> queues initialized + thread/start
        let evs = p.parse_line(r#"{"id":1,"result":{"userAgent":"codex"}}"#);
        assert!(evs.is_empty());
        let out = p.take_outbound_messages();
        assert_eq!(out.len(), 2);
        assert!(out[0].contains("\"method\":\"initialized\""));
        assert!(out[1].contains("\"method\":\"thread/start\""));
        assert!(out[1].contains("\"approvalPolicy\":\"never\""));
        assert!(out[1].contains("\"model\":\"gpt-5.4\""));

        // 2. thread/start response -> emits Session + queues initial turn/start
        let evs =
            p.parse_line(r#"{"id":2,"result":{"thread":{"id":"th-rpc-1"},"model":"gpt-5.4"}}"#);
        assert!(matches!(
            &evs[0],
            AyEvent::Session { session_id, model } if session_id == "th-rpc-1" && model.as_deref() == Some("gpt-5.4")
        ));
        let out = p.take_outbound_messages();
        assert_eq!(out.len(), 1);
        assert!(out[0].contains("\"method\":\"turn/start\""));
        assert!(out[0].contains("reply hello"));

        // 3. turn/started + streaming deltas -> partial Text, and item/completed does NOT duplicate
        let _ = p.parse_line(
            r#"{"method":"turn/started","params":{"threadId":"th-rpc-1","turn":{"id":"turn-1"}}}"#,
        );
        let d1 = p.parse_line(r#"{"method":"item/agentMessage/delta","params":{"threadId":"th-rpc-1","turnId":"turn-1","itemId":"m1","delta":"Hel"}}"#);
        assert!(d1
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "Hel")));
        let d2 = p.parse_line(r#"{"method":"item/agentMessage/delta","params":{"threadId":"th-rpc-1","turnId":"turn-1","itemId":"m1","delta":"lo!"}}"#);
        assert!(d2
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "lo!")));

        // Mid-turn user message uses turn/steer!
        let (_id, steer_wire) = p.encode_user_msg("make it shorter", None);
        assert!(steer_wire.contains("\"method\":\"turn/steer\""));
        assert!(steer_wire.contains("\"expectedTurnId\":\"turn-1\""));

        // Final item/completed does not re-emit "Hello!" (only flushes a newline if missing)
        let done_item = p.parse_line(r#"{"method":"item/completed","params":{"threadId":"th-rpc-1","turnId":"turn-1","item":{"id":"m1","type":"agentMessage","text":"Hello!"}}}"#);
        assert!(!done_item
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, .. } if text.contains("Hello"))));
        assert!(done_item
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "\n")));

        // Approval request -> NeedsPermission -> encode_answer returns JSON-RPC accept
        let appr = p.parse_line(r#"{"id":77,"method":"item/commandExecution/requestApproval","params":{"command":"ls -la","itemId":"c1","threadId":"th-rpc-1","turnId":"turn-1"}}"#);
        assert!(
            matches!(&appr[0], AyEvent::NeedsPermission { req_id, tool, .. } if req_id == "77" && tool == "Shell")
        );
        let ans = p.encode_answer("77", "allow").unwrap();
        let v: Value = serde_json::from_str(ans.trim()).unwrap();
        assert_eq!(v["id"], 77);
        assert_eq!(v["result"]["decision"], "accept");

        // Token usage + turn/completed -> TurnEnd with usage
        let _ = p.parse_line(r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"th-rpc-1","turnId":"turn-1","tokenUsage":{"last":{"inputTokens":120,"outputTokens":15,"cachedInputTokens":50,"cacheWriteInputTokens":0,"reasoningOutputTokens":0,"totalTokens":135},"total":{"inputTokens":120,"outputTokens":15,"cachedInputTokens":50,"cacheWriteInputTokens":0,"reasoningOutputTokens":0,"totalTokens":135}}}}"#);
        let end = p.parse_line(r#"{"method":"turn/completed","params":{"threadId":"th-rpc-1","turn":{"id":"turn-1","status":"completed"}}}"#);
        assert!(end.iter().any(|e| matches!(
            e,
            AyEvent::TurnEnd {
                usage: Some(Usage {
                    input_tokens: 120,
                    output_tokens: 15,
                    ..
                }),
                ..
            }
        )));

        // /model and /effort overrides apply on the next turn/start
        let (w_m, _) = p.apply_set_model("gpt-6.3-astra");
        assert!(w_m.is_none());
        let (w_e, _) = p.apply_set_effort("high");
        assert!(w_e.is_none());
        let (_id, next_turn) = p.encode_user_msg("next question", None);
        assert!(next_turn.contains("\"model\":\"gpt-6.3-astra\""));
        assert!(next_turn.contains("\"effort\":\"high\""));
    }

    #[test]
    fn parses_agy_stream_json_and_encodes_user_event() {
        let mut p = NdjsonParser::new(StreamProtocol::Generic);
        let init = p.parse_line(
            r#"{"event":"init","conversation_id":"conv-1","init":{"cwd":"/tmp","permission_mode":"request-review"}}"#,
        );
        assert_eq!(p.protocol(), StreamProtocol::Agy);
        assert!(matches!(&init[0], AyEvent::Session { session_id, .. } if session_id == "conv-1"));

        let d1 = p.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hi "}}"#,
        );
        assert!(d1
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "Hi ")));

        let res = p.parse_line(
            r#"{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"Hi there","usage":{"input_tokens":100,"output_tokens":12,"cache_read_tokens":50}}}"#,
        );
        assert!(!res.iter().any(|e| matches!(e, AyEvent::Text { .. })));
        assert!(res.iter().any(|e| matches!(
            e,
            AyEvent::TurnEnd {
                usage: Some(Usage {
                    input_tokens: 100,
                    output_tokens: 12,
                    ..
                }),
                ..
            }
        )));

        let (_id, wire) = p.encode_user_msg("follow up", None);
        let v: Value = serde_json::from_str(wire.trim()).unwrap();
        assert_eq!(v["event"], "user");
        assert_eq!(v["message"]["content"], "follow up");
    }

    #[test]
    fn agy_acp_handshake_streams_cancels_and_switches_effort() {
        let mut p = NdjsonParser::new(StreamProtocol::AgyAcp);
        let init = p.start_agy_acp(
            "/tmp/repo".into(),
            None,
            Some("low".into()),
            Some("write a poem".into()),
        );
        assert!(init.contains("\"method\":\"initialize\""));

        let _ = p.parse_line(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#);
        let out1 = p.take_outbound_messages();
        assert_eq!(out1.len(), 1);
        assert!(out1[0].contains("\"method\":\"session/new\""));

        let evs = p.parse_line(
            r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-acp-1","models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high"},{"modelId":"gemini-4-neon-low"}]}}}"#,
        );
        assert!(evs.iter().any(|e| matches!(
            e,
            AyEvent::Session { session_id, model } if session_id == "s-acp-1" && model.as_deref() == Some("gemini-4-neon-low")
        )));
        let out2 = p.take_outbound_messages();
        assert_eq!(out2.len(), 2);
        assert!(out2[0].contains("\"method\":\"session/set_model\""));
        assert!(out2[0].contains("gemini-4-neon-low"));
        assert!(out2[1].contains("\"method\":\"session/prompt\""));
        assert!(p.is_active());

        // Live streaming chunk
        let ch = p.parse_line(
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-acp-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"River "}}}}"#,
        );
        assert!(ch
            .iter()
            .any(|e| matches!(e, AyEvent::Text { text, partial: Some(true) } if text == "River ")));

        // Cancel returns ACP session/cancel notification
        let cancel = p.encode_interrupt_msg().unwrap();
        assert!(cancel.contains("\"method\":\"session/cancel\""));
        assert!(cancel.contains("s-acp-1"));

        // Prompt response ends turn
        let end = p.parse_line(
            r#"{"jsonrpc":"2.0","id":11,"result":{"stopReason":"cancelled","usage":{"inputTokens":100,"outputTokens":20}}}"#,
        );
        assert!(end.iter().any(|e| matches!(
            e,
            AyEvent::TurnEnd {
                stop_reason: Some(ref r),
                ..
            } if r == "cancelled"
        )));
        assert!(!p.is_active());
    }

    const INTERRUPT_DIAGNOSTIC: &str =
        "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null";

    fn claude_error_result(terminal_reason: Option<&str>, errors: &[&str]) -> String {
        let mut v = json!({
            "type": "result",
            "subtype": "error_during_execution",
            "is_error": true,
            "stop_reason": null,
            "total_cost_usd": 0,
            "errors": errors,
        });
        if let Some(r) = terminal_reason {
            v["terminal_reason"] = json!(r);
        }
        v.to_string()
    }

    #[test]
    fn claude_interrupt_diagnostic_is_meta_not_error() {
        let expected = AyEvent::Meta {
            kind: "interrupt".into(),
            summary: INTERRUPT_DIAGNOSTIC.into(),
        };

        // Current Claude Code flags the interrupt with `terminal_reason`.
        let mut p = NdjsonParser::new(StreamProtocol::Claude);
        let evs = p.parse_line(&claude_error_result(
            Some("aborted_streaming"),
            &[INTERRUPT_DIAGNOSTIC],
        ));
        assert!(evs
            .iter()
            .any(|e| matches!(e, AyEvent::TurnEnd { turn: 1, .. })));
        assert_eq!(evs.last(), Some(&expected));
        assert!(!evs.iter().any(|e| matches!(e, AyEvent::Error { .. })));
        // An interrupted session is ready for input, not stuck.
        let snap = crate::stream::state::snapshot_from_events(&evs);
        assert_eq!(snap.state, "idle");

        // Without `terminal_reason`, the synthetic interrupt message identifies it.
        let mut p = NdjsonParser::new(StreamProtocol::Claude);
        let _ = p.parse_line(
            r#"{"type":"user","uuid":"u1","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#,
        );
        let evs = p.parse_line(&claude_error_result(None, &[INTERRUPT_DIAGNOSTIC]));
        assert_eq!(evs.last(), Some(&expected));

        // The interrupt only covers its own turn.
        let evs = p.parse_line(&claude_error_result(None, &[INTERRUPT_DIAGNOSTIC]));
        assert!(matches!(evs.last(), Some(AyEvent::Error { .. })));
    }

    #[test]
    fn claude_genuine_failures_stay_errors() {
        for (reason, errors) in [
            // Same diagnostic, but nothing says the user interrupted.
            (None, vec![INTERRUPT_DIAGNOSTIC]),
            (Some("completed"), vec![INTERRUPT_DIAGNOSTIC]),
            // Interrupted, but a real error came with it.
            (
                Some("aborted_streaming"),
                vec![INTERRUPT_DIAGNOSTIC, "API Error: 500"],
            ),
        ] {
            let mut p = NdjsonParser::new(StreamProtocol::Claude);
            let evs = p.parse_line(&claude_error_result(reason, &errors));
            assert!(
                matches!(evs.last(), Some(AyEvent::Error { message, .. }) if *message == errors.join("\n")),
                "{reason:?} {errors:?} -> {evs:?}"
            );
        }
    }

    /// An `agy acp` parser past its handshake with one prompt (rpc id 10) in flight.
    fn acp_parser_mid_turn() -> NdjsonParser {
        let mut p = NdjsonParser::new(StreamProtocol::AgyAcp);
        let _ = p.start_agy_acp("/repo/alpha".into(), None, None, Some("first".into()));
        let _ = p.parse_line(r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}"#);
        let _ = p.parse_line(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        let _ = p.take_outbound_messages();
        assert!(p.is_active());
        p
    }

    #[test]
    fn agy_echo_opens_turn_before_user_message() {
        // agy acp: steered message flushed after the cancelled turn ends.
        let mut p = acp_parser_mid_turn();
        let _ = p.parse_line(r#"{"jsonrpc":"2.0","id":10,"result":{"stopReason":"cancelled"}}"#);
        let (evs, wire) = p.encode_user_msg_with_echo("second", Some("u2"));
        assert!(wire.contains("\"method\":\"session/prompt\""));
        assert!(matches!(
            &evs[..],
            [AyEvent::TurnStart { turn: 2, .. }, AyEvent::User { id, text }] if id == "u2" && text == "second"
        ));
        // The reply joins the turn already opened.
        let reply = p.parse_line(
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}}}"#,
        );
        assert!(matches!(&reply[..], [AyEvent::Text { .. }]));
        // Mid-turn, the echo stays in the running turn.
        let (evs, _) = p.encode_user_msg_with_echo("third", None);
        assert!(matches!(&evs[..], [AyEvent::User { .. }]));

        // agy stream-json: same order, and its `user_input` step opens no second turn.
        let mut p = NdjsonParser::new(StreamProtocol::Agy);
        let (evs, _) = p.encode_user_msg_with_echo("hello", None);
        assert!(matches!(
            &evs[..],
            [AyEvent::TurnStart { turn: 1, .. }, AyEvent::User { .. }]
        ));
        let step = p.parse_line(
            r#"{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}"#,
        );
        assert!(step.is_empty());

        // Claude replays user messages itself, so nothing is echoed locally.
        let mut p = NdjsonParser::new(StreamProtocol::Claude);
        let (evs, wire) = p.encode_user_msg_with_echo("hello", None);
        assert!(evs.is_empty() && !wire.is_empty());
    }

    #[test]
    fn agy_acp_message_queued_behind_handshake_is_echoed_once() {
        let mut p = NdjsonParser::new(StreamProtocol::AgyAcp);
        let _ = p.start_agy_acp("/repo/alpha".into(), None, None, None);
        let (evs, wire) = p.encode_user_msg_with_echo("early", Some("u1"));
        assert!(evs.is_empty() && wire.is_empty());
        let _ = p.parse_line(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#);
        let evs = p.parse_line(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        assert!(matches!(
            &evs[..],
            [AyEvent::Session { .. }, AyEvent::TurnStart { turn: 1, .. }, AyEvent::User { id, .. }] if id == "u1"
        ));
    }

    #[test]
    fn agy_acp_rejected_prompt_ends_its_turn() {
        let mut p = acp_parser_mid_turn();
        // An unrelated failed request leaves the turn running.
        let evs = p.parse_line(r#"{"jsonrpc":"2.0","id":99,"error":{"message":"bad model"}}"#);
        assert!(matches!(&evs[..], [AyEvent::Error { .. }]));
        assert!(p.is_active());

        let evs = p.parse_line(r#"{"jsonrpc":"2.0","id":10,"error":{"message":"quota"}}"#);
        assert!(matches!(
            &evs[..],
            [AyEvent::Error { message, .. }, AyEvent::TurnEnd { turn: 1, .. }] if message == "quota"
        ));
        assert!(!p.is_active());
    }

    #[test]
    fn rpc_error_before_first_turn_is_fatal() {
        let err = r#"{"jsonrpc":"2.0","id":2,"error":{"message":"not signed in"}}"#;
        for protocol in [StreamProtocol::AgyAcp, StreamProtocol::CodexAppServer] {
            let mut p = NdjsonParser::new(protocol);
            let evs = p.parse_line(err);
            assert!(
                matches!(&evs[..], [AyEvent::Error { fatal: true, .. }]),
                "{protocol:?} -> {evs:?}"
            );
        }
        // Once a turn is running, a failed request does not end the session.
        let evs = acp_parser_mid_turn().parse_line(err);
        assert!(matches!(&evs[..], [AyEvent::Error { fatal: false, .. }]));
    }
}
