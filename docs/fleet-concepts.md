# Fleet Concepts, Naming, and Shorthand Conventions

`agent-yes` (`ay`) drives multiple agent harnesses (`claude`, `codex`, `agy`, `opencode`, `qwen`, and others) as independent processes. Because a single operator can mix in-harness subagents, detached `ay` sessions, Git worktrees, declarative fleets, P2P swarms, and host daemons, clear shared vocabulary prevents confusion between humans and agents.

This guide defines the canonical names for **execution shapes**, **fleet roles**, **human-to-agent shorthand**, and **when to pick each shape**, followed by an RFC for reusable `ay alias` presets.

---

## 1. Execution Shapes (How an Agent Runs)

| Name | Short Handle | What It Is | How It Launches / Connects | Isolation & Lifetime |
| --- | --- | --- | --- | --- |
| **In-Harness Subagent** | `sub` | A child agent spawned inside the parent harness's own tool loop (e.g. Claude's Agent tool or `agy`'s `invoke_subagent`). | Parent harness tool call | Ephemeral; shares the parent's runtime; dies with the parent; returns directly into the parent turn. |
| **Detached Peer** (or **Lane**) | `peer` / `lane` | A standalone `ay <cli>` wrapper process with its own PTY, `agent_id`, PID, FIFO, and `.raw.log`. | `ay <cli> -- "<task>"` (auto-detaches when run from another agent, or `ay --detach`) | Independent process (`setsid`); survives parent restarts; inspectable and steerable via `ay ls` / `tail` / `send` / `attach`. |
| **Worktree Agent** | `wt` | A Detached Peer running in its own managed Git worktree and branch (`.agent-yes/.worktrees/<name>`). | `ay --worktree=<name> <cli> -- "<task>"` | Full branch + working-tree isolation; safe for parallel edits on the same repository. See [docs/worktrees.md](worktrees.md). |
| **Fleet** | `fleet` | A declarative team of named roles defined in `fleet.yaml` with explicit `routes`, `reports_to`, and `spawns`. | `ay fleet up` / `ay fleet spawn <role>` | Managed roster (`resident` or `on-demand`) across local and remote hosts. See [docs/fleet.md](fleet.md). |
| **Swarm** | `swarm` | A parallel multi-agent fan-out for sharded work, or an experimental libp2p peer-to-peer mesh with coordinator election. | Multi-lane fan-out or `ay --swarm <topic>` | Dynamic/elastic; peers discover each other and claim or shard tasks. See [docs/swarm.md](swarm.md). |
| **Room** | `room` | A multi-host WebRTC sharing group that exposes several machines' agents in one web console and address space. | `ay share new webrtc` / `ay share join` | Cross-machine transport; hosts addressed as `<alias>:<member>` in `ay ls --hosts` and `ay send`. |

> **Rule of thumb:** A **Harness** is the underlying AI CLI (`claude`, `codex`, `agy`). A **Peer / Lane** is one running `ay <harness>` process. A **Worktree Agent** is a lane with its own Git branch. A **Fleet** is a named, declarative roster of roles. A **Swarm** is an elastic parallel fan-out or P2P mesh. A **Room** is the multi-host transport connecting machines.

---

## 2. Fleet Roles (What an Agent Does)

| Role | Short Handle | Responsibility | Typical Lifecycle |
| --- | --- | --- | --- |
| **Lead** (Coordinator) | `lead` | Clarifies intent, owns the plan, delegates execution to Workers/Subagents, reviews outcomes, and keeps its own loop responsive for the operator. | `resident` |
| **Worker** (Builder) | `worker` / `builder` | Executes a scoped coding, research, or operational task in its own lane or worktree and reports back via `ay send` / `ay result`. | `resident` or `on-demand` |
| **Reviewer** (Verifier) | `reviewer` | Independently audits diffs, runs verification commands, or validates gated `ay todo` transitions (never the same agent that authored the change). | `on-demand` |
| **Relay** (Bridge / Monitor) | `relay` / `monitor` | Lightweight observer or pipe that forwards external events, chat messages, or state edges to a Lead/Worker without doing coding work (`ay notify watch`, `ay ls --watch`, `ay ch sync`, `... \| ay send --stdin --lines`). | Background / continuous |
| **Daemon** | `daemon` | Host-level infrastructure service that never writes code and never owns agent processes: `ay serve` (web/remote observer), `ay notifyd` (state-transition inbox), `ay schedules daemon` (cron reminders). | Host-wide service |

### Communication & Reporting Primitives

