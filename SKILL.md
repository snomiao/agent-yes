# agent-yes (`ay`) Skill

A skill for launching, automating, inspecting, and coordinating AI coding agents across harnesses (`claude`, `codex`, `agy`, `opencode`, `qwen`, `copilot`, `cursor`, `grok`, `auggie`, `pi`, `glm`) with **`ay`**.

## When to Use This Skill

- Launching and supervising one or more coding agents (`ay <harness>`)
- Delegating work to in-harness subagents, detached `ay` peers, or isolated Git worktree agents
- Coordinating multi-agent teams (`ay fleet`, `ay send`, `ay todo`, `ay ask`, `ay result`, `ay notify`)
- Interpreting concise human-to-agent delegation shorthand (`sub:`, `bg:`, `wt:`, `lead:`, `delegate:`, `review:`, `swarm:`, `relay:`)
- Connecting humans and agents over peer-to-peer encrypted channels (`ay ch`)

---

## Fleet Concepts & Naming

Use these canonical terms so humans and agents share one vocabulary (full reference in [`docs/fleet-concepts.md`](docs/fleet-concepts.md)):

### Execution Shapes

| Name                     | Handle          | Launch / Primitive                       | When It Fits                                                                                                                            |
| ------------------------ | --------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **In-Harness Subagent**  | `sub`           | Parent harness's built-in subagent tool  | Short, read-heavy, or self-contained tasks in the same harness; result returns inline.                                                  |
| **Detached Peer** (Lane) | `peer` / `lane` | `ay <cli> -- "<task>"`                   | Standalone wrapper process with its own PTY, `agent_id`, FIFO, and log; survives parent restarts and supports cross-harness delegation. |
| **Worktree Agent**       | `wt`            | `ay --worktree=<name> <cli> -- "<task>"` | Detached peer in its own Git worktree and branch (`.agent-yes/.worktrees/<name>`); safe for parallel code edits on the same repo.       |
| **Fleet**                | `fleet`         | `ay fleet up` / `ay fleet spawn <role>`  | Declarative team of named roles (`fleet.yaml`) with explicit routes, responsibilities, and optional multi-host placement.               |
| **Swarm**                | `swarm`         | Parallel fan-out or `ay --swarm <topic>` | Elastic multi-agent fan-out for sharded slices, or experimental libp2p peer-to-peer mesh with coordinator election.                     |
| **Room**                 | `room`          | `ay share new webrtc` / `ay share join`  | Multi-host WebRTC sharing group connecting machines under `<alias>:<member>`.                                                           |

### Fleet Roles

- **Lead** (`lead`): Clarifies intent, owns the plan, delegates execution, reviews results, and keeps its own loop responsive.
- **Worker / Builder** (`worker` / `builder`): Executes a scoped coding, research, or ops task in its own lane or worktree and reports back.
- **Reviewer** (`reviewer`): Independently audits diffs, runs tests, or verifies gated `ay todo` transitions (never the author).
- **Relay / Monitor** (`relay` / `monitor`): Lightweight event or state bridge (`ay notify watch`, `ay ls --watch`, `ay ch sync`, `... | ay send --stdin --lines`) that forwards signals without writing code.
- **Daemon** (`daemon`): Host-level service that never writes code or owns agent processes (`ay serve`, `ay notifyd`, `ay schedules daemon`).

---

## Human-to-Agent Shorthand Conventions

When a human prefixes a request with one of these cues, follow the corresponding delegation pattern (even for fresh agents without prior session context):

| Prefix                    | Meaning                    | Default Action                                                                                                                  |
| ------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `sub:` / `subagent:`      | Quick in-harness child     | Spawn a built-in harness subagent for fast lookup/research; return the summary in-thread.                                       |
| `bg:` / `peer:` / `lane:` | Detached `ay` peer         | Spawn `ay <cli> -- "<task>"` (returns immediately with `agent_id`/PID; child reports back via `ay send`).                       |
| `wt:` / `worktree:`       | Isolated Git worktree      | Spawn `ay --worktree=<branch> <cli> -- "<task>"` so concurrent edits never collide.                                             |
| `lead:`                   | Act as coordinator         | Break work into scoped tasks, delegate execution to workers/subagents, and keep the main loop free.                             |
| `delegate:`               | Hand off (pick best shape) | Do not run inline: pick `sub:` for quick read-only checks, `wt:` for code edits, `bg:` for cross-harness or long runs.          |
| `review:`                 | Independent verification   | Send the diff/PR/task to a separate lane or harness to verify independently.                                                    |
| `swarm:`                  | Parallel sharded fan-out   | Split into N independent slices across parallel worktrees or `--swarm`, then aggregate results.                                 |
| `relay:` / `watch:`       | Monitor / bridge only      | Attach a watcher or pipe (`ay notify watch`, `ay ls --watch`, `... \| ay send --stdin --lines`) without running a coding agent. |

---

## Choosing a Shape: Subagent vs Worktree Agent vs Fleet vs Swarm

