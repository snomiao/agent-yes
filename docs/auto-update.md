# Auto-Update Approaches

Comparison matrix for checking and applying updates to `agent-yes` on every run.

## Approach Matrix

| Approach                                   | Startup delay | Auto-installs | TTL cache | Network-safe | Shows notice | Timing     | Complexity |
| ------------------------------------------ | ------------- | ------------- | --------- | ------------ | ------------ | ---------- | ---------- |
| **A. Notify-only** (current `--version`)   | none          | ❌            | ❌        | ✅           | ✅           | on demand  | low        |
| **B. Blocking check + notify**             | ~3s           | ❌            | ❌        | ✅           | ✅           | before run | low        |
| **C. Blocking check + auto-install**       | ~3s + install | ✅            | ❌        | ✅           | ✅           | before run | medium     |
| **D. Background check + notify after run** | none          | ❌            | ❌        | ✅           | ✅           | after run  | low        |
| **E. TTL-cached check + notify**           | none          | ❌            | ✅        | ✅           | ✅           | after run  | medium     |
| **F. TTL-cached check + auto-install** ✅  | none          | ✅            | ✅        | ✅           | ✅           | after run  | medium     |
| **G. update-notifier package**             | none          | ❌            | ✅        | ✅           | ✅           | after run  | low (dep)  |

## Decision: Approach F — TTL-cached background check + auto-install after run

### Rationale

Modern tools (Claude Code, Bun, Rust/cargo) auto-update transparently. Agent-yes does the same:

1. **No startup delay** — the npm registry fetch starts in the background while the agent runs.
2. **Auto-installs** — transparent update applied after the agent session ends.
3. **TTL cache (1 hour)** — avoids hammering npm registry; checks at most once per hour per user.
4. **Network-safe** — all errors are silently swallowed; missing network never breaks the tool.
5. **Transparent** — prints update message to stderr so user knows what happened.

### Flow

```
agent-yes start
  │
  ├─ [background] fetch registry.npmjs.org/agent-yes/latest   ← no delay
  │
  ├─ [main] run agent (claude / codex / …)
  │
  └─ [after run] if newer version found:
        - print "Updating agent-yes x.y.z → x.y.z+1 …"
        - install it with the package manager that installed this copy (see below)
        - print "Updated. Next run will use x.y.z+1."
```

### Cache file

Stored at `~/.cache/agent-yes/update-check.json`:

```json
{ "checkedAt": 1700000000000, "latestVersion": "1.68.0" }
```

TTL: 1 hour (`3_600_000` ms). Cleared automatically when a new version is installed.

### Which package manager installs the update

The one whose global install this copy is, decided by where the package sits
(`ts/globalInstaller.ts`), never by what runs it: every command is
`#!/usr/bin/env bun`, so bun runs an npm install too, and bun's installer
exports `BUN_INSTALL` for anyone who has bun at all.

| Package is in                                                                                                                                      | Update runs                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `<BUN_INSTALL>/install/global/node_modules/` (or `BUN_INSTALL_GLOBAL_DIR`)                                                                         | `bun add -g <name>@<version>`     |
| `<prefix>/lib/node_modules/`, with its command in `<prefix>/bin` (Windows: `<prefix>\node_modules\`, `<command>.cmd` in `<prefix>`)                | `npm install -g <name>@<version>` |
| pnpm's global install: named by a command shim in `<PNPM_HOME>/bin` (pnpm 11) or `<PNPM_HOME>` (pnpm 10), or under `global/<n>/.pnpm/`             | `pnpm add -g <name>@<version>`    |
| anywhere else: npx/bunx cache, `pnpm dlx` (in pnpm 11, in the same store as global installs, but without a shim), a project's `node_modules`, yarn | nothing                           |

`<name>` is the package installed (`agent-yes` or `claude-yes`, which ship the
same commands); the latest version is always read from `agent-yes`.

An install the user cannot write to (an npm prefix owned by root, run by
someone else) is not attempted. Once per registry check, stderr says which
command updates it.

After the install, npm and bun have replaced the package in place, so the
running command restarts on the new version. pnpm puts the new version beside
the old one, so the run continues on the old version and the next one starts
the new.

`agent-yes --version` names the install the same way (`installLabel`):
`bun`, `npm` or `pnpm` for a global install; `npx`, `bunx`, `pnpm dlx`
(pnpm 10's dlx cache), `pnpm` (pnpm 11's store without a global command: its
dlx, or a project on the global virtual store), `yarn` (yarn classic's global
directory; named, never updated), `project`, or `unknown`; `git` or `source`
for a checkout.

After the install it says what runs: `ay --version` is the TypeScript CLI, so
`ts`, then what runs the agents it starts (`agentRuntime`):

```
agent-yes v1.319.3 (npm) ts; agents run in rust (release)
```

The note is about the launch this very command line would be, read the way a
launch reads it: `--no-rust --rust` runs Rust (the last one counts), and a flag
after the CLI word (`ay claude --no-rust`) is the CLI's own.

- `rust (release)` is the binary from the platform package or a download (always
  release builds), `rust (debug)` or `rust (release)` a checkout's own
  `rs/target/<profile>` build, and `rust (release, downloaded on first run)` when
  there is none yet.
- `ts` with `--no-rust`.
- `ts (stream)` with `--stream`, and for claude asked for
  `--output-format stream-json`: the TypeScript stream runner. A `defaultArgs` in
  a config file that adds that flag is not looked at, since a version query
  reads no config.
- `ts (no rust build for <platform>)` where no runner is built (Windows on
  arm64, for one), and `ts (rust lookup failed)` when looking for it fails: such
  a launch runs the TypeScript loop.

A version query prints this one line and nothing else, whatever else is on the
command line, and never fails.

The Rust binaries name their own build in `--version`: `ayrs 1.320.0 rust (release)`
for the serve daemon and `agent-yes 1.320.0 rust (release)` for the agent runner
(the binary itself, not the `agent-yes` command, which is the TypeScript CLI), or
`rust (debug)` for a debug build.

### Opt-out

Set `AGENT_YES_NO_UPDATE=1` to skip the auto-update check entirely.
