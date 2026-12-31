# `ay` as the native front door: the rules

This page is the reference for the native front door of the npm command `ay`:
the code at the top of `main()` of the cargo bin `agent-yes` that runs when that
binary is the command `ay`. It decides whether the binary answers itself (the
version line), starts an agent in its own process (a plain agent start inside a
strict set), or hands the command line back, unchanged, to the package's
JavaScript entry `dist/agent-yes.js`.

**You were sent here by a failing test.** The tests of `ts/frontDoor/` pin the
front door to the JavaScript it stands in for:

- `tests/fixtures/front-door/sources.txt` holds a hash of every file whose logic
  the front door re-implements (the last column of each rule below names the
  lines it mirrors). When one of them changes, read its diff beside the rules
  here. If a rule is affected, change this page, `ts/frontDoor/reference.ts` and
  (from pull request B on) `rs/src/front_door.rs` together. Then run
  `bun ts/frontDoor/corpus.ts --write` and commit the fixtures it rewrites.
- `decisions.jsonl` out of date: a table or a function the reference calls has
  changed (a new subcommand word, a new option of `ts/parseCliArgs.ts`, a CLI in
  `default.config.yaml`). Regenerate as above; read the diff of the fixture: a
  new word adds lines, it must not change others.
- `unsound`: the reference decided `native` for a command line on which the
  launcher's own code (the oracle) would print, exit, throw or start something
  else. The grammar is then too wide and is narrowed. The oracle is never bent.
- `the state rules, by hand`: a table in `reference.spec.ts`, written from the
  rules below and not generated, gives the decision of `ay claude` for every
  value of every probe, and the winner where two rules hold at once. The oracle
  cannot see a state rule (it checks the command line, `AGENT_YES_UPDATED` and
  the migration marker only), and the fixture is the reference's own output, so
  this table is what catches a state rule that was dropped or moved. Regenerating
  the fixture does not make it pass: change the rule here first, then the table.

## How it is proven

| File | What it is |
| --- | --- |
| `ts/frontDoor/reference.ts` | `decide`, the rules below in TypeScript, calling the launcher's own functions wherever the launcher has one; `oracle` and `unsound`, which check every native decision against `ts/cli.ts`'s own steps; the predicates behind the probes |
| `ts/frontDoor/corpus.ts` | the generator of the fixtures (`bun ts/frontDoor/corpus.ts --write`): deterministic, seeded, ids from content |
| `ts/frontDoor/reference.spec.ts` | fixtures up to date, every decision sound, the tables equal to the Rust ones, the mirrored sources unchanged, the probe vectors equal to the launcher's functions where it has them |
| `tests/fixtures/front-door/decisions.jsonl` | command lines and states with their decision; the Rust front door must reproduce every line |
| `tests/fixtures/front-door/probes.json` | vectors for the predicates behind the probes (versions, the update check, the install label on real trees, the spawn gate, the pid index, config files, the JSON-with-comments test, `.env` files, bun's start, the home directory, the executable's directory, `path.resolve`) |
| `tests/fixtures/front-door/sources.txt` | `<sha256>  <path>` of each mirrored file, `\r\n` read as `\n` |
| `tests/fixtures/front-door/banner.json` | the measurement of the banner line (below) |
| `tests/front-door/e2e.ts`, `stand-in-cli.py`, `pty-run.py` | the end-to-end comparison: an installed package laid out in a temporary directory, two legs with homes and working directories of their own, a stand-in `claude` that records the process it was started as; the entry check |
| `ts/tests/front-door-e2e.spec.ts` | runs `e2e.ts` on Linux (and on macOS where a runner is built) |
| `tests/front-door/measure-banner.ts` | the banner measurement |

The fixtures are generated files: `.gitattributes` keeps them LF on every
checkout, `.oxfmtrc.json` keeps the formatter off them, and `ts/frontDoor/**`
is outside the coverage gate (`vitest.config.ts`). None of it ships: the
package's `files` list names `ts/*.ts`, not `ts/frontDoor/`.

When `rs/src/front_door.rs` exists, `reference.spec.ts` reads these literal
arrays from it as text and requires them equal to the reference's tables:
`KNOWN_FLAG_NAMES` (T6, as a set), `PRE_TOKENS` (the tokens of T5, in order,
a joined form written with its `=`), `ANYWHERE_TOKENS` (T4), `ENV_FILE_MODES`
(T7), `BUN_ENV_PREFIXES` (T8) and `PATTERN_KEYS` (T9). T3 is compared now, with
`SUPPORTED_CLIS` of `rs/src/supported_clis.rs`, as a set (the two files list the
names in different orders). T1 and T2 are `cli::SUBCOMMANDS` and
`cli::MANAGER_SUBCOMMANDS`, pinned by `ts/subcommandMirror.spec.ts`.

## How to read the rules

Citations: `AY:` is this repository (line numbers of `856f4a0`, v1.320.2; the
files may have moved since, which is what `sources.txt` catches). `RF:` is
rustify (`snomiao/rustify`) on `releases/v1`, `V5:` its launcher v5
(`templates/npm/launcher.cjs`, hand-back helper v8 `templates/rust/js_fallback.rs`).
Section numbers 2 to 6 are on this page. Numbers 7 to 15 point into the
phase-1 specification this page was taken from; what of it is code lives in
`ts/ayScript.ts` and `ts/nativeMigration.ts` (7), `rs/` (8, pull request B),
`.github/workflows/rust-build.yml` (9) and the files above (10).

## Words

- **front door**: the code at the top of `main()` of the cargo bin `agent-yes` that runs when the
  binary is the npm command `ay`.
- **runner**: the rest of the same binary, today's `agent-yes` agent runner.
- **hand back**: start the package's JavaScript entry `dist/agent-yes.js` with the unchanged
  arguments, and become it (Linux, macOS) or wait for it (Windows).
- **root**: the directory of the installed npm package `agent-yes` (it holds `package.json`,
  `dist/`, and in the packed package `rustify/`).
- **`<pp>`**: the platform package `node_modules/agent-yes-<key>`; **`<cd>`**: the commands
  directory `<cache>/agent-yes/bin/<version>/commands-<hash>/` of launcher v5.
- **home_js**: the home directory as the JavaScript sees it (`os.homedir()`): the value of `HOME`
  on Linux and macOS, of `USERPROFILE` on Windows, when set and not empty. Otherwise it is
  *unknown* (rule G2 hands back).
- **ay_home**: `AGENT_YES_HOME` when that variable is set, else `<home_js>/.agent-yes`
  (`AY:ts/agentYesHome.ts:18-20`, `AY:ts/globalPidIndex.ts:101-107`,
  `AY:ts/workspaceConfig.ts:64-66`).
- **cwd**: `std::env::current_dir()`.
- **CLI name**: one of the 21 names of table T3.
- **today's path**: bun starts `dist/agent-yes.js` (`AY:package.json:34`), `ts/cli.ts` runs, and
  for an agent start it replaces itself with the runner by `execve` (`AY:ts/cli.ts:322-325`).


## 2. Who am I

The same file is three things: the npm command `ay`, the runner that the JavaScript starts, and a
plain binary that `cargo install` or a download put somewhere. The role is decided once, by the
first statements of a plain `fn main()` in `rs/src/main.rs`, before the tokio runtime exists,
before `cli::maybe_delegate_subcommand()`, while the process has one thread. There are three
roles: **Command** (which carries its root and the way the root was found), **Orphan** and
**Standalone**.

### 2.1 Constants (in `rs/src/front_door.rs`)

```rust
/// npm command -> JavaScript entry, relative to the package root. Phase 1: one row.
pub const COMMANDS: &[(&str, &str)] = &[("ay", "dist/agent-yes.js")];
/// The file name of this binary in the platform package: the value of
/// `rustify.bins.ay` in package.json and NATIVE_RUNNER in ts/rustBinary.ts:66.
pub const RUNNER_FILE: &str = "agent-yes-native";
/// The only package this binary is a command of.
pub const PACKAGE_NAME: &str = "agent-yes";
```

`js_fallback::ROOT_ENV` is `"AGENT_YES_PACKAGE_ROOT"`, the same string as `rustify.rootEnv` in
package.json.

Words used below:

- A *stem* is the file name without a trailing `.exe`, the `.exe` compared without regard to
  case and removed on Windows only.
- `exe` is `std::env::current_exe()`; on Linux and macOS it is replaced by
  `std::fs::canonicalize(exe)` when that succeeds (macOS reports the path the command was
  started through: `V5:templates/rust/js_fallback.rs:139-143`). `exe` is *unknown* when
  `current_exe()` fails (Linux without `/proc`). `dir` is `exe.parent()`.
- The *marker* is there when `dir/package.json` is a file. It is `rustify/package.json`, which
  the packer writes beside the launchers (`RF:templates/npm/pack.mjs:316-318`).
- `dir` is a *commands directory* when its name starts with `commands-`. Its *record* is the
  file `dir/package-root`: at most 64 KiB, UTF-8, one trailing `\n` or `\r\n` removed, an
  absolute path (`V5:templates/rust/js_fallback.rs:115-130,184-193`).
- The *variable* is `AGENT_YES_PACKAGE_ROOT`. It is *valid* when its value `V` is not empty and
  `V/package.json` is a file.

### 2.2 The rules, in order

**W1, a root by place.** Exactly as the hand-back helper v8 finds it
(`V5:templates/rust/js_fallback.rs:163-180`, `root_beside`):

- (a) the marker is there and `dir.parent()/package.json` is a file: the root is `dir.parent()`.
  This is `<root>/rustify/ay`, the hard link the launcher makes on Linux and macOS.
- (b) else, `dir` is a commands directory, its record reads as a path `R`, and `R/package.json`
  is a file: the root is `R`. This is `<cd>/ay[.exe]`.

If a root was found: when the stem of `exe` is a name in `COMMANDS`, the role is
**Command { root, name, by: Place }**; otherwise it is **Standalone** (a file somebody copied or
renamed into that directory). No further rule is tried.

**W1c, a command's place without a root.** No root was found by W1, the stem of `exe` is a name
in `COMMANDS`, and the marker is there or `dir` is a commands directory. The file is a command by
its place and by its name, and only its package is missing. Then:

- the variable is valid: the role is **Command { root: V, name: stem of exe, by: Env }**. npm's
  and pnpm's rewritten scripts set the variable before they start the file
  (`V5:templates/npm/launcher.cjs:735-738,765-767`), and the helper takes it in the same state
  (`V5:templates/rust/js_fallback.rs:148-151`), so a lost record under those scripts costs
  nothing;
- otherwise the role is **Orphan { exe, name, detail }**, where `detail` is the first of these
  that applies, with every path written by `Path::display()`:
  - the marker is there: `<dir.parent()>/package.json is missing`;
  - the record cannot be read as specified in 2.1: `the record <dir>/package-root cannot be read`;
  - else: `the record <dir>/package-root names <R>, which holds no package.json`.

No further rule is tried.

**W2, when `exe` is unknown.** Take `argv[0]`. If it holds a path separator it is the candidate;
else search the directories of `PATH` for it (an empty entry means the cwd; on Windows with
`.exe` appended when it has no extension) and take the first regular file. Canonicalize the
candidate and apply W1 and W1c to it in place of `exe`. A Command found this way has
`by: Argv0`. Without a candidate, or without a result of W1 or W1c, go on with W3.

**W3, the launcher's variable.** The variable is valid, the stem of `argv[0]` is a name in
`COMMANDS`, and (`exe` is unknown, or the stem of `exe` equals `RUNNER_FILE`): the role is
**Command { root: V, name: stem of argv[0], by: Env }**. This is the launcher starting the
platform package's file under the command's name: it sets the variable and passes
`argv[0] = <command>` (`V5:templates/npm/launcher.cjs:1666-1669,1702-1710`).

**W4.** Otherwise the role is **Standalone**.

Why `argv[0]` is trusted in W3 and not in W1: the JavaScript's identity today is the script the
command link resolves to, so a user's own link under another name (`a -> ~/.bun/bin/ay`) still
runs `dist/agent-yes.js`. The file's place gives the same answer. `argv[0]` is the only thing
that tells a launcher start from a runner start when both run the very same file from the
platform package.

Why W1c exists: a file at a command's place is reached through a link, a shim or a script named
`ay`. If it took itself for the plain runner, a subcommand would be delegated to `ay` on PATH,
which is that link, shim or script again (2.5, and L6 in 4.7).

### 2.3 Which rule fires where