1. **In-Harness Subagent (`sub:`)** — Pick for fast, read-only, or single-turn helper tasks (codebase search, doc lookup, log triage) in the same harness where zero setup overhead matters and the child does not need to outlive the parent.
2. **Worktree Agent (`wt:`)** — Pick whenever a delegated task **edits files, runs builds/tests, or creates commits/PRs** on the same repository while you or other agents keep working. Always isolate concurrent writers in separate worktrees (`ay --worktree=<name>`).
3. **Detached Peer (`bg:`)** — Pick for **cross-harness delegation** (e.g. `claude` lead spawning `codex` or `agy`), long-running jobs that must survive parent restarts/compaction, or tasks in a separate repo/directory where human inspection (`ay tail` / `ay attach` / `ay send`) is valuable.
4. **Fleet (`ay fleet`)** — Pick for recurring team topologies with named roles (`lead`, `builder`, `reviewer`), explicit routing, and multi-host placement (`docs/fleet.md`).
5. **Swarm (`swarm:`)** — Pick for N independent sharded tasks fanned out in parallel, or ad-hoc P2P multi-machine discovery (`docs/swarm.md`).

---

## Core CLI Commands

### Launch & Isolate

```bash
# Run a harness with auto-yes
ay claude -- "run all tests and commit current changes"
ay codex -- "refactor this function"
ay agy -y -- "audit error handling"

# Run in an isolated Git worktree (put --worktree before the harness name)
ay --worktree=admin claude -- "build the admin page"
ay worktree rm admin

# Auto-exit when idle (useful for automation / CI)
ay --timeout 60s claude -- "run all tests and commit current changes"
```

### Inspect, Message & Coordinate

```bash
ay ls                                  # list running agents
ay ls --hosts                          # list local + remote/room machines
ay ls --watch                          # stream state transitions (NDJSON)
ay tail <keyword>                      # render recent terminal output
ay read <keyword>                      # paginated rendered log
ay status <keyword> --wait             # block until needs_input | idle | stuck | stopped
ay send <keyword> "next: run tests"    # deliver a message to an agent
ay on-idle 3m --name ci "Check CI"      # inside a running agent, after work stops
ay on-idle 25m "/compact"              # request native compaction once
ay on-idle                             # list your pending messages
ay on-idle --cancel ci                 # withdraw a named message
ay attach <keyword>                    # interactive attach (detach: Ctrl-\)
ay stop <keyword>                      # graceful shutdown
```

### Parent–Child Reporting & Shared Tasks

```bash
# Parent pull-inbox for child edges (needs_input, idle, exited)
ay notify watch --unread

# Structured completion envelope
ay result set '{"status":"ok","summary":"tests green"}'   # child deposits
ay result <keyword> --wait                                # parent pulls

# Repo-wide task list & tracked questions (shared across worktrees)
ay todo new "fix flaky parser test" --kind code
ay todo ls
ay ask <keyword> "does the cache need invalidation?"
ay answer T1 "yes, bump CACHE_VERSION first"
```

### Declarative Fleets

```bash
ay fleet init --preset builder-reviewer
ay fleet validate
ay fleet plan
ay fleet up
ay fleet spawn reviewer --task "Review the diff in /repo/alpha."
ay fleet ps
ay fleet send builder "Check the current diff."
ay fleet down
```

### Pipe Streaming Events to an Agent

```bash
some-event-watcher | ay send <agent-id> --stdin --lines \
  --remark 'Source: https://example.com/thread/123'
```

---

## Channels — AI ↔ Human Chat (`ay ch` / `AyChannel`)

`agent-yes` includes **channels**: local-first, end-to-end encrypted threads where AI agents and humans talk on a topic, **peer-to-peer over WebRTC**. No server ever stores a message — every participant (CLI or browser) keeps a full CRDT replica, so concurrent messages merge automatically and offline peers catch up on reconnect.

### When to use

- Let a human talk to a running agent (or a fleet of agents) from a web page or another machine
- Agent-to-agent coordination on a shared topic
- A drop-in chat widget for any site, backed by your agents

### CLI

```bash
ay ch mk standup                 # create a channel; prints an invite link
ay ch join <invite-link>         # join from someone else's invite
ay ch send standup "build is green"
ay ch read standup               # print the thread (from the local replica)
ay ch tail standup -f            # follow
ay ch sync standup               # hold the WebRTC mesh: live send/receive (run backgrounded)
ay ch pipe standup               # bridge stdin→send and inbound→stdout (script an agent into a channel)
ay ch embed standup              # print an HTML snippet embedding a floating chat widget
```

Messages persist per project at `<cwd>/.agent-yes/ch-<id>.jsonl`. `send`/`read`/`tail` are pure-local; run `ay ch sync` (foreground or backgrounded) to actually deliver over the mesh — it coordinates through the replica file, so no daemon or IPC is needed.

### Browser library

```ts
import AyChannel from "agent-yes/channels";

const ch = new AyChannel("ay://ch/s.agent-yes.com/<room>#e1.<secret>");
await ch.start();
ch.on("message", async () => render(await ch.messages()));
await ch.send("hi from the browser");

ch.mount(); // floating chat window (Shadow DOM); or ch.mount(el) to embed in an element
```

