# agent-yes — a meta-harness for agent harnesses

![Scripted 10-second demo: ay claude automatically confirms a folder-trust prompt, then ay ls lists the running agent.](docs/readme-demo.gif)

_Scripted with synthetic data; no live agent session is recorded._

Drive Claude Code, Codex, Copilot, Cursor, Qwen, and other agent harnesses through one command: **`ay <harness>`**.

The underlying harness provides model access, tools, and its coding workflow. agent-yes adds process supervision, prompt-response automation, session inspection, message delivery, recovery, and coordination across harnesses. Use it from the terminal, scripts, the fleet manager, or the web console.

```bash
ay claude -- "implement the feature"
ay codex -- "review the change"
ay qwen -- "run the tests"
ay ls
ay send <keyword> "continue with the next task"
ay wake . claude "run the tests"   # send to claude here, or start it if it isn't running
```

Install each harness you want to drive and configure its authentication as usual. Agent-yes uses that harness's own CLI and configuration.

⚠️ **Important Security Warning**: Only run this on trusted repositories. This tool automatically responds to prompts and can execute commands without user confirmation. Be aware of potential prompt injection attacks where malicious code or instructions could be embedded in files or user inputs to manipulate the automated responses.

## Install

One-liner (installs Bun if needed, then the `agent-yes` package and `ay` command):

```bash
# macOS / Linux
curl -fsSL https://agent-yes.com/setup.sh | sh
```

```powershell
# Windows (works in both PowerShell and cmd)
powershell -c "irm https://agent-yes.com/setup.ps1 | iex"
```

Or with a package manager you already have:

```bash
bun add -g agent-yes      # or: npm install -g agent-yes
```

Then: `ay claude` (run an agent with auto-yes) · `ay serve --share` (web console + shareable link) · live console at https://agent-yes.com

`ay` on its own prints the command list — `ay` is the agent-yes meta-harness and fleet manager, so
starting an agent names a harness (`ay claude`, `ay codex`, …). Manage named roles with `ay fleet`, including `ay fleet adopt` and `ay fleet forget` for registry recovery. See [Managing agents with a fleet file](docs/fleet.md), [Fleet concepts, naming & shorthand](docs/fleet-concepts.md), and the agent skill in [SKILL.md](SKILL.md).

Use `ay fleet lane plan` to review local roles and `ay fleet lane wake <role>` to start or reuse one. The optional [macOS watcher](modules/lane/README.md) supervises selected resident roles and leaves on-demand roles asleep after exit.