| Start | File the system runs | `argv[0]` | The variable | Role |
| --- | --- | --- | --- | --- |
| Linux, macOS; bun or npm; every run after the first | `<root>/rustify/ay` (hard link) | as typed | not set | Command, W1a |
| the same, first run after an install or upgrade (launcher links, then starts its own path) | `<root>/rustify/ay` | `ay` | set | Command, W1a |
| Linux, macOS; the launcher cannot rewire (1.3, item 7): every run | `<pp>/bin/agent-yes-native` | `ay` | set | Command, W3 |
| pnpm, any system, after the first run | `<cd>/ay[.exe]` | the path | set by pnpm's rewritten script | Command, W1b |
| pnpm, first run | `<cd>/ay[.exe]` | `ay` | set | Command, W1b |
| pnpm, no usable cache directory: every run | `<pp>/bin/agent-yes-native[.exe]` on Linux and macOS; on Windows the JavaScript (section 12, item 2) | `ay` | set | Command, W3 |
| Windows, bun, after the first run | `<cd>\ay.exe` through bun's `.bunx` | as the shim gives it | not set | Command, W1b |
| Windows, npm, after the first run | `<cd>\ay.exe` through `ay.cmd` / `ay.ps1` | the path | set by the script | Command, W1b |
| any; `<cd>/ay[.exe]`, record lost or unreadable, started by npm's or pnpm's script | `<cd>/ay[.exe]` | the path | set, valid | Command, W1c |
| pnpm; the package directory was moved or removed, `<cd>` is still there | `<cd>/ay` | the path | set, names a directory without `package.json` | **Orphan**, W1c |
| Windows, bun; the record is gone or names a directory that is gone | `<cd>\ay.exe` | as the shim gives it | not set | **Orphan**, W1c |
| Linux, macOS; `<root>/package.json` is gone while `<root>/rustify/ay` is there (a package being replaced) | `<root>/rustify/ay` | as typed | not set | **Orphan**, W1c |
| Runner started by the JavaScript, Linux and macOS | `<pp>/bin/agent-yes-native` | that full path (`AY:ts/execReplace.ts:49`) | not set (the hand-back removed it) | Standalone, W4 |
| Runner started by the JavaScript, Windows | `<agent-yes cache>\bin\<version>\agent-yes-win32-<arch>.exe` (`AY:ts/rustBinary.ts:149-190,366-371`) | that full path | | Standalone, W4 |
| Runner from the GitHub release | `<cache>/agent-yes/bin/<version>/agent-yes-<platform>` or `<root>/bin/…` (`AY:ts/rustBinary.ts:257-274`) | that full path | | Standalone, W4 |
| `cargo install`, a dev build | `~/.cargo/bin/agent-yes`, `rs/target/…/agent-yes` | | | Standalone, W4 |

On Windows the runner copy and the commands directory share the parent
`<cache>\agent-yes\bin\<version>\` when neither `RUSTIFY_CACHE_DIR` nor `AGENT_YES_CACHE_DIR` is
set (`AY:ts/rustBinary.ts:205-219`, `V5:templates/npm/launcher.cjs:978-989`). They are told apart
by the directory name: only a directory named `commands-…` makes a command's place.

Not in the table, on purpose: a native copy inside the package on Windows
(`<root>\rustify\ay.exe`, what launcher v5 at `79aa9a5` still makes where it cannot use a
commands directory: `V5:templates/npm/launcher.cjs:1637-1643`). Section 12, item 2 excludes that
layout, and the pipeline checks that it does not occur (9.5, item 3). A binary that found itself
there would be a Command by W1a, and every rule of this document would hold for it; what would
not hold is the reason the commands directory exists (a running image inside the package during
an update, 4.3).

### 2.4 What each role does

- **Command**: the front door runs (section 3). It never reaches `cli::maybe_delegate_subcommand`.
- **Orphan**: writes one line to stderr, ignoring a write error, and exits 127:

  ```
  agent-yes: this `<name>` (<exe>) is a command of the npm package agent-yes, but the package is not where it should be: <detail>. Install agent-yes again with the package manager that installed it (bun i -g agent-yes, npm i -g agent-yes, or pnpm add -g agent-yes).
  ```

  It reads no argument, starts no process, writes no file and never becomes the runner: not for
  `--version`, not with `AGENT_YES_NO_NATIVE`. 127 is what the launcher's own script returns for
  a binary that is gone (`V5:templates/npm/launcher.cjs:741,781`) and what the runner returns
  when it cannot delegate (`AY:rs/src/cli.rs:197`).
- **Standalone**: exactly today's runner: `maybe_delegate_subcommand`, `warn_cwd_passthrough`,
  `parse_args`, the agent. The only change is the self-check in `delegate_to_js` (section 8.3).
  Nothing in the environment is touched.

### 2.5 When it cannot tell

Three cases, and none of them guesses.

- The file is not at a command's place, or not under a command's name: **Standalone**. The
  binary never takes itself for the command on a guess: a wrong guess would hand a runner start
  back to the JavaScript, which starts the runner again.
- The file is at a command's place under a command's name and its package cannot be found:
  **Orphan**. It never takes itself for the runner either: that would run the raw arguments
  without one step of the JavaScript (`-c` would reach claude, an unknown first word would start
  an agent, a nested start would block its parent, and on Windows an agent would start natively,
  which rule S1 forbids), and a subcommand would be delegated to the very thing that started it.
- `current_exe()` fails and `argv[0]` leads nowhere: **Standalone**, in which `delegate_to_js`
  refuses to start anything (8.3, step 4).

### 2.6 The root is used for

`<root>/package.json` (rule G3), `<root>/.git` (G3), `<root>/dist/agent-yes.js` (hand-back),
`<root>/dist/.agent-yes.config.*` (S10), and the install label (section 5).

## 3. The decision function

### 3.1 Where it lives

`rs/src/front_door.rs` holds the pure part: the tables, `decide`, `build_rust_args`, and the
predicates of sections 5 and 6 over injected inputs. `rs/src/front_door_os.rs` holds everything
that touches the process: the role (section 2), the real probes, the hand-back (section 4). The
split is what lets the fixture of section 10 drive `decide` and keeps the coverage floor of
`AY:.husky/pre-commit:48-51` reachable (`front_door_os.rs` and `js_fallback.rs` are added to
`exclude-files` in `AY:rs/tarpaulin.toml:3-15`; their tests still run). What that exclusion
leaves unproven, the real probes, is proven by running the built binary through every state
(10.6, "The hand-back matrix").

```rust
pub enum Outcome {
    /// Print this text on stdout and exit 0.
    Answer(String),
    /// Run the runner in this process with exactly these arguments.
    Native(Vec<String>),
    /// Start dist/agent-yes.js with the unchanged arguments.
    HandBack(Reason),
}

