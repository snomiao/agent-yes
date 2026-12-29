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
- **Enter (mid-turn):** **tool-aware steer** — redirects the agent immediately while streaming text/thinking (`open_tools == 0`); on Codex uses native `turn/steer` even during tools, while on Claude/AGY avoids killing an active foreground bash/tool command (`Esc` still kills it anytime).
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

## Empirical Comparison: Mid-Turn Steer Behavior (`claude` vs `agy` vs `codex`)

Observed side-by-side on `agent-yes v1.342.0` running `./lab/streaming/demo.sh <harness>` with identical prompt (`Write a 4-stanza poem about streams. Put the exact marker [MID] on its own line between stanza 2 and stanza 3.`) and mid-turn steer (`answer me in mid turn for 1+2, then continue briefly`):

| Aspect | Claude (`claude-opus-5-5`, `stream-json`) | AGY (`gemini-4-neon-low`, `agy acp`) | Codex (`gpt-6.3-astra`, `codex app-server`) |
| --- | --- | --- | --- |
| **Cut-off point after `[MID]`** | `"Beneath the will"` | `"Through open meadows… It carries clouds"` | `"Where little"` |
| **Turn model on steer** | Ends turn 1 → starts turn 2 | Ends turn 1 → starts turn 2 | Stays inside **turn 1** (no idle gap) |
| **Remembers aborted partial text?** | **Yes** — resumed mid-word at `"Beneath the willows, slow and wide"` (stanzas 3–4 only, no repeat) | **No** — `session/cancel` drops aborted partial output; restarted from stanza 1, re-emitted `[MID]`, then answered `1 + 2 = 3.` + stanzas 3–4 | **No** — `turn/steer` drops unfinalized `agentMessage`; answered `1 + 2 = 3.` immediately, then wrote a fresh 4-stanza poem from stanza 1 |
| **Immediate answer ordering** | Answered `1 + 2 = 3.` first, then stanzas 3–4 | Re-wrote stanzas 1–2 + `[MID]` first, then `1 + 2 = 3.` + stanzas 3–4 | Answered `1 + 2 = 3.` first, then fresh 4-stanza poem |
| **Interrupted turn usage** | Reported `$0.0000 · 0 in / 0 out` on interrupted turn 1 (`$0.0097 · 4 in / 195 out` on turn 2) | Accurately reported `12.7k in / 132 out` on cancelled turn 1 (`12.8k in / 279 out` on turn 2) | Single combined `turn/completed` summary (`16.5k in / 87 out`) |
| **Wire / UI artifacts** | Emits synthetic `you › [Request interrupted by user]`; its `[ede_diagnostic] …` interrupt result goes to the bounded meta tray (no error banner) | Clean (no error banner); `── turn 2 ──` prints before the local `you › …` | Cleanest single-turn trace (zero error lines, no turn split) |

### Key Takeaways

1. **Claude Code is the only harness that retains aborted partial text in context on interrupt.** Because Claude commits the streamed prefix plus `[Request interrupted by user]` into conversation history before turn 2, it knew it had been cut off mid-word at `"Beneath the will"` and seamlessly continued with `"Beneath the willows, slow and wide"` for stanzas 3–4 without repeating stanzas 1–2.
2. **Codex `app-server` (`turn/steer`) gives the cleanest single-turn UX, at the cost of dropping unfinalized prose.** It aborts the in-flight Responses API stream without emitting `item/completed`, injects the steered `userMessage` into the same `turnId`, and answers `1 + 2 = 3.` immediately — but restarts the poem because stanzas 1–2 were never finalized into thread history.
3. **AGY `acp` (`session/cancel`) cancels cleanly (~20ms) with accurate token accounting, but also drops unfinalized prose.** Unlike `agy`'s built-in TUI `Alt+M` (which does step-boundary `send-immediately` without cancelling), ACP currently only exposes `session/cancel`, so turn 2 sees both user prompts without the cancelled turn 1 draft.
4. **Polish items surfaced by this run (resolved):**
   - Claude's `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null` interrupt diagnostic is now an `AyEvent::Meta` in the bounded tray instead of a red `✗ error:` line, so an interrupted session reads as idle rather than stuck. The same diagnostic without an interrupt, or alongside another error, still shows as an error.
   - `── turn N ──` is now emitted before the locally echoed `you › …` line on `agy` and `agy acp`, for steered and follow-up messages alike.