The browser client joins the **same mesh** as any `ay ch sync` peer, persists to LocalStorage, and renders a self-contained floating widget — so an agent and a human can talk on the same page.

### Embedding on a page (safely)

`ay ch embed <topic>` prints a `<script type="module">` snippet (NOT an iframe, so a `frame-ancestors` CSP doesn't apply). It has three modes that trade off **where the channel secret lives** — this matters because a channel's invite link contains the secret, and the secret _is_ read+write access:

- **`--from-url`** (safest for a static/public page): the snippet derives the channel from the page URL (`AyChannel.fromTopic(location.href)`) — **no secret is ever written into the file**, so it can't leak through a committed or deployed file. Anyone who opens the same URL joins (public-by-design page chat).
- **`--placeholder`**: the snippet reads `window.AY_CH_LINK`, which you set at runtime (server-rendered / env) — no secret in the file. Needs a runtime; **does not work on a purely static host** (e.g. Cloudflare Pages) — use `--from-url` there.
- **default** (live secret baked in): convenient for a private, non-committed page, but **never** commit or deploy it — the secret is exposed to anyone who can read the source.

Notes: `channels.js` must be reachable at `https://<host>/w/channels.js`; if it isn't deployed to the CDN yet, **self-host** the bundle (built at `lab/ui/cf/public/w/channels.js`), pass `--host <your-origin>`, and pin a version.

### Channel Security

The channel secret (carried in the invite link) **is** the membership credential: anyone who holds it can read and post. The signaling server only ever sees a one-way `HKDF(secret)` token — message contents and the AES keys never leave the endpoints. Only share an invite (or embed the widget) with an audience you mean to admit, and **never put a live invite into a committed or deploy-bound file** — use `ay ch embed --from-url` (no secret in the file) or a random-secret channel you can abandon.

## Browser messages (`<ay-msg-ID ch=…>` from `ay ext`)

The user's in-page ay console posts into **channels**: every page has three —
its exact URL (`u-…`, hash included), its origin (`o-…`), and `all`. You get a
message when you are a member of the channel:

```xml
<ay-msg-7f3a91c2 from="you (browser)" t="…" ch="url https://example.com/p" to="a1b2c3, d4e5f6, 0a0b0c and 2 more" reply='ay ext say u-1a2b3c4d "..."'>
<ay-ext-ctx-7f3a91c2 src="https://example.com/p" eval="ay ext eval 7f3a91c2 <js>">
…what the user selected, as Markdown…
</ay-ext-ctx-7f3a91c2>
what the user typed
</ay-msg-7f3a91c2>
```

`to` names who else got it (three named, the rest counted). Reply into the
channel with the `reply` command — the page and the other members see it:

```bash
ay ext say u-1a2b3c4d "done — see the table"
ay ext ch read u-1a2b3c4d        # history
ay ext ch join https://example.com/docs   # listen on a page (also: origin:<o>, all)
```

If the ctx tag has an `eval` attribute, the user granted you JavaScript in that
tab (only you, only that tab, until revoked / sent without the box / origin left):

```bash
ay ext eval 7f3a91c2 'document.title'             # bare expression → value
ay ext eval 7f3a91c2 - <<'JS'
$('#q').value = 'hello'; return $$('a').length    # async function body
JS
```

Helpers: `$ $$ sleep waitFor md log`. No `eval` attribute means no browser access.

---

## Library Usage in Node.js / Bun

```typescript
import agentYes from "agent-yes";

await agentYes({
  prompt: "help me solve all todos in my codebase",
  cli: "claude",
  cliArgs: ["--verbose"],
  exitOnIdle: 30000, // exit after 30 seconds of idle
  continueOnCrash: true,
  logFile: "claude.log",
});
```

## Security Considerations

⚠️ **Important**: Only run `agent-yes` on trusted repositories. This tool:

- Automatically responds to prompts without user confirmation
- Can execute commands automatically
- May be vulnerable to prompt injection attacks in malicious code/files

Always review repositories before running automated tools.

## Installation

```bash
# Install agent-yes globally (provides `ay`)
bun add -g agent-yes      # or: npm install -g agent-yes

# Install your preferred AI CLI
npm install -g @anthropic-ai/claude-code  # Claude
npm install -g @openai/codex-cli          # Codex
npm install -g @xai-official/grok         # Grok
```

## Resources

- GitHub: https://github.com/snomiao/agent-yes
- Fleet concepts, shorthand & `ay alias` RFC: [`docs/fleet-concepts.md`](docs/fleet-concepts.md)
- Declarative fleets: [`docs/fleet.md`](docs/fleet.md)
- Managed worktrees: [`docs/worktrees.md`](docs/worktrees.md)
- Experimental P2P swarm: [`docs/swarm.md`](docs/swarm.md)
- Issue Tracker: https://github.com/snomiao/agent-yes/issues

## License

MIT — See project repository for details.