- **Init & reporting loop (`<ay-init-msg>`)**: Detached children spawned by a parent agent receive their parent's `agent_id` and reply command (`ay send <parent-id> "..."`). If a child forgets or crashes, its wrapper pushes an `<ay-report>` on `finished`, `stuck`, or `exited`. See [docs/subagent-init-and-report.md](subagent-init-and-report.md).
- **Pull inbox (`ay notify watch` / `ay notifyd`)**: A parent orchestrator can subscribe to `needs_input`, `idle`, and `exited` transitions for all its children with a durable cursor. See [docs/subagent-notify.md](subagent-notify.md).
- **Structured completion (`ay result`)**: A worker deposits a JSON completion envelope (`ay result set '{...}'`); the parent pulls it with `ay result <keyword> [--wait]`. See [docs/orchestrator-observability.md](orchestrator-observability.md).
- **Shared task board (`ay todo` / `ay ask`)**: Repo-wide task and question tracking in `<repo>/.agent-yes/todos.jsonl`, shared across all worktrees of the same repository.

---

## 3. Human-to-Agent Shorthand Conventions

Operators often want a one-word cue to tell an agent **how** to run a task without writing a paragraph of orchestration instructions. The prefixes below are designed to work for both **experienced agents** (that have loaded `SKILL.md`) and **fresh agents** (because every prefix is plain, self-explanatory English).

| Prefix | Plain Meaning | Target Shape | Expected Agent Behavior |
| --- | --- | --- | --- |
| `sub:` (or `subagent:`) | Quick in-harness child | **In-Harness Subagent** | Delegate to a built-in harness subagent for a fast, self-contained lookup, read, or isolated check; summarize the result in-thread. |
| `bg:` (or `peer:` / `lane:`) | Detached background `ay` agent | **Detached Peer** | Launch an independent `ay <cli> -- "<task>"` process, return immediately with its `agent_id`/PID, and let it report back via `ay send`. |
| `wt:` (or `worktree:`) | Isolated Git worktree agent | **Worktree Agent** | Launch `ay --worktree=<branch> <cli> -- "<task>"` on its own branch so concurrent edits cannot collide. |
| `lead:` | Coordinate, do not block | **Lead** | Break the request into scoped tasks, delegate execution to workers/subagents, and keep the main loop free for follow-ups. |
| `delegate:` | Hand off (pick best shape) | **Lead → Sub / Peer / WT** | Do not execute inline: pick `sub:` for quick read-only checks, `wt:` for code edits, or `bg:` for cross-harness/long-running tasks. |
| `review:` | Independent verification | **Reviewer** | Hand the diff, PR, or task to a separate agent (different lane or harness) for independent review and verification. |
| `swarm:` | Parallel sharded fan-out | **Swarm** | Split the work into independent slices across parallel workers (separate worktrees or `--swarm`) and aggregate the results. |
| `relay:` (or `watch:`) | Monitor or bridge events | **Relay / Monitor** | Start a lightweight watcher or pipe (`ay notify watch`, `ay ls --watch`, `... \| ay send --stdin --lines`) rather than a full coding agent. |

### Examples

```text
sub: find every place where pids.jsonl is written
wt: fix the flaky parser test and open a PR
bg: codex — audit the auth middleware for race conditions
lead: split the migration into 3 independent PRs and coordinate workers
delegate: benchmark startup latency before and after this patch
review: check PR #42 for regressions and missing edge cases
swarm: update error handling across packages a, b, and c in parallel
relay: watch GitHub events on acme/app and forward failures to this lane
```

---

## 4. Decision Guide: Which Shape to Choose?

| Criterion | In-Harness Subagent (`sub:`) | Detached Peer (`bg:`) | Worktree Agent (`wt:`) | Fleet (`ay fleet`) | Swarm (`swarm:`) |
| --- | --- | --- | --- | --- | --- |
| **Typical duration** | Seconds to a few minutes | Minutes to hours | Minutes to hours | Continuous / multi-day | Minutes to hours (batch) |
| **Edits code in parallel?** | Risky on shared cwd | Only if cwd is separate | **Yes** (isolated branch) | Yes (`worktree: auto` / `fork`) | Yes (one worktree per slice) |
| **Cross-harness (e.g. `claude` → `codex`)?** | No (same harness) | **Yes** | **Yes** | **Yes** | **Yes** |
| **Survives parent restart / compaction?** | No | **Yes** | **Yes** | **Yes** | **Yes** |
| **Independently inspectable (`ay tail`/`attach`)?** | No | **Yes** | **Yes** | **Yes** | **Yes** |
| **Multi-host placement?** | No | Via `ay remote` / Room | Via `ay remote` / Room | **Yes** (declarative `hosts:`) | **Yes** (P2P `--swarm`) |
| **Setup overhead** | Zero | Minimal (one command) | Low (auto worktree) | Medium (`fleet.yaml`) | Low–Medium |