/// `command` is the name from the role ("ay"). `args` are the user's arguments, argv[1..].
/// `probes` answers every question about the environment, the files and the terminal.
pub fn decide(command: &str, args: &[String], probes: &dyn Probes) -> Outcome;
```

`decide` reads nothing by itself and writes nothing. The trait `Probes` has one method for each
field of the `Probes` object of section 10.2, with the same meaning and the same set of values;
the real implementation (in `front_door_os.rs`) computes each at most once. A probe is asked only
when a rule needs it, in the order of 3.5. `Reason` is an enum whose text form is the reason code
given with each rule; the codes are part of the fixture.

### 3.2 Inputs

The front door may read what follows. It must not write, create or delete any of it.

- **argv**: `std::env::args_os()`.
- **the command name** from the role.
- **environment**: every entry, to see whether it is UTF-8 (rule G6); `AGENT_YES_NO_NATIVE`,
  `AGENT_YES_PACKAGE_ROOT`, `RUSTIFY_HANDBACK_TRACE`, `HOME`, `USERPROFILE`, `NODE_ENV`,
  `XDG_CONFIG_HOME`, every name beginning `BUN_`, `NODE_`, `MIMALLOC_` or `ICU_`, on macOS every
  name beginning `DYLD_`, `VERBOSE`, `DEBUG`, `DIAGNOSTICS`, `AGENT_YES_NO_EXEC`,
  `AGENT_YES_TRAY`, `AGENT_YES_PID`, `AGENT_YES_ATTACH`, `AGENT_YES_MAX_AGENTS`,
  `AGENT_YES_MIN_FREE_MB`, `AGENT_YES_HOME`, `AGENT_YES_NO_UPDATE`, `AGENT_YES_UPDATED`,
  `AGENT_YES_NO_CWD_WARN`, `AGENT_YES_NO_INFER_PARENT`, `BUN_INSTALL_GLOBAL_DIR`, `PNPM_HOME`, and
  for the hand-back only
  `PATH`, `PATHEXT`, `BUN_INSTALL`.
- **files and states**: `<root>/package.json`, `<root>/.git`; in the cwd `bunfig.toml`, the
  names of table T7, `.agent-yes.config.{json,yml,yaml}`, `.agent-yes/config.ts`,
  `node_modules/.agent-yes/config.ts`; in the cwd and every directory above it `package.json`,
  `tsconfig.json`, `jsconfig.json`; under home_js `.bunfig.toml`, `.agent-yes` (is it a
  directory), `.agent-yes/native-migration-1`, `.agent-yes/config.ts`,
  `.agent-yes.config.{json,yml,yaml}`, `.cache/agent-yes/update-check.json`;
  `$XDG_CONFIG_HOME/.bunfig.toml`; `<root>/dist/.agent-yes.config.{json,yml,yaml}`; the three
  config names in the directory of the executable; `<ay_home>/config.json`,
  `<ay_home>/pids.jsonl`; for the install label and the update predicate the command files the
  package managers wrote (section 5.2) and the write permission of two directories; whether the
  processes named in `pids.jsonl` are alive (`kill(pid, 0)`); what kind of file stdout is
  (`isatty(1)`, and `fstat(1)` if 10.7 asks for it).

### 3.3 The three outcomes

| Outcome | What the process does next |
| --- | --- |
| `Answer(text)` | remove `RUSTIFY_HANDBACK_TRACE`, and `AGENT_YES_PACKAGE_ROOT` when it names this root, from its own environment; write `text` to stdout with `write_all`, ignoring a write error (as `console.log` under bun: `RF:templates/rust/js_fallback.rs:50-59`); exit 0 |
| `Native(vector)` | apply the clap check of 3.7; remove the same two variables from its own environment (so that neither the agent nor any other child of the runner inherits them); continue as the runner with `vector` (section 8.1) |
| `HandBack(reason)` | section 4 |

### 3.4 The tables

One copy of each table exists in Rust. The TypeScript reference derives the same table from the
launcher's own code, and a test fails when the two differ (section 10.3), so they cannot drift.

**T1, shared subcommand words (46)**: `cli::SUBCOMMANDS`, `AY:rs/src/cli.rs:22-69`, the mirror of
`AY:ts/subcommands.ts:747-794`:
`ls ls-refresh list ps usage status whoami on-idle result notify notifyd cat tail head hist history send
send-drain submit msgs key select spawn attach stop exit restart note todo ask answer ch channels
term widget mint serve tray schedule remote expose callback reap gc dsh-legacy help`.

**T2, manager-only subcommand words (12)**: `cli::MANAGER_SUBCOMMANDS`, `AY:rs/src/cli.rs:76-90`,
the mirror of `AY:ts/subcommands.ts:768-783`: `box fleet setup worktree ws schedules sched cron read
share connect kill`. (`ay box …` is handled in `ts/cli.ts` right after the version fast path; the
front door hands it back like any subcommand.)

The front door uses these two constants and holds no copy. They stay in their literal form
(`pub const NAME: &[&str] = &[ … ];`) because two tests read the file as text
(`AY:ts/subcommandMirror.spec.ts:32-63`, `AY:ts/subcommands.spec.ts:249-276`).

**T3, CLI names (21)**: `supported_clis::SUPPORTED_CLIS`, `AY:rs/src/supported_clis.rs:23-44`:
`claude glm pi agy codex codex-cloud codex-ds codex-ds-direct copilot cursor grok qwen auggie amp opencode dsh
dsh-tui dsh-legacy bash cmd powershell`. They equal the `clis:` keys of `default.config.yaml`,
which is what `SUPPORTED_CLIS` is in the JavaScript when no config file adds a name
(`AY:ts/SUPPORTED_CLIS.ts:1-3`, `AY:ts/index.ts:178-182`); rule S10 hands back when a config file
adds one.

**T4, tokens that act wherever they stand**, also after `--`:

| Token | Exact or prefix | What the JavaScript does with it | Origin |
| --- | --- | --- | --- |
| `--version` | exact | answers the version line and exits | `AY:ts/cli.ts:32` (`rawArgs.includes`) |
| `-v` | exact, first argument only | the same | `AY:ts/cli.ts:32` |
| `--rust`, `--rust=…` | exact, and prefix `--rust=` | removed from the runner's arguments | `AY:ts/buildRustArgs.ts:19` |
| `--swarm`, `--swarm=…` | exact, and prefix `--swarm=` | the arguments go to the runner without a `--cli=` | `AY:ts/buildRustArgs.ts:22-23` |
| `--cli`, `--cli=…` | exact, and prefix `--cli=` | the same | `AY:ts/buildRustArgs.ts:26-27` |
| `--output-format`, `--output-format=…` | exact, and prefix `--output-format=` | can select the TypeScript stream runner | `AY:ts/stream/launch.ts:2-14`, `AY:ts/parseCliArgs.ts:353-368`, `AY:ts/cli.ts:109-117` |

**T5, the PRE forms**: the only tokens allowed before the CLI name. Each is defined on both sides
with the same meaning and passes to the runner untouched.

| Option id | Forms | Rule for the value | yargs (`AY:ts/parseCliArgs.ts`) | clap (`AY:rs/src/cli.rs`) |
| --- | --- | --- | --- | --- |
| timeout | `--timeout V`, `--timeout=V`, `-t V`, `--idle-timeout V`, `--idle-timeout=V` | no `\n`, `\r`, U+2028, U+2029 in V | 90-94 | 288-298 |
| idle-action | `--idle-action V`, `--idle-action=V` | any | 105-110 | 300-302 |
| robust | `--robust V`, `--robust=V`, `-r V` | V is `true` or `false` | 45-50 | 304-306 |
| continue | `--continue`, `-c` | none | 122-128 | 308-310 |
| auto | `--auto V`, `--auto=V` | V is `yes` or `no` | 140-146 | 316-318 |
| install | `--install` | none | 117-121 | 320-322 |
| queue | `--queue` | none | 111-116 | 324-326 |
| use-skills | `--use-skills` | none | 78-83 | 328-330 |
| yes | `--yes`, `-y` | none | 147-153 | 332-334 |
| prompt | `--prompt V`, `--prompt=V`, `-p V` | any | 68-72 | 284-286 |

For a form with a separate `V`: `V` must exist, must not start with `-`, and must not be a CLI
name. The rule for the timeout value is there because the JavaScript calls `ms()` on the text up
to the first line end and `ms("")` throws (`AY:ts/parseCliArgs.ts:385-389`). Each option id may
appear once: a second `--timeout` makes yargs build an array and the JavaScript throws on
`.replace` (`AY:ts/parseCliArgs.ts:385-388`).

**T6, agent-yes-known flag names (45)**:
`stream robust r attach foreground detach logfile prompt p verbose useskills swarmhint timeout t
idletimeout exitonidle e idle i idleaction ia queue install continue c appendprompt stdpush ipc
fifo profile auto yes y tray rust swarm experimentalswarm swarmtopic swarmlisten swarmbootstrap cli help
version v worktree`.
They are the option names and aliases the JavaScript defines (`AY:ts/parseCliArgs.ts:40-209`),
each with its hyphens removed and in lower case. A token is *known* when it starts with `--`, is
longer than two characters, and its name is in T6, where the name is: the text after `--` up to
the first `=`; one leading `no-` removed; every `-` removed; ASCII lower case. This is wider than
the JavaScript's own test for a misplaced flag (`AY:ts/parseCliArgs.ts:219-228,264-272`), on
purpose.

**T7, the files bun loads into the environment** from the cwd: `.env`, `.env.local`, and for each
mode `M` of `development`, `production`, `test` and the value of `NODE_ENV` when it is not empty:
`.env.M` and `.env.M.local` (`RF:docs/npm-distribution.md:188-190`, `RF:docs/porting.md:38-46`).
Not `.env.example` or any other name.

**T8, variables that steer bun itself**: any variable whose name starts with `BUN_` other than
`BUN_INSTALL`; with `NODE_` other than `NODE_ENV`; with `MIMALLOC_`; with `ICU_`. It counts when
it is set and not empty. (`RF:docs/porting.md:47-55`: bun takes options from `BUN_OPTIONS` and
`NODE_OPTIONS`, and writes to stderr for `NODE_DEBUG`, `BUN_JSC_*`, `MIMALLOC_VERBOSE`; "any
`BUN_*` (except `BUN_INSTALL`), `NODE_*`, `MIMALLOC_*` or `ICU_*` variable goes back" is the rule
the earlier ports ended with.) On Windows names are compared in upper case. `NODE_ENV` is
excepted because its effect on bun's start is covered by T7 and its one known effect on the
JavaScript's start-up output is covered by rule S3a. **UNVERIFIED** that it has no other; the
comparison of 10.6 runs with `NODE_ENV=production` and with `NODE_ENV=test`, and if either
differs from the run without it, the exception goes.

**T9, config keys that hold patterns**: `ready fatal working enter enterExclude typingRespond
restartWithoutContinueArg updateAvailable autoRetry needsInput scrolledUp resumeCommand`
(`AY:ts/configShared.ts:78-109`: the JavaScript compiles each with `new RegExp`, which can throw).

### 3.5 The rules, in evaluation order

The manager first checks for [local command modules](command-modules.md).
Orphans still exit as in 2.4 and the npm kill switch still hands back.
`rs/src/command_mod.rs` accepts `mod`, `codex-cloud` or an exact registered shortcut before
converting the argument tail to strings, preserving raw Unix arguments.
`ts/commandModules.ts` makes the corresponding decision before the version and
worktree scans. The bundled `codex-cloud` shortcut checks the opt-out even with
an empty catalog. The explicit `--cli=codex-cloud` transport observes the same
setting. Bound aliases stay with their CLI. The pure decision fixtures model
the underlying transport after shortcut resolution, including `mod run`
with a literal `--version`. The process tests in `rs/tests/command_mod.rs`
cover registered shortcuts, re-exec and changing the catalog during a call.

The first rule whose condition holds decides. `args` is `argv[1..]`; `dash` is the index of the
first `--` in `args`, or `args.len()`. The order is:

1. G0, G1;
2. if the condition of A1 holds (a version request): G2, G3, G4, G5, G6, then A1;
3. if that of A2 holds (the help, a subcommand the binary has): G2, G3, G4, G5, G6, then A2;
4. otherwise: H3 to H6, then the grammar P1 to P6, none of which asks a probe; then G2, G3, G4,
   G5, G6; then S1, S2, S3, S3a, S4, S4a, S5, S6, S7, S7a, S8, S9, S9a, S10, S11, S12; then N1.

So an invocation that is handed back for its shape (`ay spawn`, a flag outside T5)
touches no file, and the guards G2 to G6 stand before every native answer and every native
start. The reason codes of the fixture follow this order. (If section 10.7 ends with a banner to
print, its two rules stand between S12 and N1.)

#### Guards

| Id | Condition | Outcome | What it mirrors | Origin |
| --- | --- | --- | --- | --- |
| G0 | an argument is not valid UTF-8 | HandBack `args-not-utf8` | the JavaScript gets a lossy copy; nothing here can be compared | `RF:templates/rust/main.rs:19-21` |
| G1 | `AGENT_YES_NO_NATIVE` is set, to any value, also empty | HandBack `kill-switch` | the user's way out | `RF:templates/rust/main.rs:12-16` |
| G2 | home_js is unknown | HandBack `home-unknown` | every file under the home directory is found through `os.homedir()` | `AY:ts/versionChecker.ts:16`, `AY:ts/configLoader.ts:110` |
| G3 | the package is not this binary's own (below) | HandBack `package-…` | a stale or foreign binary must never answer | below |
| G4 | `current_dir()` fails | HandBack `cwd-gone` | the JavaScript recovers through `$PWD` and says so, or prints six lines and exits 1, before anything else | `AY:ts/cli.ts:6`, `AY:ts/cwdGuard.ts:60-118` |
| G5 | bun itself would act at start (below) | HandBack `bun-…` | bun runs before the first line of `ts/cli.ts` | below |
| G6 | the name or the value of an environment entry is not valid UTF-8 | HandBack `env-not-utf8` | bun holds the environment as strings and hands that copy to the runner, so such a value reaches the agent changed, or not at all. **UNVERIFIED** which; the rule is the safe side, and 10.6 measures it | `AY:ts/execReplace.ts:50-56` |

G3, in this order: `<root>/package.json` cannot be read as UTF-8, parsed as JSON, or is not an
object: `package-unreadable`. Its `name` is not `agent-yes`: `package-name` (the JavaScript finds
its own manifest by name, `AY:ts/versionChecker.ts:63`; a renamed copy such as `claude-yes` is
handed back whole). Its `version` is not `env!("CARGO_PKG_VERSION")`: `package-version` (the
platform package can lag the main package during an upgrade). `rustify.bins[<command>]` is not a
string: `package-unmapped`. `<root>/.git` exists: `package-git` (in a checkout the wrapper runs
the TypeScript sources, the update check is skipped and the label is `git`:
`AY:ts/postbuild.ts:30-35`, `AY:ts/versionChecker.ts:140-149,373-378`). The root's path holds `?`,
or off Windows a `\`, or is not UTF-8: `package-path` (bun cannot load a program from such a path:
`RF:docs/porting.md:56`).

G5, in this order:

- **B1** `<cwd>/bunfig.toml` exists: `bun-bunfig` (a preload runs before the program; D4).
- **B2** `$XDG_CONFIG_HOME/.bunfig.toml` exists (when the variable is not empty), or
  `<home_js>/.bunfig.toml` exists: `bun-global-bunfig`. bun reads its file "from the directory and
  from the user's configuration" (`RF:docs/porting.md:47-48`). **UNVERIFIED** which path bun reads
  and whether a file with install settings only changes anything at start; until measured, its
  presence hands back.
- **B3** a variable of table T8 is set: `bun-env` (D4 names `BUN_OPTIONS` with `--env-file` or
  `--preload`; this is the wider rule of T8).
- **B4** in the cwd or a directory above it, a regular file `package.json`, `tsconfig.json` or
  `jsconfig.json` cannot be read as UTF-8 or is not `jsonc_lite_ok` (3.8): `bun-config-file`. bun
  "reads `package.json`, `tsconfig.json` and `jsconfig.json` from the current directory and every
  directory above it, and reports one it cannot parse on stderr" (`RF:docs/porting.md:49-51`).
  **UNVERIFIED** for a program that lies outside that tree, and for a `tsconfig.json` whose
  `extends` names a missing file (not followed here). Section 14 says how to measure both and
  what follows.

#### The native answer

| Id | Condition | Outcome | What it mirrors | Origin |
| --- | --- | --- | --- | --- |
| A1 | `args[0] == "-v"`, or any argument equals `--version` | if a file of T7 exists in the cwd and cannot be read, or its bytes hold `PNPM_HOME` or `BUN_INSTALL_GLOBAL_DIR`: HandBack `env-file-install-vars`; else `Answer(version line)` | the version fast path, before the subcommand test | `AY:ts/cli.ts:29-36` |
| A2 | `args` is empty, `["-h"]` or `["--help"]`, which are taken for `["help"]`; or `is_native_subcommand` holds | the binary runs the subcommand (`rs/src/cli_read.rs`, `rs/src/cli_control.rs`). What it cannot answer it hands back as `subcommand` before it prints anything: `ay help` in an agent, which has a section about that agent; a wait for a regular expression; a remote that has to be asked first (what a saved one said last is in `ay ls`). `ay status`, `ay result` and `ay ls --watch` can also hand back in the middle of a wait or a watch (4.2) | the help and the subcommands | `AY:ts/cli.ts:98-121` |

The side condition is there because the JavaScript computes the label from `process.env`, into
which bun has merged the cwd's `.env` files, and those two variables are the only ones the label
reads (`AY:ts/globalInstaller.ts:58-79`). A `.env` that does not name them cannot change the
line, so `ay --version` stays native in a project directory.

#### Handed back by shape (no probe is asked)

| Id | Condition | Outcome | What the JavaScript does | Origin |
| --- | --- | --- | --- | --- |
| H3 | `args[0]` is in T1 or T2 | HandBack `subcommand` | runs the subcommand; only the first argument is looked at, so `ay dsh-legacy` is the subcommand and `ay -y dsh-legacy` is an agent start | `AY:ts/cli.ts:63-66`, `AY:ts/subcommands.ts:998-1001` |
| H4 | any argument is a token of T4 other than the version tokens | HandBack `token-anywhere` | see T4 | T4 |
| H5 | an argument before `dash` equals `--cwd` or starts with `--cwd=` | HandBack `cwd-flag` | prints a hint and sets `AGENT_YES_SUPPRESS_CWD_WARN` for the runner | `AY:ts/cli.ts:90-97`, `AY:ts/cwdPassthroughHint.ts:62-103` |
| H6 | the last argument equals `help` | HandBack `trailing-help` | two reports say yargs then prints its usage page and exits 0. **UNVERIFIED**, and by this reading of yargs 18.0.0 it does not (the words after the first non-option are in `argv["--"]`, not in `argv._`, when yargs looks for `help`). The rule is the safe side; the oracle of section 10.2 settles it | `AY:ts/parseCliArgs.ts:203,210-213` |

#### The grammar of a plain start

`PRE* CLI POST* [ "--" ANY* ]`, scanned from the left:

| Id | Step | On failure |
| --- | --- | --- |
| P1 | While the argument at `i` is a form of T5: check it and take one or two arguments. It fails when a separate value is missing or starts with `-`, or when the value, separate or after `=`, breaks the rule of `robust` or `auto` | HandBack `grammar-pre` |
| P2 | A separate value that is a CLI name goes to JavaScript for parsing (the launcher preserves the positional CLI boundary for `--profile` in `AY:ts/buildRustArgs.ts:36-43`) | HandBack `grammar-pre-value-cli` |
| P3 | A timeout value with a line end fails | HandBack `grammar-timeout-value` |
| P4 | An option id seen before fails | HandBack `grammar-duplicate` |
| P5 | The argument at `i` after the PRE forms must exist and be a CLI name (T3). This hands back flags-only starts, `ay -- prompt`, an unknown first word (the JavaScript prints `ay: unknown subcommand or CLI '<word>'.` and exits 1: `AY:ts/cli.ts:71-81`), unknown flags before the CLI name, `-h` beside other arguments | HandBack `grammar-no-cli` |
| P6 | No argument between the CLI name and `dash` may be *known* (T6). The JavaScript prints a warning for such a flag (`AY:ts/parseCliArgs.ts:260-279`); this also hands back `--stream`, `--detach` in every spelling (`AY:ts/forkNested.ts:46-72`), `--attach`, `--tray`, `--verbose`, `--no-rust`, `--append-prompt`, `--logFile`, `--help`, `--exit-on-idle` and every `--no-` form | HandBack `grammar-known-flag` |

A leading `--worktree` uses P5 to hand back so JavaScript can enter the worktree before launching.
A `--worktree` token after the CLI name and before `--` uses P6 to preserve JavaScript's
misplaced-option handling. Tokens after `--` are forwarded as prompt text.

The forms are taken from left to right, and for one form the checks run in the order P1, P2, P3,
P4, so every command line has one reason code.

After the CLI name any other token is allowed: bare words, single-dash tokens, unknown `--`
flags; after `--` anything at all (H4 and H6 have already removed what acts there). The JavaScript
looks at none of them, and the runner parses them the same way on both paths because it gets the
same vector.

#### State (probes, asked in this order, only for a start the grammar accepted)

| Id | Condition | Outcome | What the JavaScript does there | Origin |
| --- | --- | --- | --- | --- |
| S1 | the platform is Windows | HandBack `windows` | it never becomes the runner: it stays as its parent, relays two signals and maps a signalled exit to 130, 143 or 129. A native start has no such parent, so the process tree and those exit codes would differ. Also unproven there: the terminal test (S6) and Ctrl+C | `AY:ts/cli.ts:322-352` |
| S2 | `AGENT_YES_NO_EXEC` is exactly `1` | HandBack `no-exec` | the same parent, on Linux and macOS | `AY:ts/execReplace.ts:28-34` |
| S3 | `VERBOSE` is set and not empty | HandBack `verbose-env` | the logger prints debug lines of the config load on stdout | `AY:ts/logger.ts:19`, `AY:agent-yes.config.ts:10,36` |
| S3a | `DEBUG` or `DIAGNOSTICS` is set and not empty | HandBack `debug-env` | winston, which the JavaScript loads for its banner line, then prints lines such as `winston:create-logger Define prototype method for "info"` on stdout unless `NODE_ENV` is `production`; other dependencies read `DEBUG` as well | `AY:ts/cli.ts:103`, `AY:ts/logger.ts:8-33`; in the installed packages, read and not run: winston 3.19.0 `lib/winston/create-logger.js:13,54`, `@dabh/diagnostics` 2.0.8 `node/index.js:4-8`, `adapters/process.env.js:9-11`, `logger/console.js:17` |
| S4 | the platform is macOS and `AGENT_YES_TRAY` is exactly `1` | HandBack `tray-auto` | starts the tray process | `AY:ts/cli.ts:150-153`, `AY:ts/tray.ts:116-123` |
| S4a | the platform is macOS and a variable whose name starts with `DYLD_` is set | HandBack `dyld-env` | today the command passes through `/usr/bin/env` (`AY:ts/postbuild.ts:26`), a protected system program for which macOS takes every `DYLD_*` variable out of the environment; bun, the runner and the agent never see them. A native start does not pass through it. **UNVERIFIED** (not run; it rests on the system's rule for protected programs). 10.6 measures it; if the JavaScript leg's agent still has the variable, the rule is dropped | `AY:ts/postbuild.ts:26`, `AY:ts/execReplace.ts:50-56` |
| S5 | a file of T7 exists in the cwd | HandBack `env-files` | bun has put its values into `process.env`, which the runner and the agent inherit (D4) | `AY:ts/execReplace.ts:50-56`, `AY:ts/cli.ts:324` |
| S6 | stdout is not a terminal, `AGENT_YES_ATTACH` is not exactly `1` (nested or not; `AGENT_YES_PID` plays no part), no argument between the CLI name and `dash` is one of `-h`, `--help`, `-v`, `-V`, `--version`, and the CLI's binary is on PATH (the probe below) | HandBack `nested-background` | starts the runner detached, waits for its registration, prints the tutorial, exits (D6). The code keeps its name from when the rule also required `AGENT_YES_PID` | `AY:ts/cli.ts:246-314`, `AY:ts/forkNested.ts:20-30` |
| S7 | the spawn gate is configured (3.8) | HandBack `spawn-gate`, or `ay-home-empty` | waits for capacity (D6) | `AY:ts/cli.ts:162-174`, `AY:ts/spawnGate.ts:41-43,95-102`, `AY:ts/workspaceConfig.ts:209-232` |
| S7a | `AGENT_YES_UPDATED` is set and not empty | HandBack `post-update` | the update check itself does nothing then (`AY:ts/versionChecker.ts:138`), but the step of 7.9 may run the launcher once | 7.9 |
| S8 | the update check would act (section 6) | HandBack `update-check-due` or `update-install-due` | fetches, installs, prints, starts again (D5) | `AY:ts/cli.ts:101`, `AY:ts/versionChecker.ts:134-200` |
| S9 | `<home_js>/.agent-yes` is not a directory | HandBack `home-dir-missing` | creates it (and `/tmp/.agent-yes` when it cannot) | `AY:agent-yes.config.ts:29-49` |
| S9a | `<home_js>/.agent-yes/native-migration-1` does not exist | HandBack `migration-due` | repairs what was stored before `ay` was native, says once what it could not repair, and writes that file | 7.10 |
| S10 | a config file needs the JavaScript (3.8) | HandBack `config-…` | executes legacy `config.ts` files; prints a parse failure twice; rewrites a file without a schema reference and says so; takes extra CLI names and `defaultArgs` from the files | `AY:agent-yes.config.ts:15-19,52,55-65`, `AY:ts/configLoader.ts:71-84,222-258`, `AY:ts/cli.ts:109-117` |
| S11 | one of `.agent-yes.config.json`, `.yml`, `.yaml` exists in the directory of `current_exe()` (taken as it is, not canonicalized) | HandBack `exe-dir-config` | nothing; the rule keeps the runner from reading a layer it never read (1.3, item 2) | `AY:rs/src/config_loader.rs:423-429` |
| S12 | a live agent is registered in this directory (3.8) | HandBack `cwd-occupied` | prints a warning and, on a terminal, waits 2.5 s (D6) | `AY:ts/cli.ts:180-183`, `AY:ts/cwdConflictWarn.ts:108-135` |
| S13 | `AGENT_YES_PID` is unset and a registered agent is an ancestor of this process (3.8); a row whose `cli` is `unknown`, a shell or empty is no agent | HandBack `parent-inferable` | stamps that agent's wrapper pid as `AGENT_YES_PID` on the environment the runner and the agent inherit (D4) | `AY:ts/cli.ts:261-265`, `AY:ts/spawnerAncestry.ts` |
| SB1 | `tests/fixtures/front-door/banner.json` has no cell for this system (`linux`, `darwin`; any architecture) whose `stdout` is the kind of this stdout (`fstat`: a terminal, a FIFO, a socket; anything else, a file or `/dev/null`, is never measured) | HandBack `banner-stdout` | the banner line is printed natively only where it was measured for that kind of stdout; today: Linux and macOS, terminal, FIFO and socket; a file or `/dev/null` is handed back | 10.7 |
| SB2 | `FORCE_COLOR` or `NO_COLOR` is set, or `TERM` is unset or `dumb` | HandBack `banner-colour` | winston colours the banner's level by rules that were not measured | 10.7, `AY:ts/logger.ts:8-44` |

#### The start

| Id | Condition | Outcome | Origin |
| --- | --- | --- | --- |
| N1 | none of the above | `Native(build_rust_args(args, None, T3))` | `AY:ts/cli.ts:235-236`, `AY:ts/buildRustArgs.ts:13-51` |

### 3.6 The argument vector

`build_rust_args` is a literal port of `AY:ts/buildRustArgs.ts:13-51`, kept whole so that phase 2
can use it for the other command names:

```rust
pub fn build_rust_args(args: &[String], cli_from_script: Option<&str>, supported: &[&str]) -> Vec<String> {
    // :19  drop --rust and --rust=…, wherever they stand
    let raw: Vec<String> = args.iter().filter(|a| *a != "--rust" && !a.starts_with("--rust=")).cloned().collect();
    // :22-23
    if raw.iter().any(|a| a == "--swarm" || a.starts_with("--swarm=")) { return raw; }
    if raw.iter().any(|a| a.starts_with("--cli=") || a == "--cli") { return raw; }
    let end = raw.iter().position(|a| a == "--").unwrap_or(raw.len());
    if let Some(i) = raw[..end].iter().position(|a| supported.contains(&a.as_str())) {
        // Keep ay's login selector before the CLI and native configuration after it.
        if raw[..i].iter().any(|a| a == "--profile" || a.starts_with("--profile=")) {
            return raw;
        }
        if (raw[i] == "codex" || raw[i].starts_with("codex-"))
            && raw[i+1..end].iter().any(|a| a == "-c" || a.starts_with("-c=")) {
            return raw;
        }
        let mut out = vec![format!("--cli={}", raw[i])];
        out.extend(raw.iter().enumerate().filter(|(j, _)| *j != i).map(|(_, a)| a.clone()));
        return out;
    }
    // :46-48
    if let Some(cli) = cli_from_script { let mut out = vec![format!("--cli={cli}")]; out.extend(raw); return out; }
    raw
}
```

For `ay` the second argument is `None`: `invokedCliName` gives nothing for `agent-yes.js`
(`AY:ts/invokedCli.ts:20-32`), and inside the grammar the hoist always finds the CLI name. Inside
the grammar the result is therefore `["--cli=<CLI>"]` followed by `args` without the CLI token,
and the CLI the JavaScript's own parse arrives at (`config.cli`, `AY:ts/parseCliArgs.ts:373-377`)
is that same name; rule P2 is what makes the two agree. Examples:

| Typed | Vector |
| --- | --- |
| `ay claude` | `--cli=claude` |
| `ay claude -- fix the bug` | `--cli=claude -- fix the bug` |
| `ay -y --timeout 5m codex --model x -- go` | `--cli=codex -y --timeout 5m --model x -- go` |
| `ay claude -c` | `--cli=claude -c` |
| `ay claude codex is slow` | `--cli=claude codex is slow` (the runner then picks codex, as today: `AY:rs/src/cli.rs:392-407`) |

The quirks of today (the `--` that clap drops after the hoist, a prompt word that is a CLI name)
are reproduced by construction: the same vector goes into the same `resolve_args`.

### 3.7 After `decide`: the runner must accept the vector (Rust only)

Before a `Native(vector)` is carried out, the front door runs
`Args::try_parse_from(["agent-yes-native"].chain(vector))`. If clap returns an error (a usage
error, `-h`, `-V`), the outcome becomes HandBack `runner-usage`: the JavaScript path then lets the
runner print it. So the native path never prints clap's text, whose usage line carries the name of
the executable. The parsed `Args` are kept and handed to the runner (section 8.1). This check is
not in the TypeScript reference and not in the fixture; Rust unit tests cover it with
`ay claude -h`, `ay claude -V`, `ay claude -r`, `ay claude -t`, `ay claude -y -y`, and one smoke
line pins it (section 9.3).

Two reason codes exist in Rust only, outside `decide` and outside the fixture: `runner-usage`
(this check) and `front-door-panic` (8.1). Pull request A named a third, `delegated` (8.2), for
`cli::delegate_to_js` in the Command role; pull request B found that call unreachable (L4) and has
no such code.

### 3.8 The probes, exactly

**"Exists".** For `bunfig.toml`, `.bunfig.toml`, the names of T7, the legacy `config.ts` files,
the three config names of rule S11 and the file of rule S9a, a path exists when
`symlink_metadata` succeeds: any kind of entry counts, a dangling link too. For the config files
of rule S10 it exists when `metadata` succeeds (links followed), which is what the JavaScript's
`access()` tests (`AY:ts/configLoader.ts:23-30`). "Is a directory" (S9) and "is a file" follow
links.

**Environment entries** (G6, S4a): `std::env::vars_os()`. G6 holds when the name or the value of
any entry is not valid UTF-8. S4a looks at names only.

**`jsonc_lite_ok(text)`** (rule B4): remove a leading U+FEFF. Scan once: inside a string (`"` to
the next unescaped `"`) copy; outside, drop `//` to the end of the line and `/*` to the next `*/`
(a block comment without an end fails). Then drop every `,` that is followed, after white space,
by `}` or `]`, outside strings. The rest must parse with `serde_json` into an object. It accepts
less than bun does, which is the safe side.

