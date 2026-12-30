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

### Whose settings it uses

The user's own, never those of a `.env` file in the directory `ay` is started
in. bun puts that directory's `.env` files into the environment before `ay`
runs, so the check and the install are started outside the directory and without
those values (`ts/ownEnv.ts`). So is everything else that is installed for the
whole machine or runs on after a command:

- the runner's download, the process manager and portless that `ay serve` installs,
  an agent CLI installed with `--install`, the WebRTC addon;
- the process manager itself, what it is asked to run (the daemon of
  `ay serve install`, the scheduler of `ay schedules`, an `ay schedule`), and the
  tray;
- `ay notifyd` and the hub of `ay ext up`. They belong to one agent-yes home, so
  they keep `AGENT_YES_HOME`, and the hub its port and path, from a `.env` file
  too.

So does what `ay` runs for itself: `git`, `ps`, `gh`, the user's editor, the
browser that opens a console link, and the clone and setup of a repository for
`ay ws` or a console. None of them is looked for in a project's
`node_modules/.bin`. `ay box`, and `ay prune --worktrees`, which cleans up after
it, go further: nothing that they run outside the container gets a value of a
`.env` file, and the box's preferences are the user's.

Whose a variable is, only Linux tells: it shows what a process was started with. So
there a value that the user has exported stays theirs, though a `.env` file has the
name too. macOS and Windows do not tell, and such a name counts as the file's. That
is so on every system for a proxy, a certificate, a home or cache directory and the
settings of npm and bun: a program that runs on bun and starts `ay` may have had them
from the file itself. A line that is commented out names nothing.

`ay`'s own requests go through the user's proxy or none, and check certificates
unless the user's shell says otherwise (`ts/ownFetch.ts`). When one fails, the
error names the proxy settings of a `.env` file that it did not use. A bun before
1.4.3 cannot be told to use none for `https:`. If only the file names a proxy, the
request goes through it there: that proxy learns the server's name and no more,
since the certificate is checked.

Another `ay` that one starts, such as the daemon or the helper that asks other
machines for their agents, gets the values of the file as well, since an agent may
be behind it. But it gets them under other names, and gives them their own back
once it runs (`selfEnv` in `ts/ownEnv.ts`, `take_back` in `rs/src/own_env.rs`).
Before the first line of a program runs, the system and bun have already gone by
such variables: which libraries and files to load, which certificates to trust,
where to look a host name up. agent-yes's own settings do none of that and keep
their names.

An agent gets the values under their own names, as before, and so do the programs
that it starts and the user's spawn hook. For them they do all that a variable can
do. The native `ay` holds them back again from the JavaScript that it starts; the
commands that are JavaScript from the start (`agent-yes`, `cy`) cannot do that for
themselves.

A new start of a program, or a new request, that forgets this fails a test that
reads the sources (`ts/ownSources.spec.ts`).

A version without all this that has updated itself starts the new one with every
value and cannot say whose they are. That start goes by the `.env` files, as on
macOS, and so may an `ay` that its agents run.

`ay serve`, `ay share` and `ay setup` are about the one daemon that serves every
directory. They take none of agent-yes's settings (`AGENT_YES_*`, `AY_*`,
`CODEHOST_*`, `CF_TURN_*`) from a `.env` file, and stderr names those they left
out: export a setting in your own shell to use it. (Inside an agent, a variable
that agent got from a `.env` file stays one.) On macOS and Windows a file's own
`AGENT_YES_NO_UPDATE` counts there as well, because nobody can tell whose it is.
The installed daemon works in the user's home, so that is where a relative
directory asked for in the console is.

Older versions registered a daemon with the settings of a `.env` file. Nobody can
tell those from the user's any more, so they stay, but for the ones that name a
program; `ay serve install` says which of them a `.env` file has too, and how to
drop them. oxmgr or pm2 itself keeps the environment it was first started with
until it is restarted.

Other commands do take agent-yes's settings from a `.env` file, and an agent gets
all of its values, as before. There are three exceptions. The address that `ay
callback` gives to others and those that feedback and a visitor of the `ay ext` page
are sent to (`AGENT_YES_CALLBACK_BASE`, `AGENT_YES_FEEDBACK_URL`, `AY_EXT_HOSTED`)
are the user's. The settings that name a
program or a file of agent-yes's own, such as `AGENT_YES_CACHE_DIR` (`PROGRAMS` and
`SCHEDULES` in `ts/ownEnv.ts`), count for no command and reach no agent. And an
agent that a daemon starts does not get the agent-yes settings that the daemon
left out.

npm hands the settings of a project's `.npmrc` on to what it starts (`npm run`,
`npx`), as variables that look like the user's. None of them reaches what runs on
after a command. An install gets those that are the user's.

Where the two cannot be told apart, nothing is installed, and once per registry
check stderr says why and which command to run in another directory. That is so
when npm started `ay` in or below a project whose `.npmrc` sets something that
could decide an install, such as a registry, and when a `.env` file names a
variable of this kind that `ay` was started with: a proxy, npm's settings, a home
directory, or one that the user's `~/.npmrc` names (a registry's token, say). On
macOS and Windows any that is set may be one.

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
- `ts (no rust build for <platform>)` where no runner is built (32-bit ARM, for
  one), `ts (rust download refused)` for a day after
  [the download](#the-runners-download) was not this version's, and
  `ts (rust lookup failed)` when looking for it fails: such a launch runs the
  TypeScript loop.

A version query prints this one line and nothing else, whatever else is on the
command line, and never fails.

The Rust binaries name their own build in `--version`: `ayrs 1.320.0 rust (release)`
for the serve daemon and `agent-yes 1.320.0 rust (release)` for the agent runner
(the binary itself, not the `agent-yes` command, which is the TypeScript CLI), or
`rust (debug)` for a debug build.

### The runner's download

The native runner is in the platform package that npm installs beside `agent-yes`.
Where that is missing (optional dependencies left out, say), the first launch
downloads this version's release archive from GitHub into the cache directory.
`agent-yes` carries the SHA-256 of the binaries of its platform packages
(`dist/native-sha256.json`, written when the release is packed). When a binary of
the archive is not the one in the list, nothing of it is installed: stderr says so,
launches run the TypeScript loop, and the download is tried again after a day.

The archives and the packages are made by different jobs of one build. Before a
release is published, its platform packages and its archives are compared with the
list (`.github/scripts/check-archives.mjs`), and those of a stable release again once
npm lists it: a later build of its tag leaves them alone from then on. When the job
that publishes runs again, it compares them with the list of the package on npm. The
beta that each push publishes has no list and takes the download as it comes.

### Opt-out

Set `AGENT_YES_NO_UPDATE=1` to skip the auto-update check entirely. Exported in
your own shell it counts in every directory: a `.env` file cannot take it back.