### Quick Selection Rules

1. **Read-only research, quick lookup, or small draft in the same harness?** → **In-Harness Subagent (`sub:`)**.
2. **Code edits, builds, or tests in the same repo while you keep working?** → **Worktree Agent (`wt:`)** (`ay --worktree=<name> <cli> -- "..."`).
3. **Long-running job, cross-harness delegation, or a separate repo/directory?** → **Detached Peer (`bg:`)** (`ay <cli> -- "..."`).
4. **Recurring team with stable roles (`lead`, `builder`, `reviewer`), explicit routes, or multi-host topology?** → **Fleet (`ay fleet`)**.
5. **N parallel sharded slices (fan-out/fan-in) or ad-hoc P2P multi-machine discovery?** → **Swarm (`swarm:`)**.

---

## 5. RFC: `ay alias` — Reusable Harness, Model, and Profile Presets

> **Status:** Design / RFC (not yet implemented). Tracked for a dedicated implementation PR.

### Motivation

Operators frequently reuse specific combinations of **harness CLI + model + flags + account/profile** across tasks and repositories—for example, a fast coordinator preset, a high-effort reviewer preset, or a work-account profile. Today, users must either retype long CLI flags on every launch or maintain a full `fleet.yaml` even for one-off spawns.

`ay alias` provides lightweight, reusable command presets that compose naturally with `ay <alias>`, `ay --worktree`, and `fleet.yaml`.

### Proposed CLI

```bash
# Define or update an alias
ay alias set lead "agy --model gemini-4-neon-medium"
ay alias set builder "codex --model gpt-5.4"
ay alias set reviewer "claude --model opus --effort high"
ay alias set work-claude "claude --model sonnet" --profile work

# Inspect and remove aliases
ay alias ls [--json]
ay alias show lead
ay alias rm lead

# Invoke an alias like a harness (extra args and prompt pass through)
ay lead -- "break down issue #42 into parallel worktrees"
ay --worktree=auth builder -- "implement token refresh"
```

### Configuration & Storage

- **User scope (default):** `$AGENT_YES_HOME/aliases.yaml`
- **Project scope (`--project`):** `.agent-yes/aliases.yaml` (intended for non-secret team presets; user scope overrides or merges explicitly)

Example schema:

```yaml
version: 1
aliases:
  lead:
    cli: agy
    args: ["--model", "gemini-4-neon-medium"]
    description: Fast coordinator preset
  reviewer:
    cli: claude
    args: ["--model", "opus", "--effort", "high"]
    description: High-effort independent code review
  work-claude:
    cli: claude
    args: ["--model", "sonnet"]
    profile: work          # references a named profile/config-dir, never raw secrets
```

### Resolution, Precedence & Safety

1. **Reserved built-in commands cannot be shadowed:** Core subcommands (`ls`, `send`, `tail`, `read`, `fleet`, `serve`, `share`, `worktree`, `todo`, `ask`, `alias`, `help`, etc.) always resolve before aliases. `ay alias set <reserved>` fails with a clear error.
2. **Harness shadowing requires `--force`:** Defining an alias with the same name as a built-in harness (e.g. `claude`) is rejected unless `--force` is passed, preventing accidental recursion.
3. **Argument merging:** Wrapper options before the alias (`ay --worktree=fix --detach lead -- "..."`) apply to `ay`; arguments after the alias append to (and override) the alias's default `args`.
4. **Profile & account switching without secret leakage:**
   - Aliases reference named profiles (e.g. `profile: work`, mapping to a config directory such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`), never raw API keys or tokens.
   - `ay alias ls` and `ay ls` display the alias/profile name only—never secret values.
   - Project-local aliases that declare `env` or `profile` overrides require explicit trust confirmation before first execution.
5. **Dual-runtime front-door compatibility:**
   - When no `aliases.yaml` exists, the native `ay` front-door incurs zero overhead.
   - When an alias matches, the front-door resolves it (or hands back cleanly to the TS runtime) so `ay <alias>` works identically across Rust and TypeScript runtimes.
6. **Future `fleet.yaml` integration:** Fleet role definitions can optionally reference `preset: <alias>` instead of repeating `cli`, `model`, and `effort` across files.