**Spawn gate configured** (S7), an upper bound of `spawnGateEnabled()`
(`AY:ts/spawnGate.ts:41-43`, `AY:ts/workspaceConfig.ts:209-232`):

1. `AGENT_YES_MAX_AGENTS` or `AGENT_YES_MIN_FREE_MB` is set and, after trimming white space, not
   empty: configured. (The JavaScript then asks whether it is a number above 0; a value that is
   not hands back needlessly, nothing more.)
2. `AGENT_YES_HOME` is set and empty: `ay-home-empty` (the JavaScript then uses paths relative to
   the cwd, `AY:ts/agentYesHome.ts:19`).
3. `<ay_home>/config.json` does not exist: not configured.
4. It exists and cannot be read as UTF-8 or parsed as JSON, or is not an object: configured.
5. Its `maxAgents` or `minFreeMb` is a JSON number greater than 0: configured. Anything else: not
   configured.

**Config files** (S10). The first failing check decides, in this order.

1. One of `<home_js>/.agent-yes/config.ts`, `<cwd>/node_modules/.agent-yes/config.ts`,
   `<cwd>/.agent-yes/config.ts` exists: `config-legacy-ts` (`AY:agent-yes.config.ts:55-65`).
2. For each directory, in the order `<root>/dist` (the JavaScript's package directory,
   `AY:ts/configLoader.ts:89-92`), home_js, cwd: take the first of `.agent-yes.config.json`,
   `.agent-yes.config.yml`, `.agent-yes.config.yaml` that exists (`AY:ts/configLoader.ts:58-66`).
   If there is one:
   - it cannot be read as UTF-8, or does not parse (`.json` with `serde_json` into a value,
     `.yml` and `.yaml` with `serde_yaml` into a value): `config-unreadable`;
   - the value is not a mapping with string keys (a YAML document that is empty or null counts as
     an empty mapping, as `parseYaml(content) ?? {}` does, `AY:ts/configLoader.ts:46`):
     `config-shape`;
   - for home_js and the cwd only: the file has no schema reference: `config-schema`. A `.json`
     has one when the top mapping has the key `$schema`; a `.yml` or `.yaml` has one when its text
     holds both `yaml-language-server:` and `$schema` (`AY:ts/configLoader.ts:163-174`);
   - `clis` is present and not null: it must be a mapping, else `config-shape`. For each entry:
     the key must be a CLI name of T3, else `config-extra-cli`; the value must be a mapping, else
     `config-shape`; it must hold no key of T9, else `config-patterns`; its `defaultArgs`, if
     present, must be a sequence of strings, else `config-shape`.