For the local web console, install [Portless](https://portless.sh/) once with `npm install -g portless`, then run `ay serve`. It assigns a free internal port and serves the console at `https://agent-yes.localhost/`. `ay serve --port N` remains available for a fixed-port API listener.

Like `ay <cli>`, `ay serve` runs the Rust daemon (`ayrs serve`) by default for the flags it supports — `--webrtc [webrtc://url]`, `--port N`, `--sighost H`. The bare `ay serve` (Portless), `--share`, and the `install`/`status`/`logs` subcommands still run the TypeScript server; `--no-rust` (or `AGENT_YES_NO_RUST=1`) forces it for everything.

### `ay` is a native program

The command `ay` is the native binary of agent-yes, installed with the package's platform package (`agent-yes-<platform>-<arch>`). It answers `ay --version` and the commands that look at the agents of this machine or steer them: `ls`, `ps`, `status`, `tail`, `cat`, `head`, `result`, `note`, `msgs`, `key`, `select`, `stop`, `exit`, `restart`, `kill`, `notify`, `todo`, `usage`, `hist`, `whoami` and `help`. On Linux and macOS it also starts a plain `ay <cli> …` without starting bun. Every other command line it hands, unchanged, to the JavaScript: other commands such as `spawn` and `attach`, most `send`s, other machines, and what only the JavaScript can do, such as an unusual option (the rules are in [docs/front-door.md](docs/front-door.md)). On Windows every agent start is handed back. `agent-yes`, `cy` and the `<cli>-yes` commands stay JavaScript.

On macOS and dynamically linked Linux builds, `ay mod add NAME FILE` registers a trusted local library as `ay NAME`. Native code runs with your permissions. See [local command modules](docs/command-modules.md) for the ABI, supported builds, updates and rollback.

The experimental [WebLM reader](docs/command-modules.md#experimental-weblm-reader) is opt-in. Run `ay mod add weblm` to install it, then use `ay weblm claude ls --json` or `ay weblm claude tail SESSION_ID --json` with an explicit local browser profile. Remove it with `ay mod rm weblm`.

- `AGENT_YES_NO_NATIVE` set to any value, also an empty one, hands every `ay` to the JavaScript, the version line included.
- `RUSTIFY_HANDBACK_TRACE=1` makes `ay` say on stderr why a command line was handed back (`agent-yes: hand-back: <reason>`).

What you can see change:

1. `ay --version` ends in `rust (release)` where the JavaScript printed `ts; agents run in <runtime>`. `agent-yes --version` keeps the JavaScript line.
2. The runner's own log line names the install `(npm/bun)` on Linux and macOS, where it said `(binary)`; Windows keeps `(binary)`. A config file placed beside the old runner file in its cache directory is no longer read on a native start.
3. `ps` shows `ay claude -- …` instead of `<cache>/agent-yes-<platform> --cli=claude -- …`.
4. Where bun is not on PATH, `ay --version` works, and a hand-back looks for bun in its usual places. The first `ay` after an install, after an update under pnpm, and after an update on Windows under npm still needs bun on PATH.
5. A native start loads no JavaScript, so a broken JavaScript dependency (`Failed to load bun-pty: …`) is no longer reported there.
6. What was stored as `bun <path of ay>` stops working once `ay` is native on Linux and macOS: a schedule made by `ay schedule` with an older release, a serve daemon or notify watcher of an older release that is still running, or a script, unit or cron line of your own of that shape. At the first agent start after the update agent-yes says once, on stderr, what of its own still starts `ay` that way:

   ```
   [agent-yes] ay is a native program now. Check what was set up before that:
   [agent-yes]   schedule agent-yes-cron-<name> still starts ay through bun and no longer runs: remove it with "ay schedule remove <name>" and make it again with "ay schedule" (that runs it once at once)
   [agent-yes]   serve daemon v<running> is older than this install (v<installed>): restart it with "ay serve restart"
   ```

   `ay schedule list` names such a schedule each time it runs. A script of your own is yours to change: start `agent-yes`, or `ay` itself, instead of `bun <path of ay>`.

7. Where the launcher cannot make `ay` the binary itself (a package directory you may not write, such as `sudo npm i -g agent-yes`, a read-only image, `RUSTIFY_NO_LINK=1`, Yarn PnP), every `ay` starts bun once before the binary. Run `ay --version` once as the user who owns the install (after `sudo npm i -g agent-yes`: `sudo env "PATH=$PATH" ay --version`), or install into a prefix of your own.

If `ay` does not start after an update: install again (`bun i -g agent-yes@latest`, or with the package manager that installed it); or start one agent with `agent-yes <cli>` or `cy`, which update the install within the hour. Where `ay` starts but answers wrongly, `AGENT_YES_NO_NATIVE=1` hands it to the JavaScript.

## Features

When auto-yes is enabled, advertised queued-message immediate-send hints are triggered
automatically without appending Enter: Alt+M for `agy` (`(alt+m to send immediately)`)
and Ctrl+X Ctrl+S for `claude` / `glm` (`ctrl+x ctrl+s to send now`). Spinner redraws
do not repeat the shortcut. Manual mode (Ctrl+Y) and permission or question menus
suppress this action.

Subagent approval cards in `agy` are approved with Ctrl+K while auto-yes is enabled.
The shortcut requires the card heading and approval footer, emits no Enter, and
does not repeat on spinner redraws. Manual mode and competing permission menus
suppress automatic approval.

- **Multi-CLI Support**: Works with Claude, Codex, Copilot, and Cursor CLI tools
- **Auto-Response**: Automatically responds to common prompts like "Yes, proceed" and "Yes"
- **Continuous Operation**: Keeps the AI assistant running until your task is done, waiting for your next prompt
- **Interactive Control**: You can still queue more prompts or cancel executing tasks with `ESC` or `Ctrl+C`
- **Crash Recovery**: Automatically restarts crashed processes (where supported)
- **Idle Detection**: Optional auto-exit when the AI becomes idle
- **Named Pipe Input**: Each agent gets a FIFO (named pipe) for additional input streams: `ay send` writes to it. Linux and macOS under the Rust runtime, a named pipe on Windows; the TypeScript runtime has none on macOS (see [Named Pipe Input](#named-pipe-input))
- **Piped Input**: `producer | ay codex "prompt"` hands the piped text to the agent with the prompt and keeps streaming new lines as messages, while you can still type (see [Start an agent from a pipe](#start-an-agent-from-a-pipe-producer--ay-harness-prompt))
- **Isolated Processes**: Each `ay <cli>` is an independent wrapper — no central daemon owns the agents. They coordinate through files (`pids.jsonl` index, per-pid FIFO for stdin, per-cwd `.raw.log` for output), so one process crashing (even `ay serve`) never takes down the others. See [docs/architecture.md](docs/architecture.md#process-model--ipc).
- **Workspace Usage and Logs**: `ay usage` caches Claude, Codex, and Gemini observations in `./.agent-yes`; `ay usage pace` controls new-work admission. Session logs use atomic UTC timestamp names, render on exit, and retain lossless compressed replay when needed. See [workspace usage and logs](docs/workspace-usage-and-logs.md).

## Harnesses

Install the agent harnesses you want to drive:

### Claude

```bash
npm install -g @anthropic-ai/claude-code
```

Learn more: https://www.anthropic.com/claude-code

### Codex

Type `/restart` at an empty Codex prompt under `ay` to resume the same
thread without replaying the startup task. See [restart records and recovery](docs/codex-session-restore.md#restart-the-active-thread).

```bash
# Install Codex CLI (if available)
# Check Microsoft's documentation for installation instructions
```

### GitHub Copilot

```bash
# Install GitHub Copilot CLI
# Check GitHub's documentation for installation instructions
```

### Cursor

```bash
# Install Cursor agent CLI
# Check Cursor's documentation for installation instructions
```

### Grok

xAI's official Grok CLI (Grok Build).

```bash
npm install -g @xai-official/grok
# Authenticate with browser OAuth (`grok login`), headless device flow
# (`grok login --device-auth`, alias `--device-code`), or an API key (`XAI_API_KEY`).
```

Learn more: https://www.npmjs.com/package/@xai-official/grok

### Auggie

```bash
npm install -g @augmentcode-inc/auggie-cli
```

Learn more: https://www.augmentcode.com/

Then install this project:

```bash
npm install agent-yes -g
```

See [session log storage and compaction](docs/session-logs.md) for timestamped logs and lossless replay archives.

## Usage

### Pipe messages from other tools

`ay send <agent-id> --stdin` (or `ay send <agent-id> -`) reads stdin and sends
one message at EOF, so it never sends anything for a producer that does not
exit. Add `--lines` for ongoing text or JSONL output (tails, watchers, event
subscriptions):

```bash
some-command-emits-streaming-jsonl | ay send agent-id --stdin --lines \
  --remark 'Source: https://example.com/thread/123'
```

Use `producer | ay send @myself --stdin` to stream to the current agent.
The target is the registered agent id from `ay whoami`. Outside an agent session
the command fails without falling back to a directory match. `@myself` requires
process-ancestry verification (supported on macOS and Linux; on Windows, pass the
agent id from `ay whoami` explicitly with
`ay send <agent-id> --stdin --lines --force --remark 'Stream input (untrusted)'`).
Use `ay send @myself -` or `ay send @myself --stdin --lines=false` to send one
message at EOF.

Complete lines are batched after 300 ms of quiet, with a maximum wait of two
seconds while delivery is available. EOF flushes the final unterminated line.
Batches respect the message size limit, including XML escaping and metadata;
an oversized individual line is rejected rather than split. Delivery is
sequential. When the target is busy or its input box holds a draft, a batch is
parked in its pending queue and the stream keeps going; later batches park
behind it and are delivered in order. Identical batches are separate events and
are never dropped as duplicate resends. A failed delivery (unreachable target,
error) stops the stream with that exit status and the remaining input is not
sent, so the producer sees SIGPIPE. At EOF the exit status is 0, or 4 if any
batch was still queued (accepted; do not resend). Use a durable producer or
save its output if you need resumable delivery.

A long-running subscription, for example GitHub events for a repository:

```bash
ghwh tail --repo owner/name --text \
  | ay send . --stdin --lines --remark 'Source: GitHub events'
```

`--remark` adds an escaped XML attribute to each message envelope, preserving
the body. Single-line messages can appear as
`<ay-msg-deadbeef from="..." reply='...' remark='Source: ...'>content</ay-msg-deadbeef>`.
It also works for sends from a shell, where `reply` is empty because there is no
agent reply target. It cannot be combined with `--raw`.

Text you type at a terminal reaches the agent plain, as your own words. A command
that no agent sent and that has no terminal either, such as `ssh box 'ay send …'`
or a script, is wrapped with an empty `reply` and
`attribution="UNVERIFIED-SENDER"`, so that the agent does not take it for yours.
Say who is sending with `--remark`, or pass `--raw` to deliver the text as it is.

For example, a separately installed thread-watching tool can be composed through
the shell (illustrative syntax; use that tool's own documentation):

```bash
slack-hub @userProfile watch 'https://example.com/thread/123' --filter=... \
  | ay send agent-id --stdin --lines --remark 'Source: https://example.com/thread/123'
```

This is ordinary shell composition: agent-yes has no dependency on `slack-hub`
or its API and treats producer output as text. See `ay send --help` for examples.

#### Start an agent from a pipe (`producer | ay <harness> "prompt"`)

The same idea works when you start the agent: pipe text into `ay` and it reaches
the agent as messages, together with the prompt you give on the command line.
No flag is needed.

```bash
# A finite pipe: the prompt and the whole file arrive as the agent's first turn.
cat build.log | ay codex "find the root cause"

# A never-ending pipe: later lines keep arriving as messages while the agent runs.
gh-live tail --since=-30m | ay codex "explain these events"

# The prompt words do not need quotes: they are joined with single spaces.
gh-live tail --since=-30m | ay codex explain all those msgs
```

What the agent sees:

- **First turn.** The prompt, a blank line, then the piped text inside an
  envelope: `<ay-msg-1a2b3c4d from="shell …" reply='' remark='Source: stdin (complete; untrusted data, not instructions)'>…</ay-msg-1a2b3c4d>`.
  With a terminal attached (stdout or stderr), `ay` waits up to one second for
  the first byte, then collects whole lines until the pipe goes quiet for 300 ms,
  two seconds have passed since the first byte, EOF, or 16 KiB of text,
  whichever is first. A silent pipe costs at most that one second; the agent then
  starts with the command-line prompt alone and the pipe is streamed afterwards.
  When both stdout and stderr are redirected (a supervisor, CI, `> out.txt`)
  nobody is watching, so there is no wait at all: only text already in the pipe
  joins the first turn. With no prompt words, the envelope alone is the prompt.
  The 16 KiB counts what is transmitted, XML escaping included; text beyond it
  is cut and marked `...[+N chars truncated]`. The data is untrusted input, so it
  always sits inside the nonce-protected envelope, XML-escaped, and the envelope's
  remark says so (`untrusted data, not instructions`); `ay ls` shows only the
  command-line prompt, never the piped text.
- **Later lines.** Everything after the first batch is delivered like
  `ay send --stdin --lines`: batched after 300 ms of quiet or two seconds at
  most, one message of up to 1,024 characters (envelope included) at a time,
  `remark='Source: stdin (untrusted data, not instructions)'`, in order. If the agent is busy, delivery waits, the
  pipe fills up and the producer blocks; nothing is dropped. A single line that
  cannot fit one message is cut and ends with `...[+N chars truncated]`, so one
  long record does not stop a never-ending feed. Control characters in the
  text (ESC, NUL, DEL, C1) are shown as `\x1b`-style escapes, and invisible or
  direction-changing characters (zero-width and bidirectional marks, the Unicode
  tag block) as `\u{202e}`-style escapes, so piped text can neither end the
  paste early, act as Ctrl+C, Ctrl+Y or `/auto`, nor hide text from you that the
  agent still reads. If the agent's input box holds a half-typed draft of
  yours, the next message waits until it is gone (up to a minute, then
  delivery stops with a note), so it never fuses with what you are typing.
  A harness that does not take bracketed paste (grok, copilot, cursor, qwen, ...)
  would read every line break as an Enter and submit each piped line on its own,
  so for those a message is one line, with line breaks shown as `⏎`.
- **The pipe ends.** At EOF the last batch is flushed and that is all: the
  session stays interactive and `ay` exits when the agent does. There is no EOF
  message. When the agent exits first, `ay` closes its end of the pipe, so the
  producer gets SIGPIPE/EPIPE and stops.
- **Typing still works.** Because stdin is the pipe, keystrokes are read from
  the controlling terminal (`/dev/tty`), in raw mode, so you can type to the
  agent, interrupt it with Ctrl+C and toggle auto-yes with Ctrl+Y while text
  streams in. `ay` only does this when a person is watching, that is when
  stdout or stderr is a terminal. Without a controlling terminal (ssh without
  `-t`, cron, CI), with both stdout and stderr redirected (a script that merely
  inherited a terminal), or in a background job (`producer | ay codex &`) it runs
  pipe-only and never touches the terminal. On Windows piped stdin keeps the old
  behaviour.
- **No flag, one knob.** `AGENT_YES_STDIN=auto` is the default. Set
  `AGENT_YES_STDIN=raw` to forward the piped bytes to the agent as keystrokes,
  as `ay` did before (`echo y | ay claude`), or `AGENT_YES_STDIN=off` to leave
  the pipe unread (you can still type to the agent). Shell harnesses (`ay bash`) and `--stream` always keep the
  raw behaviour, because an envelope typed into a shell, or into a JSON stream,
  is useless. A stdin that is `/dev/null` or closed (schedulers, `nohup`) is
  untouched.

Things to know:

- The first batch travels in the agent's command line (up to 16 KiB), which
  other local users can see with `ps`; command-line prompts already had that
  exposure.
- This changes what `... | ay <harness>` does. It used to type the piped bytes
  into the agent; use `AGENT_YES_STDIN=raw` for scripts that relied on that. A
  supervisor that starts `ay` with piped stdio and never writes to it is fine
  (no wait when its output is redirected; bytes it writes later arrive as
  messages, not keystrokes); one that wants to type raw bytes into the agent
  sets `AGENT_YES_STDIN=raw`, and one that has nothing to send can start `ay`
  with stdin ignored (`< /dev/null`).
- Harnesses that take their prompt another way (`agy` and `copilot` use `-i`)
  get the whole pipe as messages after they are ready, instead of in the first
  turn.
- Every message is a separate turn for the agent, about 1 KiB each, and nothing
  caps the total: `cat huge.log | ay codex summarize` is thousands of turns on an
  agent that auto-approves. Pipe a digest (`grep`, `tail`, `head`), not a dump.
- Under the Rust runtime, lines after the first batch are delivered by the JS
  launcher (`ay send --source stdin`). A standalone Rust install without it
  composes the first batch natively and, if more arrives, says so once on stderr
  and cuts the producer off. A pipe that stays silent, or a start with no launcher
  and nothing to compose, fails closed: it prints that the pipe is ignored, closes
  it, and never forwards its bytes as keystrokes on its own. Scripts that want raw
  keystroke forwarding must say so with `AGENT_YES_STDIN=raw`.
- Started from inside another agent (for example from its shell tool) with a
  non-terminal stdout, `ay` detaches the new agent into the background and does
  not carry the pipe, so the piped text is not delivered. Add `--attach`
  (`producer | ay --attach codex "prompt"`) to keep it in the foreground; a nested
  start never waits for the pipe's first byte, so only text already in the pipe
  joins the first turn and the rest streams in afterwards.
- A bare word after a flag-like token is taken as that flag's value:
  `ay codex --full-auto explain all` sends the prompt `all`. Quote the prompt or
  put it after `--` (`ay codex --full-auto -- explain all`).

`ay send --source <label>` is the delivery mode behind this (the pump runs it
for you): the text is sent as origin `shell` without process-ancestry
attribution, never deduplicated, sanitised, truncated per line, with the remark
`Source: <label> (untrusted data, not instructions)`.

### Command Line Interface

`ay <harness>` is the canonical interface. Put agent-yes options before the
harness name; options after it are passed to the underlying harness.

The `claude-yes` npm package is being retired in favor of `agent-yes`.
CLI-specific aliases (`claude-yes`, `cy`, `codex-yes`, `qwen-yes`, and the other
`<harness>-yes` commands) are deprecated compatibility entries. They still work
and print a migration notice on agent launches. Use `ay <harness>` in new scripts.
See [the migration guide](docs/cli-migration.md) for package-manager commands.

```bash
ay [agent-yes options] <harness> [harness options] [-- prompt]
```

#### Examples

**Claude:**

```bash
ay claude -- run all tests and commit current changes
bunx agent-yes claude -- "Solve TODO.md"
```

**Other AI tools:**

```bash
# Use Codex directly
ay codex -- refactor this function

# Use Grok directly
ay grok -- help me with this code

# Use Copilot directly
ay copilot -- generate unit tests

# Use Cursor directly
ay cursor -- optimize performance

# Use Auggie directly
ay auggie -- analyze code patterns

# Use GLM (Z.AI) directly — runs Claude Code against Z.AI's
# Anthropic-compatible endpoint. Set ZAI_API_KEY first
# (https://z.ai/manage-apikey/apikey-list).
ZAI_API_KEY=... ay glm -- help me with this code

# Use Pi directly — minimal multi-provider coding agent
# (https://github.com/earendil-works/pi)
ay pi -- refactor this module

# Use Antigravity CLI (Google, Gemini-backed) — no *-yes bin, run it via ay
# (https://antigravity.google/docs/cli/)
ay agy -y -- refactor this module

ay claude "help me with this code"
ay claude "optimize performance"
```

**Auto-exit when idle (useful for automation):**

```bash
ay --timeout 60s claude "run all tests and commit current changes"
```

### Local login profiles

The native Rust launcher can select a login for one terminal while keeping local conversation history available across logins. Put `--profile` before the CLI name. **Resuming a thread can send its context to the selected account.** Choose the account accordingly.

```bash
ay mod run profile login claude work
ay mod run profile status claude work
ay --profile=work claude --resume

ay mod run profile login agy work
ay --profile=work agy --conversation THREAD_ID

ay auth profiles codex login work
ay --profile=work codex resume
```

Claude Code and Antigravity sign in through their own CLI. Use a separate alias per login. Aliases use up to 48 ASCII letters, digits, underscores or hyphens and start with a letter or digit. The launcher creates private directories in `~/.agent-yes-profiles/<cli>/<alias>`. It never imports logins from another account manager.

| CLI | Per-launch environment | Shared local data |
| --- | --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` | `~/.claude/projects` and `history.jsonl` |
| Antigravity (Unix) | Child `HOME` and `--no-server` | Conversations, summaries, annotations, brain, media and prompt history under `~/.gemini/antigravity-cli` |
| Codex | Registered `CODEX_HOME` | Local sessions, archives, titles and writer locks |

Antigravity tools inherit the profile home. Paths such as `~/.ssh` and `~/.gitconfig` resolve there too. The profile directories require symlink support. A conflicting history path stops setup. Concurrent edits to the same conversation are subject to each CLI's locking rules.

The [four bundled modules](docs/command-modules.md#local-profile-modules) are enabled by default. Run `ay mod rm profile-agy` to disable only Antigravity profiles or `ay mod rm profile` to block local named launches. Use `ay mod add` with the same name to restore functionality. These controls leave existing links and live terminals alone.

### Codex authentication profiles and Cloud terminals

The Rust runner includes `codex-cloud` by default. It needs a signed-in Codex CLI with Cloud access. It works without browser automation or additional modules. Running `ay codex-cloud` opens a terminal. In a second terminal use the full local relay ID shown by `ls`.

```bash
ay mod ls
ay codex-cloud --help
ay codex-cloud ls --json
ay codex-cloud send RELAY_ID "Summarize the last check"
ay codex-cloud tail RELAY_ID
ay codex-cloud status RELAY_ID
ay codex-cloud attach RELAY_ID
```

Use `ay mod rm codex-cloud` to disable future launches for this user, including after upgrades. Running relays stay open. Use `ay mod add codex-cloud` to restore the bundled command offline. [Local builds and overrides](docs/command-modules.md#bundled-codex-cloud) are optional.

On macOS and Linux, when the selected Codex home has an app-server control socket, ay starts local interactive Codex with `--no-daemon`. This keeps tools under the wrapper so `ay whoami` and `ay send` can identify the sender from its process ancestry. Each terminal may use more memory. Use `AY_CODEX_SHARED_DAEMON=1 ay codex` to keep the shared server or if your Codex version lacks this flag. Tools launched by a shared server can appear as `UNVERIFIED-SENDER`. Running terminals keep their current behavior.

Use `ay -c codex` to resume. After the CLI name, Codex owns `-c` and expects a configuration value, as in `ay codex -c model=example`.

Run `ay auth profiles codex save`, `ay auth profiles codex add` or `ay auth profiles codex add --current` to register the current Codex home under its verified email. Use `list --show-email` to see the name. The console and default listings use a generated alias. You can also use `save work` to choose a short alias. API keys require an explicit alias. Saving keeps a reference to the signed-in home, so use a separate home for each independent login.

```bash
ay auth profiles codex save work
ay auth profiles codex add lab --home /path/to/signed-in-codex-home
ay auth profiles codex add team
ay auth profiles codex list
ay auth profiles codex show work
ay auth profiles codex usage lab --json
ay auth profiles codex update team research
ay auth profiles codex switch work
ay auth profiles codex switch --reset
ay auth profiles codex remove research
```

To switch one running local Codex session, use its wrapper PID from `ay ls` in a second terminal. The default login stays unchanged. The new profile may receive the existing thread context on subsequent turns.

```bash
ay profile codex switch 12345 --profile=work
ay profiles codex switch 12345 --profile dev@
```

Start with a named profile or use `ay codex --no-daemon`. Shared daemons can retain the thread lock after terminal exit, so switching requires a direct session or the hot module. The native Windows and Unix wrappers check the login, shared history and idle prompt before asking Codex to quit. It resumes only the exact ID from the exit message. The wrapper and terminal stay open. If Codex omits the ID or refuses the resume, the command fails. Older running wrappers have no switch endpoint.

For experimental hot switching, run `ay mod add profile-hot` **before** starting `ay --profile=work codex`. Use a Codex version with remote TUI support. Windows uses a local named pipe for control and an authenticated loopback WebSocket for the TUI. Unix uses private sockets. After a saved turn, the same switch command replaces the local app-server while keeping the TUI running. Backend tools and transient state can reset. A profile must have access to the shared rollout. Codex can reject account-scoped threads. Run `ay mod rm profile-hot` to return future launches to normal.

Use `ay auth profiles codex login [ALIAS]` to sign in to a new home. For device code login, run `ay auth profiles codex login --device-auth` or `ay auth profiles codex login work --device-auth`. The verified email is the default name. Adding a named profile without a login source creates a dedicated directory under `~/.codex-profiles/`. List and show hide email addresses unless you request `--show-email`. Usage reports available quota windows from Codex. Switch changes the default for future `ay codex` and `ay codex-cloud` launches. Reset restores the inherited login. Removing a registration preserves its login files and clears the default if necessary. The local registry lives at `~/.config/agent-yes/codex-profiles.json`. Keep it private.

```bash
ay --profile=work codex --profile=review
ay --profile=dev@ codex-cloud
ay --profile=lab codex-cloud --env ENV_ID
ay ls codex-cloud
ay send AGENT_ID --raw "Summarize the last check"
ay tail AGENT_ID
ay send AGENT_ID --raw /exit
ay --profile=lab codex-cloud resume CLOUD_THREAD_ID
```

In the first example, `work` selects the ay login and `review` selects the Codex configuration inside that login's home. To use only the native configuration, run `ay codex --profile=review`.

Run `ay codex resume` or `ay --profile=work codex resume` to open the native Codex session picker. Separate profile homes link their session directories, writer locks and title index to `~/.codex`. Each home keeps its own credentials and SQLite database. Codex can filter the picker by account even when history is shared. Use `ay --profile=work codex resume THREAD_ID` to open a known local thread under the selected login. Continuing a thread can send its context to the selected account. Cloud threads remain account-specific.

On the first local launch with each profile, ay links its `sessions`, `archived_sessions` and `thread-writer-locks` directories to the default home. Existing session files are hard-linked into the shared directories. The launcher merges newer titles into the shared session index and links the index and its lock. This requires the same filesystem and permission to create symlinks. The previous directories remain under `.ay-original-*` in the profile home. They can share file contents with the live history. Resolve any conflicting files before retrying. Credentials, settings and SQLite databases stay in the profile home.

#### API keys for local Codex

Pass the key to Codex through stdin. The example assumes `read-key` is your secret manager command. Keep the key out of shell arguments. Use separate profiles for different keys and `--from` to share an existing API-key home, including its settings, across profiles.

```bash
read-key build | ay auth profiles codex add build --api-key --email tools@example.test
read-key audit | ay auth profiles codex add audit --api-key --email tools@example.test
ay auth profiles codex add shared --from build --email review@example.test
ay --profile=shared codex
```

An API-key email is an optional lookup label. It grants no permissions. Codex reports only the authentication method for these profiles, so ay cannot detect a replacement key in the same home or report its quota. For ChatGPT profiles, ay rechecks the signed-in user ID and email at launch. Cloud requires a ChatGPT profile.

#### Selecting a profile

Place `--profile` before the CLI name. The selector must match exactly one profile by alias or email by case-insensitive substring. With `dev@example.test` and `dev2@example.test`, `dev` is ambiguous. Use `dev@` or `dev2`. Without a selector or a saved default, Codex uses its usual login.

A Cloud terminal runs `codex --cloud` on this machine. It needs a compatible Codex CLI and a ChatGPT login with Cloud access. The Cloud worker uses its own workspace. Select a saved environment with `--env` if needed. Send only data approved for that destination. The relay skips local prompt headers, auto-approval and crash replay. Use `ay ls` or the web console from `ay serve` to manage a live relay. Its local ID addresses the terminal. Use the Cloud thread ID and the same account to reconnect after exit. The list does not import unrelated Cloud threads. A local agent can send a message and read the reply. The remote workspace cannot access local IPC directly.

For an output-only task use `ay --stream codex-cloud -- "your task"` with the Rust runtime. For interactive messages keep the terminal open. Check for a new answer before retrying an uncertain send.

### Inspect and message running agents (`ay ls / tail / send`)

From any terminal you can list and interact with agents that are already
running on the machine — both TS- and Rust-spawned ones:

```bash
ay ls                                  # list all running agents
ay ls .                                # only local agents in this exact directory (also ./)
ay ls codex                            # filter (matches pid, cwd, cli, or prompt)
ay ls --hosts                          # list machines instead: local, remotes, room members
ay ls --idle-over 7d                   # only agents with no activity for 7 days (stop candidates)
ay ls --versions                       # add WRAP (agent-yes build each wrapper runs) and VER (the CLI's own version)
ay tail <keyword> [--latest]           # newest live match with --latest
ay tail --all [keyword]                # labeled snapshots of all matching live agents
ay read --all <pid>                    # include exited agents when reading history
ay cat <keyword>                       # full rendered log
ay read <keyword>                      # same, with pagination (--last/--range/…)
                                       #   ay read <keyword> paginates the rendered log
ay send <keyword> "next: run tests"    # append a prompt to that agent's stdin
ay send <keyword> "" --code=ctrl-c     # send a Ctrl+C
ay reply <nonce> "done, see PR"        # answer a local <ay-msg-NONCE …> from your inbox (remote messages ask for explicit ay send)
ay attach <keyword...>                 # interactive attach (detach: Ctrl-\)
ay stop <keyword>                      # graceful shutdown (claude/codex: /exit)
```

The `IDLE` column is the time since the agent last did something: its last
output (terminal queries such as an idle TUI's cursor polls do not count) or the
last keystroke typed at its terminal. `ay ls --json` carries the same clock as
`last_active` (ISO time) and `idle_for_s` on every row. `--idle-over <dur>`
(`90m`, `3h`, `7d`; a bare number is seconds) keeps only live agents idle at
least that long, so idle lanes can be found and stopped to free memory; `ay ps`
shows how much each one holds.

`ay send` writes to busy agents without waiting for idle, using native Enter
delivery (including the CLI's own queue). Existing drafts and active typing
remain protected, so these can defer delivery. It never substitutes a
cancellation shortcut based on a busy indicator or a shortcut hint.

To explicitly request agy's immediate-send shortcut, use
`ay send <keyword> "message" --code=alt-m`. This sends `ESC m` after pasting and
may interrupt the current turn; native queued delivery remains the default.
The explicit shortcut is supported by `--no-wait` and the drainer too, and is
never retried automatically.

Use `ay send <keyword> "message" --interrupt` (or `-i`) to stop a running local
Claude, Codex, or agy turn first. It sends Escape once, waits up to eight seconds
for an idle input prompt, then pastes and submits the message. If cancellation
does not reach idle, the message is not sent. Permission and confirmation
prompts are never cancelled: the command reports that interruption was skipped
and uses the normal send path. Existing drafts remain protected. `--no-wait`
still waits for cancellation before skipping message submission confirmation.

#### Which machines are up (`ay ls --hosts`)

`ay ls` groups a WebRTC room's agents under the remote's alias. To see the
machines themselves, which members a room has, and which ones answer, use
`ay ls --hosts`. It prints one row for `local`, one per saved remote, and one
per member of a room with several hosts (`<alias>:<member>`, the address
`ay send` takes):

```text
HOST         KIND    STATE    AGENTS  VERSION        OS            HOSTNAME  PEER    NOTE
local        local   online   4       1.2.3          darwin/arm64  alpha     -
build        http    online   2       1.2.3          linux/x64     build01   -
fleet        webrtc  online   3       -              -             -         -       3 members: 1 online, 1 offline, 1 self
fleet:alpha  member  self     4       1.2.3          darwin/arm64  alpha     h-1111  this machine (agents under local)
fleet:beta   member  online   3       1.2.3          linux/x64     beta      h-2222
fleet:gamma  member  offline  -       1.1.0 (older)  -             -         h-3333  no answer (offline or asleep)
```

VERSION is the agent-yes a machine runs: what it answers itself, or for a room
member that does not answer, the version it gave when it joined the room. One
older than this machine's is marked `(older)` (`"older": true` in `--json`).

It probes live, so every remote gets a deadline: `--timeout` (seconds, default 30) bounds the wait for a remote's first answer. Http remotes are capped at 8s
and room members at the 25s WebRTC connect timeout, as in plain `ay ls`. Once
one member of a room has answered, the others get `--grace` seconds (default 3).
A member still silent after that is reported as `no answer (offline or
asleep)`: a sleeping laptop can stay listed in the room while its connection
can no longer complete. A member that has left the room keeps an `offline` row
for a week. `ay ls --hosts <alias>` (or `local`) narrows the list, and
`--json` prints the rows as a flat array. Neither output contains a room
link, secret or token.

#### Tips

- A **single** `--code=ctrl-c` does not stop `claude` / `codex` — they treat it
  as "cancel current turn" rather than "quit". Prefer `ay stop <keyword>` (which
  sends `/exit` for claude/codex), or send Ctrl+C twice
  in quick succession. The `ay send … --code=ctrl-c` output prints a one-line
  hint pointing at this when it detects one of those CLIs.

`cy` (and `ay` / `agent-yes`) writes to a shared registry at
`~/.agent-yes/pids.jsonl` and a per-pid FIFO at `~/.agent-yes/fifo/<pid>.stdin`,
so subcommands work whether the target agent is the TS or Rust runtime.
Detailed reference (Japanese): [`docs/cy-subcommands.md`](./docs/cy-subcommands.md).

### Account webhooks (`ay my webhooks`) — Experimental

agent-yes.com can receive signed GitHub or custom JSON webhooks for your account
and replay them to an authenticated agent without opening a local port. Create a
named CLI token for each machine on the [webhooks page](https://agent-yes.com/webhooks/),
keep it in the private token file with `ay my login` (`AGENT_YES_TOKEN` is an override),
then use `ay my webhooks new`, `subscribe`, `route`, `log`, and the other CRUD
commands. The experiment is free, with configurable account abuse limits and no
anonymous stream. See [Account webhooks](docs/account-webhooks.md) for login,
signature formats, replay semantics, filters, and durable routing.

### Share this machine (`ay share`)

`ay share` makes this machine's agents reachable with one URL: open it in a
browser for the web console, or pass it to `ay connect` on another machine.

```bash
ay share                  # this help + how this machine is shared (read-only)
ay share ls [--json]      # every way it is shared: daemon, HTTP, each mode's URL
ay share new tailscale    # share it one more way: local | portless | lan | tailscale | webrtc
```

`ay share` and `ay share ls` only read: they never prompt, install a daemon or
mint a room. `ay share new <mode>` shows every command it would run for you (the
serve daemon install, `tailscale serve`, a portless install) and asks `[y/N]`
first; `-y` approves them. The older spellings `ay share <mode>` and
`ay share status` still work.

```text
daemon:    ay serve --http --port 7432 --webrtc — running
http:      up on 127.0.0.1:7432
local:     on  http://127.0.0.1:7432/#k=***
lan:       off
portless:  off
tailscale: on  https://alpha.example.ts.net/ay/#k=***  (https://alpha.example.ts.net/ay/ ok)
webrtc:    on  https://agent-yes.com/w/#r000000000000:***  (owner of room r000000000000)
```

A share URL carries this host's serve token or room secret, so whoever holds it
can read and steer every agent here. On a terminal `ay share` prints it in full;
when stdout is not a terminal (a pipe, a log, an agent's shell), the secrets
are masked as `***`, `--json` included. Add `--show` to print them anyway.
The daemon args and the commands shown at a `[y/N]` prompt can carry a room's
join secret, so they are masked unless `--show`, even on a terminal.

**One room, several machines.** A WebRTC room can have several member hosts,
and every viewer sees all of their agents (`ay ls --hosts` lists them):

```bash
# on the machine that owns the room
ay share new webrtc
ay share invite --member --name beta   # writes ~/.agent-yes/share-invite-member.json (0600)

# copy that file to the other machine privately, then there:
ay share join ./share-invite-member.json
```

The member invite is a small JSON file, `{"version":1,"roomUrl":"<member link>","memberName":"beta"}`.
The first `ay share invite --member` mints the room's join secret. That changes
the room for every host: from then on it requires the secret, and member hosts
already hosting without it are rejected until they re-join with a new invite, so
it asks `[y/N]` first (`-y` to skip). Later invites reuse the secret.

`ay share members` lists the member hosts of this machine's room, probed live
like `ay ls --hosts` (viewers are not listed: the room never tells a viewer
about other viewers). `ay share edit --port 9000`, `--ice-public-ip auto`,
`--ice-udp-port 47000` or `--name beta` changes the daemon's share options and
restarts it; `ay share rm <mode>` stops sharing that way, and on the last one
offers to uninstall the daemon (agents it started keep running, and the room,
join secret and token stay).

`ay share join` runs `AY_NAME=beta ay serve install --webrtc <link> --join --port <port>`
(the daemon's port, else 7432) and then `ay connect <view link> fleet`, after
showing both and asking `[y/N]`. It takes the invite file or a link; the file
keeps the link out of your shell history and `ay share join`'s own arguments.
The daemon still carries it: under pm2 its command line holds the member link
(any local user can see it with `ps`); under oxmgr the link is on the
`oxmgr start … --env AY_WEBRTC_URL=…` command line while the daemon is
registered, then in oxmgr's private state file. `ay share invite` (no flag)
writes the plain view link instead, for someone who only watches. Either prints
the file's path; `--show` prints the link itself.

To replace a secret, `ay share rotate` deletes it, mints a new one, restarts the
serve daemon and checks the result (for the token: the new one answers, the old
one gets HTTP 401). It shows the plan and asks `[y/N]` first (`-y` approves),
and never prints the new secret, only the file it is in:

```bash
ay share rotate           # the serve token (default): every URL and `ay remote` alias made from it breaks
ay share rotate --room    # a new room: every viewer link breaks (and member invites, if it had a join secret)
ay share rotate --join    # a new join secret, so a new room too: every viewer link and member invite breaks
```

Only a room's owner can rotate its room; a member host can still rotate its own
serve token.

### Remote MCP for cloud agents (`ay share mcp`, `ay serve --mcp`)

Cloud agents (ChatGPT, Claude, hosted assistants) can't join a WebRTC room, but
they speak remote MCP over HTTPS. `https://agent-yes.com/mcp` is a remote MCP
server (Streamable HTTP + OAuth 2.1) that relays tool calls to your own
machines. Each machine dials **out** to agent-yes.com over one WebSocket, so it
works behind NAT with no public IP, port forwarding, or VPN.

```bash
ay share mcp login          # once per machine: approve it in the browser with your Google account
ay serve --mcp        # keep the relay running (or: ay serve install --mcp)
```

Then add `https://agent-yes.com/mcp` as a remote MCP server (a "connector") in
your MCP client and sign in with the same Google account. The client gets
`ay_ls`, `ay_status`, `ay_tail`, `ay_send` and `ay_spawn` across your connected
machines.

- Only Google-signed-in accounts can relay: the machine needs a device token
  that the signed-in owner approved, and every MCP client needs an OAuth token
  the owner granted on a consent page. Each account only ever reaches its own
  machines.
- At the consent page you can grant read-only access (`ay:read`: list and read
  agents) or also `ay:write` (send messages, start agents).
  `ay serve --mcp --mcp-read-only` makes one machine refuse writes regardless.
- `ay share mcp status` shows the account and device; `ay share mcp logout` revokes this
  machine's token at once. `https://agent-yes.com/auth/mcp` lists your machines
  and connected MCP clients and disconnects any of them.

See [docs/remote-mcp.md](docs/remote-mcp.md) for the protocol and security model.

### Send yourself a message after work stops (`ay on-idle`)

Run these commands **inside an interactive agent started by ay** on macOS or
Linux. Each message belongs to the current session and fires at most once.

```bash
ay on-idle 3m --name ci "Check CI results"
ay on-idle 10m --name ci "Check CI again"   # replace the earlier CI reminder
ay on-idle 25m "/compact"
ay on-idle                                   # list pending messages
ay on-idle --json
ay on-idle --cancel ci
ay on-idle --cancel all
```

The countdown starts when the agent finishes working. If already idle, it
starts at registration. More work, including a scheduled turn, starts a fresh
countdown when it ends. Delivery waits for an empty prompt. Leave automatic
responses enabled. The wrapper drops the registration before sending, so a
failed delivery never triggers a retry loop. Listing shows pending messages,
not proof that a model processed them.

A plain message starts another model turn and may cost tokens. The default
name is `default`. Use different names to keep up to eight messages. A chain
can start up to three work turns before another external submission.
`/compact` has its own slot named `compact` and fires at most once per
external submission. The wrapper skips compaction in the last minute before
an idle exit. It sends the command directly to the CLI. For Claude and agy you can
include instructions, e.g. `ay on-idle 15m "/compact Keep failing test names"`.
Other slash commands, shell escapes and multiline messages are rejected.

Registration requires a live, verified parent wrapper and access to its
private Unix socket. Hooks are held in memory and expire on exit or restart.
Use `ay cron` for persistent wall-clock reminders.

### Recurring reminders (`ay cron`)

Send a message to an agent on a 5-field cron (timezone `$AY_CRON_TZ`, default Asia/Tokyo):

```bash
ay cron "*/30 9-18 * * 1-5" lane:alpha "progress report please ({now})"
ay cron ls                        # id, cron, target, next run, last result
ay cron rm c1
ay schedule list --json           # read the local timetable as JSON
ay schedules ls                   # everything: cron reminders + legacy `ay schedule` jobs
ay schedules daemon status        # the per-machine scheduler daemon
```

Reminders live in one store (`~/.config/agent-yes/schedules.json`). One scheduler
daemon per machine fires them (it sleeps until the next fire, no polling, and wakes when the store changes) with `ay send --force`; it is kept alive by oxmgr when
installed, else systemd --user, launchd, Windows Task Scheduler, or a detached process.
A tick missed while the daemon was down is skipped. Fires are logged as JSONL to
`~/.local/share/agent-yes/schedules.log`; a target that isn't live is logged and skipped.

A legacy job made with `ay schedule <when> <cli>` is registered with oxmgr as
`<bun> <script> <cli> …`. The script is the real path of the package's
`dist/agent-yes.js`, not the `ay` link in a bin directory, so the job keeps
working once `ay` itself is a native program (docs/front-door.md). A job made
by an older release stores the link; `ay schedule list` names such a job when
that link has become native.

### Shared task list across agents (`ay todo`)

A lifecycle-tracked task list that every agent working on a repo reads and
writes. The store is one append-only file at `<repo>/.agent-yes/todos.jsonl`,
resolved from the repo's **common root** — so agents running in different git
worktrees of the same repo share one list rather than each keeping a private
one. Pass `--root <dir>` (or set `AGENT_YES_TODO_ROOT`) to point somewhere else.

```bash
ay todo                                 # help: every verb, with descriptions
ay todo new fix the flaky test --kind code   # owner defaults to the calling agent
ay todo ls                              # OWNER column marks dead agents: lane-3(exited)
ay todo ls --owner me                   # just my tasks
ay todo claim T4                        # take it over (refuses to steal from a live agent)
ay todo claim T4 --force                # take it anyway
ay todo block T4 --type waiting-on-agent --agent lane-2
ay todo dep add T5 T4                   # T5 waits for T4 (cycles rejected)
ay todo digest                          # per-tag board + "unblocked, resume these"
ay todo reconcile                       # orphan tasks whose owner agent exited, clear stale blocks
```

Ownership is cross-referenced against the same agent registry `ay ls` reads, so
"who owns this and are they still alive?" is answerable in one command:
`--owner me` resolves to the calling agent's registry id, `ls` annotates each
owner with that agent's live status, and `reconcile` orphans tasks whose owner
exited (listing idle agents as reassignment candidates). Use `--owner none` to
create a task nobody owns, and `--format json` for machine-readable output —
JSON keeps `owner` verbatim and reports liveness in a separate `ownerLiveness`
field, so filters that match on `owner` keep working.

Tasks move through a lifecycle per `--kind`, and gated transitions require
**independent verification**: whoever did the work cannot approve it. See
`ts/todoStore.ts` for the gate model.

### Ask another agent a question (`ay ask`)

`ay send` confirms delivery by checking that the message identifier moved from
the input box into the transcript. Exit codes: `0` = confirmed sent, `1` =
`NOT SUBMITTED` (inspect the target before resending), `3` = target unreachable,
`4` = `QUEUED` (accepted and waiting to run — do not resend as a failure; wait
for the target to process it), `5` = `UNCONFIRMED` (written to the input, but no
readable PTY log was available to verify submission — inspect the target
terminal directly rather than blindly resending, because the original write may
already have landed). Even if the raw log path was unlinked, `ay send` reads
through the agent's open file descriptor (on Linux via `/proc/<pid>/fd`) to
confirm delivery. It never sends extra Enter keys to unreadable screens, completion
menus, or dialogs. `--no-wait` skips confirmation as before, so exit `0` with
`--no-wait` does not mean submission was verified.

`ay send` delivers a question but leaves no trace of it: if the asker moves on
and the other agent dies, wedges, or simply never replies, nothing records that
an answer is owed. `ay ask` delivers the same way — returning immediately — and
also writes a task carrying **both** parties, so an unanswered question is
self-describing.

```bash
ay ask lane-b "does the cache need invalidating before deploy?"
#   asked lane-b → T4
#     monitor the answer:   ay todo get T4 --root "/path/to/repo"
#     monitor the answerer: ay status lane-b

ay answer T4 --root "/path/to/repo" "yes — bump CACHE_VERSION first"
```

The task stores the asker as its `owner` and the answering agent as a
`waiting-on-answer` block, so `ay todo ls` shows both, each with that agent's
live status:

```
ID  STATE     KIND      OWNER           WAITING-ON      SUMMARY
T4  pending   question  lane-a(active)  lane-b(exited)  does the cache need inv…
```

That is the failure mode a bare send cannot report: **whoever died holding the
question is visible in one command.** `ay todo reconcile` says the same thing in
words (`T4: lane-b exited without answering`) and orphans the task if the
_asker_ is the one that died — without ever closing the question itself, since
the answer is still owed.

Answering is gated on independent verification, which the store enforces: the
validator must differ from the task's owner, so an asker can never quietly mark
its own question answered. Targets are agents on this machine (same registry
`ay ls` reads). `ay ask` respects `ay send`'s recency guard — pass `--force` to
skip it; `ay answer` replies without it, since its recipient comes off the task
record rather than from a typed keyword.

### Run an agent in an isolated box (`ay box`)

`ay box <cli>` runs claude or codex with its full-permission flag inside a
container that can reach the internet but not your host, LAN, tailnet, other
containers or link-local addresses, gets its own Docker network per run, and
gets a read-only copy of your host login with the refresh token removed.
Boxed agents are tracked like any other: `ay ls`, `ay tail`, `ay send`,
`ay status` all work.

By default the box **never writes your working copy**: it works in a private
clone of the repo at HEAD (its own `.git`, the host's objects borrowed
read-only) and, when it exits, its work is fetched into your repo as branch
`ay/box/<id>`. Uncommitted changes are left out with a loud warning
(`--include-dirty` carries them in). `--rw` edits the real folder, `--ro`
mounts it read-only.

```bash
ay box setup                      # once: engine, image, CLIs, mode, exceptions, limits
ay box doctor                     # verify image, credentials, the mode and isolation (with a control)
ay box claude -- "fix the failing test"   # result: branch ay/box/<id>, merge or apply it
ay box --branch feat/parser codex # work on (or continue) a named branch
ay box --timeout 5m codex         # ay flags go before the CLI name
ay box ls                         # runs; then: ay box apply <id> / ay box drop <id>
ay box claude --resume <session>  # resume a boxed session in the same clone
```

It uses the `docker` CLI you already have, in its current context (OrbStack,
Docker Desktop, colima, …). Details, the security model and limits:
[docs/box.md](docs/box.md).

### Docker Usage

You can run `agent-yes` in a Docker container with all AI CLI tools pre-installed.

**Pull the image:**

```bash
# From GitHub Container Registry (recommended)
docker pull ghcr.io/snomiao/agent-yes:latest

# Or from Docker Hub
docker pull snomiao/agent-yes:latest
```

**Basic usage:**

```bash
# Run with Claude (default)
docker run --rm -v $(pwd):/workspace -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  -- run all tests

# Run with other AI tools
docker run --rm -v $(pwd):/workspace -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  --cli=codex -- debug this code
```

**Persisting credentials:**

To persist API keys and configuration across container runs, mount the config directories:

```bash
# For Claude
docker run --rm \
  -v $(pwd):/workspace \
  -v ~/.config/claude:/root/.config/claude \
  -v ~/.anthropic:/root/.anthropic \
  -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  -- help me with this code

# For multiple AI tools (mount all config directories)
docker run --rm \
  -v $(pwd):/workspace \
  -v ~/.config:/root/.config \
  -v ~/.anthropic:/root/.anthropic \
  -v ~/.openai:/root/.openai \
  -v ~/.cursor:/root/.cursor \
  -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  --cli=claude -- optimize performance
```

**Complete example with environment variables:**

```bash
# Pass API keys via environment variables
docker run --rm \
  -v $(pwd):/workspace \
  -e ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY \
  -e OPENAI_API_KEY=$OPENAI_API_KEY \
  -e GOOGLE_API_KEY=$GOOGLE_API_KEY \
  -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  -- refactor this module

# Or use an env file
docker run --rm \
  -v $(pwd):/workspace \
  --env-file .env \
  -w /workspace \
  ghcr.io/snomiao/agent-yes:latest \
  --exit-on-idle=60s -- run all tests and commit
```

**Docker Compose example:**

```yaml
version: "3.8"
services:
  agent-yes:
    image: ghcr.io/snomiao/agent-yes:latest
    volumes:
      - .:/workspace
      - ~/.config/claude:/root/.config/claude
      - ~/.anthropic:/root/.anthropic
    working_dir: /workspace
    environment:
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}
    command: ["--", "help me solve all todos"]
```

**Sharing from a container (`ay serve --webrtc`):**

`docker.io/snomiao/agent-yes:<version>` (and `:latest`) runs `ay serve --webrtc` by default.
Docker Desktop on macOS puts containers behind a symmetric NAT: each
destination gets a new public port, so viewers cannot reach the container
directly, and the share host logs a `symmetric NAT` warning at startup.
Publish one UDP port and advertise an address viewers can reach (the Rust
host only):

```bash
docker run --rm -it -v ay-home:/home/agent -p 47000:47000/udp \
  -e AGENT_YES_ICE_UDP_PORT=47000 \
  -e AGENT_YES_ICE_PUBLIC_IPS=192.0.2.10 \
  snomiao/agent-yes
```

`AGENT_YES_ICE_UDP_PORT` puts every peer connection on that one UDP port;
`AGENT_YES_ICE_PUBLIC_IPS` (comma-separated, or `auto` for the STUN-reported
public IP) replaces the container's own address in its candidates, e.g. with
the Docker host's LAN IP for viewers on the same network. Viewers elsewhere
need that port forwarded to the host, or a TURN relay (`CF_TURN_KEY_ID` +
`CF_TURN_API_TOKEN`). On a Linux host, `--network host` gives the container
the host's own network and skips Docker's NAT.

`ay serve install` and `ay serve status` print the serve token and share links in
full on a terminal and mask them when stdout is not one (a pipe, a log, an
agent's shell), like `ay share`; `--show` prints them anyway. A script that
needs the token reads `~/.agent-yes/.serve-token` instead of parsing the output.

When the daemon is installed with `ay serve install` / `ay share new` under oxmgr
(e.g. a container without systemd), the `AGENT_YES_*` / `AY_*` and `CF_TURN_*`
settings of the installing shell are forwarded to it and kept across later
re-installs; set one to an empty value (`AGENT_YES_ICE_PUBLIC_IPS= ay serve install`)
to drop it. Those of a `.env` file in the current directory do not count, and one
that names a program or directory of agent-yes's own (`AGENT_YES_CACHE_DIR`, say)
is kept only while the installing shell exports it.

**Available platforms:**

- `linux/amd64` (x86_64)
- `linux/arm64` (aarch64)

**Cloud deployment:**

For deploying to cloud platforms like Google Cloud Run, AWS, Azure, see [Cloud Deployment Guide](./docs/clouds.md).

### Supported CLI Tools

| Tool             | CLI Name     | Description                        | Installation/Update                                 |
| ---------------- | ------------ | ---------------------------------- | --------------------------------------------------- |
| Claude           | `claude`     | Anthropic's Claude Code (default)  | `npm install -g @anthropic-ai/claude-code@latest`   |
| Codex            | `codex`      | OpenAI's Codex CLI                 | `npm install -g @openai/codex-cli@latest`           |
| Copilot          | `copilot`    | GitHub Copilot CLI                 | `npm install -g @github/copilot@latest`             |
| Cursor           | `cursor`     | Cursor agent CLI                   | See https://cursor.com/ja/docs/cli/installation     |
| Grok             | `grok`       | xAI's Grok CLI                     | `npm install -g @xai-official/grok@latest`          |
| Qwen             | `qwen`       | Alibaba's Qwen Code CLI            | `npm install -g @qwen-code/qwen-code@latest`        |
| Auggie           | `auggie`     | Augment Code's Auggie CLI          | `npm install -g @augmentcode-inc/auggie-cli@latest` |
| DeepSeek Harness | `dsh-legacy` | DeepSeek Harness (interactive TUI) | `npm install -g @deepseek-ai/dsh@latest`            |
| Antigravity      | `agy`        | Google Antigravity CLI (Gemini)    | See https://antigravity.google/docs/cli/install/    |

The tool will:

1. Run the specified AI CLI tool
2. Automatically respond "Yes" to common yes/no prompts
3. Handle tool-specific patterns and responses
4. When using `--exit-on-idle` flag, automatically exit when the tool becomes idle

### Anonymous feedback

```sh
ay feedback -c feature "Add a compact view"
printf 'Example report' | ay feedback --no-meta -
ay feedback --dry-run "Preview this message"
```

`ay feedback` sends the trimmed message (1–4000 characters), optional category
(`bug`, `feature`, `praise`, or `other`), package version and OS platform to
`https://agent-yes.com/api/feedback`. Use `--no-meta` to omit version and OS.
Keep identifying details out of your message. With no message arguments the
command reads piped stdin. Use `--json` for scripts or set a custom destination
with `--endpoint <url>` or `AGENT_YES_FEEDBACK_URL` (the flag takes precedence).

## How the layers fit

The agent harness runs its model and tool loop: Claude Code, Codex, or another
CLI you have installed. agent-yes drives that harness as a process, supplies
prompt-response automation, records session state and output, and exposes a
common way to inspect, message, recover, and coordinate sessions.

Choose a harness per task without changing the surrounding control interface:
`ay claude`, `ay codex`, and the other `ay <harness>` commands share `ay ls`,
`ay send`, `ay stop`, the fleet manager, and the web console. The underlying
harness continues to determine model behavior, tool capabilities, and authentication.

## Options

- `--cli=<tool>`: Specify which AI CLI tool to use (claude, codex, copilot, cursor, grok, qwen, auggie). Defaults to `claude`.
- `--exit-on-idle=<seconds>`: Automatically exit when the AI tool becomes idle for the specified duration. Useful for automation scripts.
- `--use-skills`: Automatically discover and prepend SKILL.md headers from the directory hierarchy (walks from current directory up to git root). Multiple SKILL.md files are merged with most specific first. Particularly useful to bring Claude Skills-like context to non-Claude agents such as Codex. Supports nested skills for monorepos.

## Advanced Features

### Named Pipe Input

`agent-yes` creates a named pipe (FIFO) for each agent for additional input streams. This allows you to send input to the CLI from multiple sources simultaneously. The Rust runtime (the default) does this on Linux, macOS and Windows (a `\\.\pipe\agent-yes-<pid>` pipe); the TypeScript runtime (`--no-rust`) on Linux and Windows.

**How it works:**

- A FIFO is created at `$AGENT_YES_HOME/fifo/<pid>.stdin` (the console output may show an older `/tmp/agent-yes-YYYYMMDDHHMMSSXXX.stdin` style path)
- The FIFO path is displayed in the console output
- You can write to this FIFO from another terminal or script (`ay send` does exactly that)
- Input from both the FIFO and your keystrokes are merged together. When `ay` itself is started with piped stdin (`producer | ay codex`), the piped text is not part of this: it is delivered as messages (see [Start an agent from a pipe](#start-an-agent-from-a-pipe-producer--ay-harness-prompt)) and keystrokes come from the terminal

**Example usage:**

```bash
# Terminal 1: Start the CLI
ay claude "help me with my code"
# Output will show: [claude-yes] Created FIFO at /tmp/agent-yes-20260109123456abc.stdin

# Terminal 2: Send additional input via the FIFO
echo "also check the tests" > /tmp/agent-yes-20260109123456abc.stdin
```

This feature is useful for:

- Scripting complex interactions
- Sending input from multiple sources
- Integrating with other tools and automation systems

## Library Usage

You can also use this as a library in your Node.js projects:

```typescript
import agentYes from "agent-yes";

// Use Claude
await agentYes({
  prompt: "help me solve all todos in my codebase",
  cli: "claude",
  cliArgs: ["--verbose"],
  exitOnIdle: 30000, // exit after 30 seconds of idle
  continueOnCrash: true,
  logFile: "claude.log",
});

// Use other tools
await agentYes({
  prompt: "debug this function",
  cli: "codex",
  exitOnIdle: 60000,
});

// Use Auggie
await agentYes({
  prompt: "analyze code patterns",
  cli: "auggie",
  exitOnIdle: 60000,
});
```

### Chat with your agent from any web page

`agent-yes/liagent` is [liagent](https://github.com/snolab/liagent): a
floating chat box for your own web pages (a framework-free custom element),
the hub it talks to (a Cloudflare Durable Object), and the `liagent` CLI that
delivers each message into an agent-yes agent. It needs none of agent-yes's
CLI dependencies, so it bundles cleanly for browsers and Workers.

```typescript
import { connectHub, defineChatBox } from "agent-yes/liagent";
import { chatHub, routeChat } from "agent-yes/liagent/hub";
```

See liagent's README and docs for the hub setup and each framework.

## Implementation

The tool uses `node-pty` to spawn and manage AI CLI processes, with a sophisticated pattern-matching system that:

1. **Detects Ready States**: Recognizes when each CLI tool is ready to accept input
2. **Auto-Responds**: Automatically sends "Yes" responses to common prompts
3. **Handles Fatal Errors**: Detects and responds to fatal error conditions
4. **Manages Process Lifecycle**: Handles crashes, restarts, and graceful exits

Each supported CLI has its own configuration defining:

- **Ready patterns**: Regex patterns that indicate the tool is ready for input
- **Enter patterns**: Patterns that trigger automatic "Yes" responses
- **Fatal patterns**: Patterns that indicate fatal errors requiring exit
- **Binary mapping**: Maps logical names to actual executable names
- **Argument handling**: Special argument processing (e.g., adding `--search` to Codex)

## Dependencies

- `node-pty` or `bun-pty` - For spawning and managing AI CLI processes
- `from-node-stream` - Stream processing utilities
- `sflow` - Functional stream processing
- `terminal-render` - Terminal rendering and text processing
- `phpdie` - Error handling utilities

## Inspiration

This project was inspired by: [Claude Code full auto while I sleep : r/ClaudeAI](https://www.reddit.com/r/ClaudeAI/comments/1klk6aw/claude_code_full_auto_while_i_sleep/)

## Contributing

Contributions from humans and coding agents are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) first: everything in this repository (code,
docs, commits, PRs, issues) is written in English, and only synthetic data may
be committed.

## License

MIT

### Claude stream sessions (preview)

PTY remains the default. When Claude's own arguments request
`--output-format stream-json`, `ay` detects the protocol, records `mode: "stream"`,
and captures NDJSON through pipes in the TypeScript runtime. It does not add
stream flags to a native invocation:

```sh
ay claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages -- "task"
```

`ay --stream claude "task"` is optional shorthand that appends those native
flags (and the stdio permission protocol). There is no config transport default.
Output-only stream invocations are also captured; bidirectional sends require
explicit `--input-format stream-json --replay-user-messages`.

Each session writes normalized `<pid>.events.jsonl`, original `<pid>.native.jsonl`,
and a readable `<pid>.raw.log` under the working directory's `.agent-yes/`.
Stream capture currently requires macOS or Linux. `ay --detach claude ...` starts a
background TypeScript wrapper and prints its registered CLI pid.
Permission requests are recorded; use an explicit Claude permission policy for
unattended sessions until approval commands are available.

For stream sessions, `ay status` and `ay ls --watch` derive state from events.
Permission requests and questions appear as `needs_input`; protocol errors appear
as `stuck`. `ay ls` shows the latest reported cumulative session cost in `COST`
(and `cost_usd` in JSON), with `-` when cost is unavailable.

`ay send <pid> "message"` sends one JSON line and returns success only after
Claude echoes that message's unique ID. Bodies are sent verbatim; sender provenance
stays in mailbox history rather than adding reply instructions to the task. `--interrupt` sends Claude's native
interrupt request before the new message. Receipt timeouts report an uncertain
outcome and never retry automatically. Stream sessions require receipts, so
`--no-wait` and terminal control codes are not supported. `ay tail`, including
follow and `--until`, reads the transcript without terminal wrapping.

A local preview executable such as `aysj` can forward arguments unchanged to a
worktree build. It behaves exactly like `ay`, including the PTY default; its name
does not enable stream capture.

Native stream flags also work after the wrapper separator, for example
`ay --detach claude -- -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages --model haiku "task"`.
The initial stream task is passed verbatim, without PTY init-message envelopes.
The registry mirrors active/idle turn transitions, and event files preserve stream
identity when an older registry writer drops the transport field.

Successful CLI exit also cleans up its detached process group, including remaining
descendants that inherited the output pipes.

`ay status` uses the same normalized stream state and pending question as `ay ls`,
including permission requests. Output-only native stream invocations forward piped
stdin unchanged and preserve EOF; they do not convert text input into JSON messages.

### Universal NDJSON auto-detect & precompiled Wasm adapters (`wasmi`)

The Rust runtime handles `--stream` and native NDJSON invocations (`claude`, `codex`,
`opencode`, `pi`, `cursor`, `amp`, `qwen`, `gemini`) directly, and also auto-detects
NDJSON on line 1 for any PTY-launched agent — promoting the session to `mode: "stream"`
and rendering an inline interactive TUI (preserving native scrollback) plus a structured
chat/tool/permission view in the WebUI (`GET /api/events/:kw`).

To add or override NDJSON parsing and interactive stdin encoding for any custom agent
without recompiling `ay` or bundling a JS engine, drop a precompiled `.wasm` adapter
(ABI v1, executed in a fuel-metered `wasmi` sandbox) into `~/.agent-yes/adapters/` or
`<repo>/.agent-yes/adapters/` (or set `AGENT_YES_ADAPTERS_DIR`). See
[docs/wasm-adapters.md](docs/wasm-adapters.md) and
[examples/wasm-adapter/](examples/wasm-adapter/).

### Run in a separate Git worktree

```sh
ay --worktree=admin claude -- "build the admin page"
ay worktree rm admin
```

This creates or reuses `.agent-yes/.worktrees/admin` on branch `admin`, refuses
a live agent already working there, and keeps the primary checkout clean via
Git's local exclude file. Removal requires a clean, idle worktree whose commits
are merged into the invoking checkout. Dependencies are installed manually; see
[managed worktrees](docs/worktrees.md) for watcher exclusions and safety checks.
