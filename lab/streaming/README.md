# `agent-yes` NDJSON Streaming Lab

Rust-first, human-interactive streaming mode for AI coding harnesses.

## Supported Harnesses (`ay --stream <cli>`)

| CLI | Wire Protocol | Token Streaming | Mid-Turn Steer | Interactive Approvals | Runtime `/model` & `/effort` |
| --- | --- | --- | --- | --- | --- |
| `claude` / `glm` | `stream-json` + `--include-partial-messages` | Live (`text_delta`) | Interrupt → steer on `TurnEnd` | `[y]` / `[n]` (`stdio`) | `/model` (`control_request`), `/effort` |
| `codex` / `codex-ds` | `codex app-server` (JSON-RPC 2.0) | Live (`item/agentMessage/delta`) | Native `turn/steer` (~15ms) | `[y]` / `[n]` (`accept`/`decline`) | `/model` & `/effort` (next `turn/start`) |
| `agy` | `agy acp` (Agent Client Protocol JSON-RPC) | Live (`agent_message_chunk`) | `session/cancel` (~20ms) → steer | `[y]` / `[n]` (`request_permission`) | `/model` & `/effort` (`session/set_model`) |
| `opencode`, `pi`, `gemini`, custom | Native NDJSON / first-line auto-sniff / `.wasm` (`wasmi`) | Live when emitted | Native where supported | Where supported | Launch flags |

Explicit native flags (`ay claude -p --output-format stream-json …`, `ay codex exec --json …`, `ay agy --output-format stream-json …`) are also auto-detected without `--stream`.

## Interactive Stream TUI Controls

- **Enter (idle):** send message to the agent.
- **Enter (mid-turn):** **always steer** — redirects the agent immediately mid-response without waiting for the current generation to finish.
- **Esc:** clear composer draft, or interrupt active turn when composer is empty.
- **Ctrl+O:** cycle bounded auxiliary event tray limit (`3 → 8 → hidden → 3`; default override via `AGENT_YES_TUI_EVENTS_LIMIT=N`).
- **Ctrl+R:** toggle dimmed raw NDJSON lines.
- **Ctrl+C ×2 / Ctrl+D:** exit cleanly, preserving native terminal scrollback.

### Built-in Slash Commands

- `/model <name>` — switch model live (Codex, Claude, AGY ACP)
- `/effort <none|low|medium|high|xhigh|max>` — adjust reasoning effort
- `/events [n|off]` — set or cycle the bounded event tray row limit
- `/raw` — toggle raw NDJSON wire output
- `/help` — show commands and hotkeys

## Running the Live Mid-Turn Steer Demo

[`demo.sh`](./demo.sh) prints help by default — pass the target harness as the first argument:

```bash
./lab/streaming/demo.sh           # show help
./lab/streaming/demo.sh claude    # Claude live stream + mid-turn steer on [MID]
./lab/streaming/demo.sh codex     # Codex app-server live stream + native turn/steer on [MID]
./lab/streaming/demo.sh agy       # AGY ACP live stream + session/cancel steer on [MID]
```

### How mid-turn timing works

Instead of guessing with a fixed sleep timer (which fires too early during thinking or too late after completion), `demo.sh` asks the model to emit an explicit `[MID]` marker between stanza 2 and stanza 3 of a 4-stanza poem. The wrapper strips TUI chrome and user-prompt lines, watches the accumulated streamed assistant text (handling markers split across token chunks like `"[M"` + `"ID]"`), and fires the steer message the instant `[MID]` lands in the live stream — then hands interactive keyboard control back to you.