3. Only when all files have passed 1 and 2: if, in any of the files, the entry of the CLI of
   this start has a `defaultArgs` element that equals `--output-format` or starts with
   `--output-format=`: `config-stream-args`.

The real probe therefore has two parts, and the fixture carries both: the verdict of steps 1 and
2, which does not depend on the command line, and the set of CLI names for which step 3 holds.

A file that passes is one the JavaScript loads without a word and without effect on what the
front door does: no extra CLI name, no pattern that `new RegExp` could reject, no stream launch,
nothing to rewrite. **UNVERIFIED**: that `serde_yaml` accepts no document which the JavaScript's
`yaml` package rejects (the JavaScript would then print `[config] Failed to parse config file`
twice, `AY:ts/configLoader.ts:81`). Section 10.4 tests it with a corpus. If a difference shows
that cannot be closed, the rule for `.yml` and `.yaml` becomes "exists: `config-unreadable`", in
the reference and in Rust alike; that only narrows.

**A live agent in this directory** (S12), an upper bound of `AY:ts/cwdConflictWarn.ts:108-114`
with the default reader in `AY:ts/globalPidIndex.ts:174-266`. Fleet lane ownership checks use a separate strict mode after command dispatch.

1. `AGENT_YES_NO_CWD_WARN` is exactly `1`: no.
2. `<ay_home>/pids.jsonl` does not exist: no. Any other failure to read it as UTF-8: yes.
3. Split at `\n`; trim each line; skip an empty one; parse each as JSON and skip a line that does
   not parse or whose `pid` is not a number. Merge the lines of one pid in order, a later field
   replacing an earlier one.
4. A merged record counts when its `status` is not the string `exited`, and its process is alive:
   `pid` is a whole number from 1 to 2147483647 and `kill(pid, 0)` returns 0 or fails with
   `EPERM`; a `pid` outside that range counts as alive.
5. Yes when a counting record's `cwd` is not a string, or when `resolve(cwd)` equals
   `resolve(<cwd of this process>)`, where `resolve` is Node's `path.resolve` on POSIX: a relative
   path is joined to this process's cwd, then empty and `.` segments are dropped and `..` removes
   the segment before it.

The file is only read. (The runner itself cleans it later, on both paths.)

**The CLI's binary** (S6): the `binary` of the CLI's config (the built-in defaults with the
cascading config files merged, as the runner reads them), else the CLI name. Yes when that name
holds a path separator and names an executable file, or when a directory of `PATH` holds an
executable file of that name (on Windows also with each extension of `PATHEXT`). A config that
cannot be read: yes. It is step 1 of the runner's pre-flight (`installer::binary_exists`) and
`binaryOnPath` of `AY:ts/forkNested.ts`; a CLI not found there starts in the foreground, where the
pre-flight prints the install hint and exits 127.

**A registered ancestor** (S13), an upper bound of `inferParentAgentPid`
(`AY:ts/spawnerAncestry.ts`), which the launcher runs only when `AGENT_YES_PID` is unset:

1. `AGENT_YES_PID` is set and not empty, or `AGENT_YES_NO_INFER_PARENT` is exactly `1`: no.
2. `<ay_home>/pids.jsonl` does not exist: no. Any other failure to read it as UTF-8: yes.
3. Split at `\n`; trim each line; skip an empty one, one that does not parse as a JSON object, and
   one whose `status` is the string `exited`. Collect its `pid` and `wrapper_pid` where they are
   whole numbers. None collected: no.
4. Read the process table once (`ps -A -o pid=,ppid=,etime=`); when it cannot be read: yes.
5. Yes when one of this process's ancestors (parent first, up to 32 hops, stopping at pid 1) is a
   collected pid.

The launcher's pid-reuse check (the process must be at least as old as its registration) and the
merge of a pid's lines are left out: both only turn a yes into a no. So is its skip under a test
runner (`VITEST`, `NODE_ENV=test`), for the same reason.

## 4. The hand-back

### 4.1 What is started

`front_door_os::hand_back(role, reason) -> !` does four things and never returns:

1. If `RUSTIFY_HANDBACK_TRACE` is set and not empty, write `agent-yes: hand-back: <reason code>`
   and a line end to stderr, ignoring an error (4.5).
2. If bun is not on PATH, look for it (4.4).
3. If the role was found by W2 (`by: Argv0`), set `AGENT_YES_PACKAGE_ROOT` to the root in this
   process's environment, so that `js_fallback::package_root()`, which only knows
   `current_exe()`, arrives at the same root. (For `by: Place` and `by: Env` it arrives there by
   itself: `V5:templates/rust/js_fallback.rs:135-152`.)
4. Call `js_fallback::run(entry)` with the entry of the command from `COMMANDS`:
   `dist/agent-yes.js` for `ay`.

`rs/src/js_fallback.rs` is rustify's template, hand-back helper v8, copied unchanged except
`ROOT_ENV = "AGENT_YES_PACKAGE_ROOT"`. It is declared as `#[rustfmt::skip] mod js_fallback;` in
`rs/src/main.rs`, because the template has lines over 100 columns and
`AY:.husky/pre-commit:33-34` runs `cargo fmt --all --check` (**UNVERIFIED** that the attribute
covers the file; `cargo fmt --all --check` shows it). The template must stay unchanged because
the packer and the smoke test look for its texts in the binary (`V5:templates/npm/helper.mjs`,
`V5:templates/rust/js_fallback.rs:105-106,127`).

`dist/agent-yes.js` begins with `#!/usr/bin/env bun` (`AY:ts/postbuild.ts:25-35`), so the helper
starts it as the system starts that line (`V5:templates/rust/js_fallback.rs:240-257`): the
program `/usr/bin/env`, the word `bun`, the script's full path, then the arguments. bun gives the
script's real path as `process.argv[1]`, which is what the JavaScript reads its command name from
(`AY:ts/invokedCli.ts:20-32`): the generic manager entry, as when `ay` was a link to that file.

Helper v8 adds a runtime fallback to the v7 behavior described below: when Bun is absent, a JavaScript entry may run with Node if the package declares `engines.node`. TypeScript entries still require Bun. If neither runtime is available, the helper reports the missing runtime and exits 127 on every platform. This also covers the first pnpm launch, whose `NODE_PATH` can trigger a hand-back.

### 4.2 Arguments and environment

- **Arguments**: `std::env::args_os().skip(1)`, every one as it came, in order
  (`V5:templates/rust/js_fallback.rs:229,234`). Nothing is added, removed or rewritten: not for a
  bare `ay` (the JavaScript sees for itself that there are none), not for `help`.
- **Environment**: this process's, with two removals
  (`V5:templates/rust/js_fallback.rs:230-238`): `RUSTIFY_HANDBACK_TRACE` always;
  `AGENT_YES_PACKAGE_ROOT` when it names this root (the launcher's or a script's value; a value of
  the user's own that names another directory stays). And the one change of 4.4, in the one state
  where it applies. In the middle of `ay status --wait`, `--wait-idle`, `--watch` or
  `ay result --wait`, `AGENT_YES_WAITED` is added: which agent it waits for, for how long it has,
  and what a watch printed last. The JavaScript goes on from there and removes it.
- **Working directory** and **stdio**: inherited.

The JavaScript therefore starts with the environment it had when `ay` was the script, and bun
loads the cwd's `.env` files itself, as before.

### 4.3 Exec on Linux and macOS, start and wait on Windows

**Linux and macOS** (`V5:templates/rust/js_fallback.rs:240-264`): `exec`. The process becomes
`/usr/bin/env`, then bun: same pid, same descriptors, same terminal. Signals and the exit status
are bun's, and later the runner's, because the JavaScript in turn becomes the runner
(`AY:ts/cli.ts:322-325`). The front door relays nothing and maps nothing. If the exec itself
fails: `cannot run <script>: its #! line names /usr/bin/env, which could not be started (<error>)`
on stderr, exit 127 when the program was not found, else 126. With helper v8, if Bun is absent,
Node takes its place for this package's JavaScript entry. If both are absent, the helper
names the required runtime and exits 127.

"Same pid" holds from the moment the binary is the command. On a run that comes through the
launcher (the first after an install, and every run of an install the launcher cannot rewire),
the launcher becomes the binary by `process.execve` where the runtime has it
(`V5:templates/npm/launcher.cjs:1702-1706`); where it has not, see section 12, item 13.

**Windows** (`V5:templates/rust/js_fallback.rs:265-300,720-740,799-812`): there is no exec. The
front door installs a console control handler that returns TRUE, so that Ctrl+C and Ctrl+Break do
not end it while the child, which gets the same key press from the console, shuts down. It looks
up the runtime the `#!` line names (bun) in the directories of `PATH` with those extensions of
`PATHEXT` that a program can be started from (`.com`, `.exe`, `.bat`, `.cmd`), starts it as a
child with inherited stdio, waits, and exits with the child's exit code, or 1 when the child has
none. No runtime found: one line naming it, exit 127. A `bun.cmd` that would get an argument with a
line break: exit 127. So on Windows every handed-back command has one more process, `ay.exe`,
for as long as it runs, the JavaScript's own update included
(`AY:ts/versionChecker.ts:181,202-215`). That image must never lie inside the package the update
replaces. agent-yes measured there that npm leaves the old directory behind and that bun, when
the running file has no other name, spins until every old binary has exited
(`AY:ts/rustBinary.ts:129-141`), and here the old binary is the updater's own ancestor.
rustify's rehearsal of the in-package layout (its CI run 47532664372, bun 1.4.5, npm 11.19.1:
commit `f2f186b`) found the leftovers again, with npm and with bun after its cache was cleared,
and not the wait; with the commands directory it found nothing left and no delay. Either way
the in-package layout is at fault, which is why the commands directory is a requirement without
exception (section 12, item 2).

### 4.4 When bun is not on PATH

Only in the hand-back, and only when this lookup finds no bun: on Linux and macOS a directory `E`
of `PATH` (an empty entry is the cwd) in which `E/bun` is a regular file with an execute bit; on
Windows the helper's own lookup (`V5:templates/rust/js_fallback.rs:708-740`): a directory `E` of
`PATH` that is not empty and an extension `X`, in the order of `PATHEXT` (default
`.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC`), of `.com`, `.exe`, `.bat`, `.cmd`, with
`E\bun<X>` a file. Then the first of these that exists (a regular file with an execute bit; on
Windows a file) is taken:

1. `$BUN_INSTALL/bin/bun[.exe]`, when `BUN_INSTALL` is an absolute path;
2. `<home_js>/.bun/bin/bun[.exe]`, when home_js is known;
3. `<root>/../../../../bin/bun[.exe]`, when the three last segments of `<root>/..` are
   `install/global/node_modules` (bun's global layout, `AY:ts/globalInstaller.ts:52-57`);
4. Linux and macOS: `<root>/../../../bin/bun`, when `<root>/../..` is named `lib` (npm's prefix,
   `AY:ts/globalInstaller.ts:96-97`). Windows: `<root>\..\..\bun.cmd`, then `<root>\..\..\bun.exe`
   (npm's prefix there, `AY:ts/globalInstaller.ts:85-94`);
5. Linux and macOS: `/usr/local/bin/bun`, then `/opt/homebrew/bin/bun`.

Its directory `D` is appended to the end of `PATH` in this process's environment (`PATH` unset or
empty becomes `/usr/bin:/bin:D`, on Windows `D`), and the hand-back goes on as in 4.1. `env`, or
the helper's own lookup on Windows, then finds bun. Nothing found: the hand-back goes on
to helper v8, which tries Node for this package's JavaScript entry. When neither runtime is
available, it prints a missing-runtime message and exits 127.

Why this way: the helper stays the unchanged template; nothing is exec'ed by a second code path;
and the only visible change, one more directory at the end of `PATH` for the JavaScript and what
it starts, happens in a state in which today `ay` does not start at all (daemons, whose PATH
often lacks `~/.bun/bin`: `AY:ts/serve.ts:5033-5038`). It is item 4 of the list in 1.3.

On Windows candidate 3 is not a convenience. `ay serve install` registers bun's shim
`…\.bun\bin\ay.exe` by its full path (`AY:ts/serve.ts:1115-1118`), and a service's PATH often has
no bun. Today that works, because bun's shim finds `bun.exe` in its own directory (**UNVERIFIED**:
inferred from Windows' search order for a program name and from the comment at
`AY:ts/serve.ts:1098-1099`). The copy in the commands directory has no such neighbour, so without
candidates 1 to 3 a registered daemon would stop starting. A hand check pins it (section 11,
check H4).

### 4.5 The trace line and the reason line

- `RUSTIFY_HANDBACK_TRACE` set and not empty: `js_fallback::run` writes
  `rustify: handed back to the JavaScript` to stderr before it starts the JavaScript
  (`V5:templates/rust/js_fallback.rs:105-110,216-219`). The install smoke test sets the variable
  for a line marked `[native]` or `[handback]` and looks for that text
  (`V5:templates/npm/smoke-command.mjs:7-11`). Neither name nor text may change.
- Under the same variable the front door first writes `agent-yes: hand-back: <reason code>`. It is
  for the person who asks why a start was not native, for the hand-back matrix of 10.6, and for
  counting reasons before the set is widened. Without the variable nothing is written.
- A native answer and a native start write neither line, with or without the variable, and the
  variable is removed from the environment before the runner starts (3.3).

### 4.6 The kill switch

`AGENT_YES_NO_NATIVE` set to any value, also the empty one, hands every invocation of the command
back (rule G1): the version line too. It is read from the environment the command was started
with. It is a setting of the host and is forwarded to a registered serve daemon like the other
`AGENT_YES_*` settings (`AY:ts/nodeRuntime.ts:120-145`); it is documented in the README with the
pull request of step B. The launcher's own switch `RUSTIFY_NO_LINK=1` is something else: it keeps
the launcher in the path and the binary still decides as specified here.

The kill switch is read inside the binary. It is no help when the hand-back itself is what is
broken; section 15 is for that.

### 4.7 Nothing loops, and nothing is carried in the environment

There is no guard variable. A variable set by the hand-back would be inherited by bun, by the
runner and by the agent, so every `ay` that an agent runs would start with it set; and a variable
named `AGENT_YES_*` is copied into a registered serve daemon and kept across registrations
(`AY:ts/nodeRuntime.ts:142-166`, `AY:rs/src/serve/service.rs:642-662`). The protection is seven facts about who starts what, each held by code
and by a test:

- **L1** The hand-back starts one file by its full path, `<root>/dist/agent-yes.js`, through the
  runtime its `#!` line names. It never starts a command by name and never a native file. When
  the entry is missing, bun reports it and exits; nothing is retried.
- **L2** The JavaScript starts the runner by a full path that is never a command's place. Its
  candidates are fixed (`AY:ts/rustBinary.ts:372-383`): `<root>/rs/target/{release,debug}/agent-yes`,
  `<pp>/bin/agent-yes-native` (on Windows its copy `<cache>/<version>/agent-yes-win32-<arch>.exe`),
  `<root>/bin/<file>`, `<cache>/<version>/<file>`. None has a `package.json` beside it, and none
  lies in a directory named `commands-…`. Section 7.3 makes this a check at run time.
- **L3** A runner that the JavaScript starts has `argv[0]` equal to its own full path
  (`AY:ts/execReplace.ts:49`; `spawn` at `AY:ts/cli.ts:263,327`), whose stem is `agent-yes-native`
  or `agent-yes-<platform>…` and never a command name. So neither W1c nor W3 can make it a
  command, even with `AGENT_YES_PACKAGE_ROOT` in its environment.
- **L4** In the Command role `cli::delegate_to_js` is never called (8.2): `decide` hands every
  subcommand back (L1) before the runner starts, and a native start gives the runner the parsed
  arguments, which skips the subcommand check that calls it (`rs/src/main.rs`, `runner_main`).
  The route through `ay` on PATH cannot be reached.
- **L5** A file at a command's place under a command's name is never the runner: it is a Command
  or an Orphan (W1, W1c), and an Orphan starts nothing.
- **L6** In the Standalone role `cli::delegate_to_js` never starts a command that has this
  executable's own name (8.3, step 3).
- **L7** In the Standalone role it resolves its target to a full path and refuses to start it
  when that is this executable itself, or when it cannot tell (8.3, step 4).

Why these are enough. A Command hands back to the JavaScript (L1). The JavaScript ends there, or
starts the runner by path (L2), which is Standalone (L3) and runs the agent: its arguments begin
with `--cli=`, which is no subcommand word, so it delegates nothing. A Command that starts
natively runs the agent and delegates nothing either (8.1). A Standalone binary that is given a
subcommand word, or is started bare under a manager's name, starts the target that
`AGENT_YES_JS_CLI` or `ay` on PATH names. What a package manager or the launcher puts under the
name `ay` is the JavaScript itself (it ends), or it leads, through a link, a shim or a script, to
this binary at a command's place (L5: it hands back or exits 127), or it is the launcher, which
has read `<root>/package.json` before it starts the platform package's file under the name `ay`
with the variable set (`V5:templates/npm/launcher.cjs:1491-1494,1666-1669`: a Command by W3). A
plain copy of the binary that somebody named `ay` and put on PATH is stopped by L6 and L7. Where
the JavaScript starts `ay` or `agent-yes` by name, it is with a new command line (a subcommand, a
start), never the one it was given; its own restarts go through `process.execPath` and its script
(7.1). No other hop exists.

The cases D7 names:

- *Agents that start agents*: an `ay` started inside an agent decides afresh from its place, its
  `argv[0]` and the state; nothing of the outer start reaches it.
- *Serve daemons that copy `AGENT_YES_*`*: `AGENT_YES_PACKAGE_ROOT` is put on both exclude lists
  (7.5); by L3 a copied value would be harmless anyway. `AGENT_YES_NO_NATIVE` is meant to be
  copied.
- *Windows*: bun's `ay.exe` shim and npm's `ay.cmd` start `<cd>\ay.exe`, which is a Command, or an
  Orphan when its record or its package is gone (the launcher is then out of the path and a
  `.bunx` has no way back: `V5:templates/npm/launcher.cjs:113-116`; when the copy itself is gone,
  bun's shim ends with its own error and the binary is not asked). The Orphan exits 127 and
  starts nothing, so the chain of waiting processes that a Standalone copy would build there
  cannot begin. Rust looks a bare program name up in the directory of the running executable
  before PATH; the self-check never starts a bare name (8.3).
- *pnpm*: pnpm's rewritten script starts `<cd>/ay` whenever that file is executable, also when the
  package it names has been moved or removed (`V5:templates/npm/launcher.cjs:735-739` tests the
  file only). There the binary is an Orphan and exits 127; with the variable still valid it is a
  Command. A commands directory that was deleted makes the script fall through to pnpm's own
  line, which starts the launcher (V5 header, rule 3).
- *The renamed package*: `claude-yes` is published without a launcher (D9), so its `ay` is the
  JavaScript. A package under another name that did carry a launcher is handed back whole by
  rule G3 `package-name`, to its own `dist/agent-yes.js`.
- *The root cannot be found*: at a command's place the role is Orphan (exit 127, nothing
  started). Anywhere else it is Standalone, where L6 and L7 hold. With `current_exe()` unknown
  and no role from `argv[0]`, Standalone refuses to delegate at all.

## 5. The native version line

### 5.1 The text

```
agent-yes v<version> (<label>) rust (<build>)
```

followed by one line end, on stdout, exit code 0.

- `<version>`: the `version` of `<root>/package.json`. Rule G3 has made sure it equals the
  binary's own. (The JavaScript prints the installed manifest's version:
  `AY:ts/versionChecker.ts:41-80,405-408`.)
- `<label>`: section 5.2.
- `<build>`: `build_info::BUILD`, `release` or `debug` (`AY:rs/src/build_info.rs:8-11`).

The line begins `agent-yes v<version> (<label>)` exactly as the JavaScript's does
(`AY:ts/versionChecker.ts:405-408`); only what follows differs (D8). The Docker release image's
test needs `v<version>` in the output of `ay --version`
(`AY:.github/workflows/docker-release.yml:90-99`) and keeps passing.

It is answered when rule A1 fires: `-v` as the first argument, or `--version` anywhere, also
after the CLI name and after `--` (`ay claude -- print --version` prints the version line today,
`AY:ts/cli.ts:32`). The JavaScript's tail names what would run the agent that this very command
line starts (`ts` with `--no-rust`, `ts (stream)` with `--stream`: `AY:ts/launchRuntime.ts:43-60`);
the native tail says what answered, `rust (<build>)`. That is inside the deliberate difference of
the tail.

It is answered on every platform, Windows included, on the first run through the launcher and on
later runs.

### 5.2 The install label

A port of `detectInstallMethod` (`AY:ts/versionChecker.ts:367-399`), `installLabel`
(`AY:ts/globalInstaller.ts:160-176`) and `findGlobalInstall` (`AY:ts/globalInstaller.ts:35-103`).
`slash(x)` turns `\` into `/`. `norm(x)` is `slash(x)`, in lower case on Windows only
(`AY:ts/globalInstaller.ts:220-223`). `real(x)` is the canonical path, or `x` when it cannot be
had (`AY:ts/globalInstaller.ts:211-217`).

```
label(root, env, platform):
    r = real(root)
    # versionChecker.ts:372-378. A root with .git never gets here (rule G3).
    if not slash(r + "/dist").contains("node_modules"):  return "source"
    # versionChecker.ts:381-392, the symlinked package directory: cannot fire, r is canonical.
    return install_label(r, env, platform)

install_label(r, env, platform):                      # globalInstaller.ts:160-176
    if m = find_global_install(r, env, platform):  return m        # "bun" | "npm" | "pnpm"
    p = lowercase(slash(r))                           # lower case on every platform (:169)
    # the patterns are regular expressions searched in p, as written at :170-174
    if p.contains("/_npx/"):                                   return "npx"
    if p has a match of   \/bunx-[^/]+\/node_modules\/   :     return "bunx"
    if p.contains("/pnpm/dlx/"):                               return "pnpm dlx"
    if p has a match of   \/store\/v\d+\/links\/   :           return "pnpm"
    if p has a match of   \/yarn\/(data\/)?global\/node_modules\/   :   return "yarn"
    return "project" if basename(dirname(r)) == "node_modules" else "unknown"

find_global_install(r, env, platform):                # globalInstaller.ts:35-103
    modules = dirname(r)
    if basename(modules) != "node_modules":  return none
    # bun (:52-63)
    if the last three segments of norm(modules) are install, global, node_modules:  return "bun"
    if env.BUN_INSTALL_GLOBAL_DIR is not empty
       and norm(modules) == norm(join(real(env.BUN_INSTALL_GLOBAL_DIR), "node_modules")):  return "bun"
    # pnpm (:65-82)
    commands = the keys of "bin" in r/package.json, in file order
               (a string "bin" gives [basename(r)]; an unreadable file gives none)   # :202-209
    if env.PNPM_HOME is not empty:
        for dir in [join(PNPM_HOME, "bin"), PNPM_HOME]:
            for name in commands:
                for t in shim_targets(join(dir, name)):
                    if inside(real(t), r):  return "pnpm"
    if norm(r) has a match of   \/global\/\d+\/(node_modules\/)?\.pnpm\/   :  return "pnpm"     # :80
    # npm (:84-102)
    if platform is Windows:
        prefix = dirname(modules);  marker = lowercase("node_modules/" + basename(r) + "/")
        for name in commands:
            if lowercase(slash(text of prefix/<name>.cmd)).contains(marker):  return "npm"
        return none
    if basename(dirname(modules)) != "lib":  return none
    bin = join(dirname(dirname(modules)), "bin")
    for name in commands:
        t = canonical path of bin/<name>, skipped when it cannot be had
        if inside(t, r):  return "npm"
    return none

shim_targets(file):                                   # globalInstaller.ts:184-200
    text = the file as UTF-8; none when it cannot be read
    - the trimmed rest of a line  "# cmd-shim-target=<rest>"  (first such line), as written
    - for every  "$basedir/<x>"  in the text:  resolve(dirname(file), x)
    - for every  "%~dp0\<x>"  or  "%dp0%\<x>" :  resolve(dirname(file), x with \ as separator)

inside(d, parent):  norm(d) starts with  norm(parent) without a trailing "/"  followed by "/"   # :46-50
```

The whole of `detectInstallMethod` sits in a `try` that answers `unknown`
(`AY:ts/versionChecker.ts:396-398`); the port answers `unknown` where a step above cannot be
carried out.

Notes for the implementer:

- Launcher v5 leaves this intact. Only `ay` is rewired; the first command in `bin` is
  `agent-yes`, whose link, `.cmd` or pnpm script still leads into the package, so npm and pnpm
  installs are still recognised. (When phase 2 maps every command this has to be looked at again:
  on Windows under npm and under pnpm no shim would name the package any more.)
- `BUN_INSTALL_GLOBAL_DIR` cannot hold a value when the label is computed natively (rule B3 hands
  back for every `BUN_*` but `BUN_INSTALL`); the branch is ported anyway, because the same
  function serves section 6 and the fixture.
- On Windows `std::fs::canonicalize` gives a path that starts `\\?\`; `real` drops that prefix
  before any of the text tests above.
- **UNVERIFIED**: that under bun the JavaScript's module directory is always a real path, which
  is what makes the symlink branch dead on both sides. Check 8 of the comparison in 10.6 settles
  it.

## 6. The update-check condition (D5)

The JavaScript calls `checkAndAutoUpdate()` before every agent start and nowhere else
(`AY:ts/cli.ts:101`; the version line, help and subcommands exit before it). The front door asks
whether that call would do anything a user could see or wait for: a fetch, a write of the cache,
an install, a printed line, a second start. It is asked by rule S8 only.

```
update_state(now_ms, env, home_js, root)  ->  NoOp | CheckDue | InstallDue

U1   env.AGENT_YES_NO_UPDATE is set and not empty                -> NoOp        # versionChecker.ts:135
U2   env.AGENT_YES_UPDATED  is set and not empty                 -> NoOp        # :138
U3   <home_js>/.cache/agent-yes/update-check.json cannot be read as UTF-8
                                                                 -> CheckDue    # :16-17, 102-109, 156-165
U4   it is not JSON, not an object, or "checkedAt" is not a JSON number
                                                                 -> CheckDue
U5   now_ms - checkedAt >= 3_600_000                             -> CheckDue    # :18, 157
U6   "latestVersion" is not a JSON string                        -> CheckDue
U7   compare_versions(installed, latestVersion) >= 0             -> NoOp        # :168-169
U8   find_global_install(real(root)) is none                     -> NoOp        # :170-171
U9   not can_update(install)                                     -> NoOp        # :173-180
U10  otherwise                                                   -> InstallDue  # :181-195
```

- `installed` is the `version` of `<root>/package.json` (`AY:ts/versionChecker.ts:168` reads the
  installed manifest, not a compiled-in constant).
- `now_ms` is the system clock in milliseconds. A `checkedAt` in the future counts as fresh, as in
  the JavaScript (`Date.now() - cache.checkedAt < TTL_MS`).
- The cache file is under home_js, not under `XDG_CACHE_HOME` or `AGENT_YES_CACHE_DIR`.
- U2 is the JavaScript's rule and stays in the predicate, which the fixture of 10.4 checks on its
  own. Through `decide` it cannot be reached: rule S7a stands before S8 and hands every start with
  `AGENT_YES_UPDATED` back, because the JavaScript has work of its own to do after an update
  (7.9). The variable is set by the updater's restart only (`AY:ts/versionChecker.ts:221-228`) and
  inherited by what that start runs; no interactive shell has it.
- U3 to U6 lean to the hand-back: where the JavaScript would treat an odd file as fresh or would
  throw into its own `catch`, handing back only costs the start its speed.
- **U8 and U9 are the installs the JavaScript cannot update.** A copy run by npx, bunx or
  `pnpm dlx`, a project's dependency, a yarn install or an unknown layout has no global install
  (`AY:ts/globalInstaller.ts:26-29`); a root-owned prefix is not writable. With a fresh cache the
  JavaScript does nothing and says nothing there (it prints the "not writable" line only on the
  start that fetched, `AY:ts/versionChecker.ts:174-178`), so these starts stay native although a
  newer version exists.

`compare_versions(a, b)` is a port of `AY:ts/versionChecker.ts:272-277,293-297,322-354`:

- `parse(v)`: trim; the whole text must be an optional `v`, then digits with `.`-separated digit
  groups (one or more groups), then optionally `-` and identifiers of `[0-9A-Za-z.-]`, then
  optionally `+` and build text of the same characters. Core = the groups as strings, pre = the
  identifiers split at `.` (none when absent). Anything else does not parse.
- If either side does not parse: 0.
- Compare the core group by group, a missing group as `0`, each pair as digit strings: strip
  leading zeros (keep one digit), the longer is greater, equal length compares as text.
- Both without pre: 0. Only `a` without: 1. Only `b` without: -1.
- Compare pre identifier by identifier: a missing one on `a` gives -1, on `b` gives 1; two
  all-digit identifiers as digit strings; a digit one is below a non-digit one; two non-digit
  ones compare as text.

`can_update(manager, r)` is `AY:ts/globalInstaller.ts:116-130` on Linux and macOS: `access(W_OK)`
succeeds on `dirname(r)` and, for npm, also on `<prefix>/bin`, where `<prefix>` is three
directories above `r`. Windows needs no port in phase 1: rule S1 comes before S8.

A consequence the release has to respect: a prerelease is older than the release with the same
core (`AY:ts/versionChecker.ts:332-335`). An install of a beta, native or not, therefore replaces
itself with the stable package on its first agent start, unless `AGENT_YES_NO_UPDATE` is set
(section 11, "Hand checks").

States in which every start is handed back, exactly as slow as today, and which only a port of
the check can end (section 13): the cache is stale and the registry cannot be reached (the
JavaScript writes no cache after a failed fetch, so each start tries again for up to 3 s,
`AY:ts/versionChecker.ts:161-162,240-242`); the cache cannot be written; an install that fails on
every start; a home directory in which `.agent-yes/native-migration-1` cannot be written (rule
S9a). A normal machine hands one start an hour back for the fetch.

## The reason codes

Every hand-back has exactly one code. Under `RUSTIFY_HANDBACK_TRACE=1` the front
door writes `agent-yes: hand-back: <code>` to stderr before it hands back.

| Code | Rule | When |
| --- | --- | --- |
| `args-not-utf8` | G0 | an argument is not valid UTF-8 |
| `kill-switch` | G1 | `AGENT_YES_NO_NATIVE` is set |
| `home-unknown` | G2 | no home directory |
| `package-unreadable`, `package-name`, `package-version`, `package-unmapped`, `package-git`, `package-path` | G3 | the package is not this binary's own |
| `cwd-gone` | G4 | the working directory is gone |
| `bun-bunfig`, `bun-global-bunfig`, `bun-env`, `bun-config-file` | G5 (B1 to B4) | bun itself would act at start |
| `env-not-utf8` | G6 | an environment entry is not valid UTF-8 |
| `env-file-install-vars` | A1 | a version request where a `.env` file names `PNPM_HOME` or `BUN_INSTALL_GLOBAL_DIR`, or cannot be read |
| `subcommand` | H3 | the first argument is a subcommand word |
| `token-anywhere` | H4 | `--rust`, `--swarm`, `--cli`, `--output-format` anywhere |
| `cwd-flag` | H5 | `--cwd` before `--` |
| `trailing-help` | H6 | the last argument is `help` |
| `grammar-pre`, `grammar-pre-value-cli`, `grammar-timeout-value`, `grammar-duplicate`, `grammar-no-cli`, `grammar-known-flag` | P1 to P6 | not a plain start |
| `windows` | S1 | Windows |
| `no-exec` | S2 | `AGENT_YES_NO_EXEC=1` |
| `verbose-env` | S3 | `VERBOSE` |
| `debug-env` | S3a | `DEBUG` or `DIAGNOSTICS` |
| `tray-auto` | S4 | macOS, `AGENT_YES_TRAY=1` |
| `dyld-env` | S4a | macOS, a `DYLD_*` variable |
| `env-files` | S5 | a `.env` file of T7 in the working directory |
| `nested-background` | S6 | a start whose stdout is not a terminal, without `AGENT_YES_ATTACH=1`, of an installed CLI and not for its help or version |
| `spawn-gate`, `ay-home-empty` | S7 | the spawn gate is configured |
| `post-update` | S7a | `AGENT_YES_UPDATED` |
| `update-check-due`, `update-install-due` | S8 | the update check would act |
| `home-dir-missing` | S9 | no `~/.agent-yes` |
| `migration-due` | S9a | no `~/.agent-yes/native-migration-1` |
| `config-legacy-ts`, `config-unreadable`, `config-shape`, `config-schema`, `config-extra-cli`, `config-patterns`, `config-stream-args` | S10 | a config file needs the JavaScript |
| `exe-dir-config` | S11 | a config file beside the executable |
| `cwd-occupied` | S12 | a live agent is registered in this directory |
| `parent-inferable` | S13 | `AGENT_YES_PID` unset and a registered agent is an ancestor |
| `banner-stdout`, `banner-colour` | SB1, SB2 | stdout of a kind, or a colour setting, under which the banner line was not measured |
| `runner-usage` | 3.7 (Rust only) | the runner's parser refuses the vector |
| `front-door-panic` | 8.1 (Rust only) | the front door panicked |

## What was measured (pull request A)

Linux x64, bun 1.4.0, Node 20.19.2, the runner built from this repository
(`cargo build --release`), each run in homes and working directories of its
own.

- **H6, a trailing `help`** (section 14, item 2): the oracle runs
  `parseCliArgs` as `ts/cli.ts` does on every case of the corpus. yargs prints
  nothing and does not exit for a last word `help` after the CLI name
  (`ay claude help`, `ay -y claude help`, `ay claude --model x help`): the
  launcher would simply start there. H6 stays (handing back is always right)
  and may be dropped in a later pull request.
- **The room left for widening**: hand-backs by shape on which the launcher
  would simply have started, counted by `reference.spec.ts` on every run.
- **The comparison, JavaScript against JavaScript** (`e2e.ts --native none`):
  three command lines, with a terminal and with pipes, two legs each: no
  difference in the probe, exit code, transcript, files, pid index or process
  tree. The control (`AGENT_YES_NO_EXEC=1`) differs in item 5, as it must.
- **`NODE_ENV`** (table T8, section 14, item 23): `production` and `test` change
  nothing in items 1 to 5. The exception of `NODE_ENV` in T8 stays, and rests on
  this comparison: `e2e.ts` fails on any difference under either value.
- **A variable whose value is not UTF-8** (rule G6, section 14, item 22): the
  bytes `ff fe` reach the agent as `U+FFFD U+FFFD` (the bytes `ef bf bd ef bf bd`):
  bun replaces them. G6 stays.
- **What the runner inherits from bun** (section 14, item 6), the JavaScript leg
  against the runner started directly by its path with the same vector, stdout
  and stderr as pipes: the one difference is the file status flags of the
  runner's descriptors 1 and 2, `O_NONBLOCK` set through bun (`04002`) and not
  directly (`02`). Limits, signal dispositions, the signal mask, the umask, the
  environment and the agent's own descriptors are the same.
- **The banner line** (10.7; `tests/fixtures/front-door/banner.json`): the
  JavaScript leg with `ay claude -- probe`, bun 1.4.0, Linux x64, per kind of
  stdout: a terminal (a pty), a socket (a spawn with stdio `"pipe"`: bun gives
  a socketpair, which is also what the comparison's "pipes" runs get) and a
  FIFO (the command piped into `cat`, as in a shell). Each socket and FIFO run
  recorded the kind its command found on its own stdout. 200 of 200 runs had
  the banner in every cell, on this 8-CPU shared machine under load and once
  more pinned to one CPU (`taskset -c 0`; not a container). The terminal cells
  are of the first measurement, before the kind was recorded (a pty by
  construction; a trial run with the record said `terminal`). Every Linux cell
  is "always": a native start on Linux writes the line itself (pull request
  B), and rules SB1 and SB2 stand between S12 and N1, in the reference now and
  in Rust with B. SB1 hands back every kind of stdout that has no cell for the
  system.
- **The banner line on macOS** (10.7, the same measurement): bun 1.4.5, the
  published runner of 1.320.4-beta.896.1 (signed, so the JavaScript's
  `codesign --verify` runs between the line and the `execve` as it does for
  users), on GitHub's `macos-latest` (darwin-arm64, 3 CPUs) and
  `macos-15-intel` (darwin-x64, 4 CPUs), each once as it is and once more
  with every CPU kept busy by one busy loop per CPU (the slower machine).
  200 of 200 runs had the banner in every one of the twelve cells (terminal,
  socket, FIFO; each run's own stdout recorded as the cell's kind). Every
  darwin cell is "always": a native start on macOS writes the line itself, as
  on Linux; a file or `/dev/null` as stdout is still handed back
  (`banner-stdout`).
- **The entry check** runs sampled native decisions and 30 version lines from
  the fixture through the built JavaScript entry with a stand-in runner. It
  checks the first runner invocation and any banner or version output. For
  the bundled Codex Cloud command it covers all first-word cases, checking
  the module worker protocol and the exact tail passed to the worker.
  The module integration check verifies the subsequent Codex launch.

## In Rust (pull request B)

- `rs/src/front_door.rs`: the tables (the literal arrays `reference.spec.ts`
  reads), `decide`, `build_rust_args`, and the predicates of sections 3.8 and
  6 over injected inputs. Its tests reproduce every line of
  `decisions.jsonl` and the pure sections of `probes.json`.
  `BANNER_MEASURED` is the set of kinds of stdout per system that
  `banner.json` measured; the binary does not read the file (the macOS
  builds are made from `rs/` alone), and `front_door::tests::banner_cells`
  fails when the two differ. A native start writes the banner line itself:
  local time, the level as winston coloured it in every measured cell
  (`\x1b[32minfo\x1b[39m`), `agent-yes v<version> (<label>)`.
- `rs/src/front_door_os.rs`: the role (section 2), the real probes, the
  hand-back with the lookup of bun (4.4), the native answer and start, and the
  self-check of `delegate_to_js` in the Standalone role (8.3). Its tests build
  the layouts of 2.3 and evaluate the real probes against the tree vectors of
  `probes.json` in temporary directories.
- `rs/src/js_fallback.rs`: rustify's hand-back helper v8, unchanged but for
  `ROOT_ENV = "AGENT_YES_PACKAGE_ROOT"`, declared `#[rustfmt::skip]` (which
  `cargo fmt --all --check` honours for the file).
- `rs/tests/front_door_orphan.rs`: the built binary at a command's place
  without its package exits 127 and starts nothing.
- `tests/front-door/e2e.ts --native <binary> [--launcher <launcher.cjs>]`: the
  native leg against the JavaScript leg, the hand-back matrix and the relink
  leg. An agent start of the native leg is expected to start natively where
  `banner.json` has a cell for the system and the kind of stdout (Linux and
  macOS: the runs with a terminal and with pipes, and the all-clear row of
  the matrix), with the banner line on its stdout, and to hand back with
  `banner-stdout` elsewhere; each run logs which. The smoke lines of the two
  agent starts are `[native:linux,darwin] [handback:win32]`.

## The release (pull request C2)

From C2 on, a stable release publishes the packed native package: the one
the `rust-build.yml` run of the release's tag packed (job `npm`, artifact
`npm-dist`), and not the repository's own `package.json`. `release.yml`:

- job `release`: semantic-release tags the release; the job dispatches
  `rust-build.yml` at the tag (`--ref <tag>`, `npm=true`), so that every job of
  that run, the pack job included, checks out the tagged commit; it waits for
  the run and gives the job `publish-on-tag` the tag and its commit. It
  runs in the concurrency group `agent-yes-semantic-release-<ref>`, never
  cancelled while active, and checks out the branch as it is when it starts:
  a pending run that a third push cancels loses nothing, the one that stays
  releases every commit since the last tag. A run that starts on a release commit
  has nothing to build: that release is another run's (only a further attempt of
  a run builds it again, to finish it);
- job `publish-on-tag`: npm provenance names the commit of the run that
  publishes (`github.sha`), and the run of a push is at the push's commit, not
  at the release commit semantic-release made after it and tagged, which is
  what was built and packed (1.326.0 attested `2a5b5e8`, two commits before
  its tag `3db45cc`). So the run of a push publishes nothing: this job
  dispatches `release.yml` on the tag (`--ref <tag> -f publish_tag=<tag>`),
  whose commit is the tag's, and waits for that run, so that the run of the
  push still fails when the release did not reach npm;
- job `publish`, only in a run of the tag (`github.ref` is
  `refs/tags/<publish_tag>`): it takes the `rust-build.yml` run of the tag made
  from the run's own commit (and `publish-packed.sh` refuses a real publish
  whose `--sha` is not `GITHUB_SHA`), then `publish-packed.sh --guard-latest` (the script the rehearsal
  and the native beta run), which checks that the release's archives hold the
  binaries that were packed, publishes the six platform builds, waits
  until the registry serves them, and publishes the package users install,
  unless `latest` is already newer (an older pipeline finishing last), and
  waits until npm lists it. From then on no build replaces the archives, which
  it compares once more. Then the Docker image. When the guard stops it, neither this nor the jobs
  `retire` and `verify` run, and the run's summary says so (`superseded`).
  The job is in no concurrency group: GitHub keeps one pending job per group,
  and a third queued run would cancel a pending publish whose tag then never
  reached npm. Two publishes at once are safe: a version already published is
  done, and the job `settle-latest` keeps `latest` from staying back. A
  prerelease of the `beta` branch is published without the guard and goes to
  `beta`;
- job `settle-latest`, after `publish` published a stable version: the guard
  is a check before an act, so an older publish that passed it just before a
  newer one went out can still take `latest` back. This job
  (`.github/scripts/settle-latest.mjs`) reads every version npm lists and
  moves `latest` up to the newest stable one, never down, with `NPM_TOKEN`
  (trusted publishing does not move dist-tags). It runs in the group
  `agent-yes-stable-latest`; the last one to run starts after every publish
  has ended and is listed, so `latest` ends on the newest, and a pending one
  that a newer run cancels loses nothing;
- job `retire`, after `publish` published a stable version: the retirement of
  `claude-yes` (`.github/scripts/retire-claude-yes.mjs`, `docs/cli-migration.md`),
  with `continue-on-error`. It runs in the concurrency group
  `agent-yes-stable-release`, never cancelled while active; a pending one that
  a newer run cancels loses nothing, the newer one converges. Being its own
  job, it can skip neither the Docker image nor `verify`;
- job `verify`, whenever `publish` published (its output `published`, not
  its overall result): the release installed from the real registry and run
  on six runners, with the smoke lines of `rust-build.yml`'s job `npm`, as
  `verify-beta` does for a native beta.

**Finishing a tagged release whose pipeline failed** (a smoke runner, the
proof on one platform, the registry's wait): open the run
`Build Rust Binaries vX.Y.Z` and re-run its failed jobs (its artifacts live
seven days); then
`gh workflow run release.yml --ref vX.Y.Z -f publish_tag=vX.Y.Z`, on the tag:
a dispatch on `main` publishes nothing. Without the first step the dispatch
builds the tag again itself. A release that a newer
one has overtaken needs nothing: the guard stops it.

**Rollback**, when a native release X is bad:

1. `gh variable set HOLD_PROD --body 1 --repo snomiao/agent-yes`: while the
   decision is taken no push makes a stable release and the dispatch
   `publish_tag` publishes nothing; both say so in a notice of their run (job
   `held`).
2. Wait for, or cancel, every `release.yml` run still in flight:
   `gh run list --workflow release.yml --repo snomiao/agent-yes --status in_progress`
   (and `--status queued`), then `gh run watch <id>` or
   `gh run cancel <id> --repo snomiao/agent-yes`. `HOLD_PROD` holds only the
   runs that start after it: a publish already running, or a `settle-latest`
   already queued, would move `latest` back up to X after step 3.
3. `npm dist-tag add agent-yes@<last good version> latest`. New installs, and
   the updater's next check on machines that have not updated yet, get the
   last good version. Installs already on X stay on it. The job
   `settle-latest` would move `latest` up to X again, but it runs only after a
   stable publish, which `HOLD_PROD` holds (step 2 saw to the runs already
   past the hold), and the next release is newer than X.
4. Fix forward, or merge the standing pull request that makes `ay` the
   JavaScript command again. Either way `gh variable delete HOLD_PROD --repo snomiao/agent-yes`
   first: clearing the variable starts no run, the merge's own push releases.
5. `gh workflow run docker-release.yml -f version=<last good version> -f latest=true`.
   `docker/Dockerfile.release` checks the native version line only where the
   package has `rustify/`, so a plain version still builds.
6. `npm deprecate agent-yes@<X> "ay does not start in this version; install agent-yes@latest"`.

The updater runs in the JavaScript. An install whose `ay` cannot hand back
never reaches it through `ay`; `agent-yes <cli>`, `cy` and the `<cli>-yes`
commands do. The README says what such a user does.
