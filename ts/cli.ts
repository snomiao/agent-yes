#!/usr/bin/env bun
// MUST stay the first import: a deleted-and-recreated cwd makes process.cwd()
// throw, and an ES module's imports are evaluated before this file's body, so
// anything below that touches the cwd (the eager config load, execa, bun-pty)
// would crash with a raw stack trace first. See ts/cwdGuard.ts.
import "./cwdGuard.ts";
// Second: it tells the user's variables from those of a .env file here, which
// it can only do before anything changes process.env. See ts/ownEnv.ts.
import "./ownEnv.ts";
import { spawn } from "child_process";
import { resolve } from "node:path";
import { parseCliArgs } from "./parseCliArgs.ts";
import { invokedCliName, legacyAliasNotice } from "./invokedCli.ts";
import { logger } from "./logger.ts";
import { checkAndAutoUpdate, displayVersion, versionString } from "./versionChecker.ts";
import { agentRuntime, getRustBinary, runnerOrNothing } from "./rustBinary.ts";
import { buildRustArgs } from "./buildRustArgs.ts";
import { launchRuntime } from "./launchRuntime.ts";
import { moduleArgs, requireCodexCloud, runModuleCommand } from "./commandModules.ts";

// What `--version` says runs: this TypeScript CLI, and what would run the
// agent this very command line starts (the Rust binaries' own `--version`,
// `ayrs --version` for one, says `rust (debug|release)`).
const runtimeNote = () => {
  try {
    return `ts; agents run in ${agentRuntime(launchRuntime(process.argv))}`;
  } catch {
    // Neither is meant to throw. Should one ever, the version line still comes.
    return "ts";
  }
};

// Only an explicit module operation or a registered manager shortcut owns
// its full argument tail. Resolve those before scanning for global options.
const moduleCommand = await moduleArgs(process.argv);
if (moduleCommand) process.exit(await runModuleCommand(moduleCommand, true));

// Ultra-fast path: skip heavy init for --version/-v
{
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "-v" || rawArgs.includes("--version")) {
    console.log(versionString(runtimeNote()));
    process.exit(0);
  }
}

// `ay box …`: management verbs exit here; `ay box <cli> …` is rewritten into a
// normal `ay <cli> …` launch with the box shim on PATH, so the boxed agent is
// tracked like any other (see ts/box/launch.ts). The shim itself runs
// dist/box-exec.js, never this file. Before the worktree/subcommand blocks,
// which would otherwise see `box` as the first word.
const isBox = process.argv[2] === "box" && !invokedCliName(process.argv);
if (isBox || process.env.AY_BOX_RUN) {
  const { dropTheirs, sayNotTaken } = await import("./ownEnv.ts");
  const unused = dropTheirs();
  if (isBox) sayNotTaken("box", unused);
  // With AY_BOX_RUN it is that launch, started again, or something it starts.
  // After dropTheirs: a .env file here is not to say where.
  await (await import("./box/outside.ts")).enterBoxCwd();
}
if (isBox) {
  if (process.platform === "win32") {
    console.error("ay box: not supported on Windows yet — run it under WSL, macOS or Linux.");
    process.exit(1);
  }
  const { classifyBoxArgs, prepareBoxLaunch } = await import("./box/launch.ts");
  const kind = classifyBoxArgs(process.argv.slice(3));
  if (kind.kind === "error") {
    console.error(kind.message);
    process.exit(1);
  }
  if (kind.kind === "manage") {
    const { cmdBox } = await import("./box/cmd.ts");
    process.exit(await cmdBox(process.argv.slice(3)));
  }
  try {
    await prepareBoxLaunch(process.argv, kind);
  } catch (e) {
    console.error(`ay box: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

// Enter the worktree before config/subcommand modules inspect the cwd. The
// shared parser owns option boundaries: flags after a CLI name or `--` stay
// with that CLI/prompt. The option is stripped before any Rust dispatch.
if (process.argv.slice(2).some((a) => a === "--worktree" || a.startsWith("--worktree="))) {
  try {
    const parsed = parseCliArgs(process.argv);
    if (parsed.worktree !== undefined) {
      if (parsed.appendPrompt || parsed.tray || parsed.install || process.argv.includes("--help")) {
        throw new Error("--worktree is only supported for agent launches");
      }
      const { prepareManagedWorktree, takeWorktreeOption } = await import("./managedWorktree.ts");
      const launch = takeWorktreeOption(process.argv.slice(2), parsed.worktree);
      // Do not import SUPPORTED_CLIS here: it eagerly loads cwd-specific config.
      // Normal CLI validation runs after entering the requested worktree.
      if (!parsed.cli) throw new Error("--worktree requires an agent CLI");
      const dir = await prepareManagedWorktree(process.cwd(), launch.name);
      process.chdir(dir);
      process.argv.splice(2, process.argv.length - 2, ...launch.args);
    }
  } catch (e) {
    console.error(`ay --worktree: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

// Subcommand fast path: `cy ls / read / cat / tail / head / send` bypass the
// agent-spawn machinery (and the --rust dispatch) and operate on the global
// pid index instead. Must run before checkAndAutoUpdate / yargs / Rust spawn.
{
  const rawArg = process.argv[2];
  // Manager-only subcommands (e.g. `setup`) apply only to the generic
  // `ay`/`agent-yes` entry, not to a cli-bound alias like `cy` (= claude-yes):
  // `cy setup …` must run claude with that text, not manage the host.
  const managerCommands = !invokedCliName(process.argv);
  // Intercept bare -h/--help so we show TS subcommands, not just Rust agent-runner options.
  const isHelpFlag = rawArg === "-h" || rawArg === "--help";
  const { isSubcommand, runSubcommand, cmdHelp, isUnknownManagerToken, isBareManagerInvocation } =
    await import("./subcommands.ts");
  const { exitAfterOutput } = await import("./exitAfterOutput.ts");
  if (isHelpFlag && process.argv.length === 3) {
    await cmdHelp(managerCommands);
    await exitAfterOutput(0);
  }
  // Bare `ay` / `agent-yes`: show help. `ay` is the fleet manager, so a
  // zero-argument run is someone asking "what can this do?", not "launch an
  // agent" — launching names a CLI (`ay claude …`), and `cy` remains the
  // no-argument shortcut for claude. Mirrored in rs/src/cli.rs.
  if (isBareManagerInvocation(process.argv, managerCommands)) {
    await cmdHelp(managerCommands);
    await exitAfterOutput(0);
  }
  if (isSubcommand(rawArg, managerCommands)) {
    const code = await runSubcommand(process.argv);
    await exitAfterOutput(code ?? 0);
  }
  // Footgun guard: on the manager entry, a bare first word that is neither a
  // subcommand nor a known CLI is a typo or a newer subcommand on an older build
  // — error instead of silently spawning an agent with it as the prompt (operator
  // 2026-07-26). A spawn must name a CLI: `ay <cli> …` or `ay --cli <cli> …`.
  {
    const { SUPPORTED_CLIS } = await import("./SUPPORTED_CLIS.ts");
    if (isUnknownManagerToken(rawArg, managerCommands, SUPPORTED_CLIS)) {
      process.stderr.write(
        `ay: unknown subcommand or CLI '${rawArg}'.\n` +
          `    See 'ay help' for subcommands. To run an agent, name a CLI:\n` +
          `    'ay <cli> …' (e.g. 'ay claude …') or 'ay --cli <cli> …'.\n`,
      );
      process.exit(1);
    }
  }
}

// Keep version, help, and management output unchanged; warn only on a legacy launch.
const aliasNotice = legacyAliasNotice(process.argv);
if (aliasNotice) process.stderr.write(`${aliasNotice}\n`);

// `--cwd <dir>` on an agent run reads like an agent-yes flag but isn't one — it
// is forwarded to the target CLI, so the agent runs wherever `ay` was invoked.
// Point at `cd <dir> && …` once, then continue. Runs AFTER the subcommand fast
// path above, so subcommand `--cwd` FILTERS (ay ls/status/spawn/schedule) are
// untouched — only a real agent launch reaches here. Suppress the Rust runner's
// mirror of this hint so it isn't printed twice when we spawn the binary below.
{
  const { detectCwdPassthrough, SUPPRESS_CWD_WARN_ENV } = await import("./cwdPassthroughHint.ts");
  const dep = detectCwdPassthrough(process.argv);
  if (dep) {
    console.warn(dep.message);
    process.env[SUPPRESS_CWD_WARN_ENV] = "1";
  }
}

// Check for updates before starting — installs & re-execs if a newer version exists.
// Fast path: cached result (no network), so this adds near-zero latency most of the time.
await checkAndAutoUpdate();

// In the packed native package, where `ay` is the Rust binary: after a
// self-update, run the launcher once so that the command is the binary again;
// and once per home directory, say what was set up while `ay` was a script and
// no longer works. A package without a launcher does neither.
{
  const { nativeRoot, relinkAfterUpdate, migrateOnce } = await import("./nativeMigration.ts");
  const root = nativeRoot();
  if (root) {
    if (process.env.AGENT_YES_UPDATED) relinkAfterUpdate(root);
    await migrateOnce(root);
  }
}

logger.info(versionString());

// Parse CLI arguments (no choices validation — SUPPORTED_CLIS loaded lazily below)
const config = (() => {
  try {
    const parsed = parseCliArgs(process.argv);
    if (parsed.cli === "codex-cloud") requireCodexCloud();
    return parsed;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid launcher flags");
    process.exit(1);
  }
})();
if (
  config.profile !== undefined &&
  (typeof config.profile !== "string" || !config.profile.trim())
) {
  console.error("Use a single nonempty --profile selector");
  process.exit(1);
}
if (
  config.profile !== undefined &&
  !["codex", "codex-cloud", "claude", "agy"].includes(config.cli)
) {
  console.error("--profile requires claude, agy, codex or codex-cloud");
  process.exit(1);
}
const { loadCascadingConfig } = await import("./configLoader.ts");
const { planClaudeStream } = await import("./stream/launch.ts");
const streamCliConfig = (await loadCascadingConfig()).clis?.[config.cli];
if (config.stream && !config.useRust && config.cli !== "claude")
  throw new Error("--stream currently supports claude only in the TypeScript fallback runtime");
const streamLaunch = planClaudeStream(
  config.cli,
  [...(streamCliConfig?.defaultArgs ?? []), ...config.nativeArgs],
  config.explicitPrompt,
  config.stream,
);

// --detach is implemented by the Rust-runtime fork below (same path as a nested
// agent's fork-by-default). Refuse the contradictions up front rather than
// silently running in the foreground.
{
  const { stripDetachFlag } = await import("./forkNested.ts");
  const res = stripDetachFlag(process.argv.slice(2), Boolean(config.detach));
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }
  // The Rust runner is handed process.argv below; drop the flag it doesn't know.
  process.argv.splice(2, process.argv.length - 2, ...res.args);
}
if (config.detach && (config.attach || process.env.AGENT_YES_ATTACH === "1")) {
  console.error("--detach and --attach (or AGENT_YES_ATTACH=1) contradict each other.");
  process.exit(1);
}
if (config.detach && !config.useRust && !streamLaunch) {
  console.error("--detach needs the Rust runtime (drop --no-rust / AGENT_YES_NO_RUST).");
  process.exit(1);
}

// Handle --tray: show system tray icon and block
if (config.tray) {
  const { startTray } = await import("./tray.ts");
  await startTray();
  await new Promise(() => {}); // Block forever, exit via tray quit or signal
}

// Auto-spawn tray icon in background on desktop OS (best-effort, silent failure)
// Must run before --rust spawn since that blocks forever
{
  const { ensureTray } = await import("./tray.ts");
  ensureTray(); // fire-and-forget, don't await
}

// Spawn admission control — applies to a REAL agent launch only (subcommands,
// --version, --tray already handled/exited above; --append-prompt / --version
// below are not launches). Sits BEFORE the --rust dispatch so it gates BOTH the
// Rust and the TypeScript runtimes. Blocks with φ-backoff until there's capacity
// (or fails open after a timeout) so a burst of recursive `ay <cli>` spawns gets
// spaced out instead of storming the host into the OOM-killer. No-op (instant)
// unless maxAgents/minFreeMb is configured — see ts/spawnGate.ts.
if (!config.showVersion && !config.appendPrompt && !config.tray) {
  const { waitForSpawnCapacity } = await import("./spawnGate.ts");
  await waitForSpawnCapacity({
    onWait: (reason, waitedMs) => {
      if (config.verbose || waitedMs === 0)
        console.error(`[agent-yes] spawn gate: ${reason} — waiting…`);
    },
    onProceedAnyway: (reason, waitedMs) =>
      console.error(
        `[agent-yes] spawn gate: ${reason} — waited ${Math.round(waitedMs / 1000)}s, proceeding anyway`,
      ),
  });
}

// Warn if another live agent already occupies this cwd — two agents in one
// working tree clobber each other's files/builds/ports. Sits alongside the
// spawn gate (real-launch only) and BEFORE the --rust dispatch so it covers both
// runtimes. Best-effort, non-blocking; silence with AGENT_YES_NO_CWD_WARN=1.
if (!config.showVersion && !config.appendPrompt && !config.tray) {
  const { warnIfCwdOccupied } = await import("./cwdConflictWarn.ts");
  await warnIfCwdOccupied(process.argv);
}

// The env is a claim a harness can scrub; the process tree is not. When a
// codex/claude shell tool dropped AGENT_YES_PID, recover the spawner from the
// registered ancestor so the child still gets `<ay-init-msg>` and reports back.
// Stamped on process.env so both runtimes inherit it unchanged. Real launches only;
// skipped under test runners and with AGENT_YES_NO_INFER_PARENT=1.
if (!config.showVersion && !config.appendPrompt && !config.tray && !process.env.AGENT_YES_PID) {
  const { inferParentAgentPid } = await import("./spawnerAncestry.ts");
  const parentPid = await inferParentAgentPid();
  if (parentPid) process.env.AGENT_YES_PID = String(parentPid);
}

// Handle --rust (Rust-first): spawn the Rust binary first (including --stream
// and NDJSON auto-detect sessions), falling back to TypeScript only when
// --no-rust is passed or the Rust binary is unavailable.
if (config.useRust) {
  let rustBinary: string | undefined;

  try {
    rustBinary = await getRustBinary({ verbose: config.verbose });
  } catch (err) {
    // Rust binary unavailable (not yet released for this version, or network issue) — fall back to TypeScript
    if (config.verbose) {
      console.error(`[rust] ${err instanceof Error ? err.message : String(err)}`);
      console.error("[rust] Falling back to TypeScript implementation.");
    }
  }
  // Never the npm command `ay` itself: a file at a command's place is no runner.
  if (rustBinary) rustBinary = runnerOrNothing(rustBinary, config.verbose);

  if (!rustBinary && config.detach) {
    console.error(
      "--detach needs the Rust runtime, and its binary is unavailable (try --verbose).",
    );
    process.exit(1);
  }

  if (rustBinary) {
    process.env.AGENT_YES_USAGE_RUNTIME = process.execPath;
    if (process.argv[1]) process.env.AGENT_YES_USAGE_ENTRY = resolve(process.argv[1]);
    const { SUPPORTED_CLIS } = await import("./SUPPORTED_CLIS.ts");
    // For unseparated native stream invocations (`ay claude -p --output-format stream-json ...`),
    // insert `--` before native CLI flags so flags like `-p` or `--verbose` are not consumed by
    // clap. Preserve exact `buildRustArgs` output for `--stream` and already-separated `--` forms
    // so front-door native dispatch and JS fallback stay byte-identical.
    const argvTail = process.argv.slice(2);
    const sepIdx = argvTail.indexOf("--");
    const preSep = sepIdx === -1 ? argvTail : argvTail.slice(0, sepIdx);
    const needsStreamSep =
      Boolean(streamLaunch) &&
      preSep.some((a) => a === "--output-format" || a.startsWith("--output-format="));
    const rustArgs =
      streamLaunch && needsStreamSep
        ? [
            ...(config.profile ? [`--profile=${config.profile}`] : []),
            `--cli=${config.cli}`,
            ...(config.skipPermissions ? ["-y"] : []),
            ...(config.resume ? ["-c"] : []),
            "--",
            ...streamLaunch.args,
            ...(streamLaunch.prompt ? ["--", streamLaunch.prompt] : []),
          ]
        : buildRustArgs(process.argv, config.cli, SUPPORTED_CLIS);

    if (config.verbose) {
      console.log(`[rust] Using binary: ${rustBinary}`);
      console.log("[rust] Argument count:", rustArgs.length);
    }

    // Detach stream sessions cleanly via `detachStream` (which prints the
    // registered CLI pid, not the wrapper pid) when `--detach` is explicitly
    // requested. Never auto-detach non-TTY stream sessions when `AGENT_YES_PID`
    // is set — callers piping JSON/text stdin need stdio intact.
    if (streamLaunch && config.detach) {
      const { detachStream } = await import("./stream/detach.ts");
      const record = await detachStream({
        entry: rustBinary,
        args: rustArgs,
        cwd: config.cwd,
        isBinary: true,
      });
      console.log(`Spawned ${record.cli} stream session as pid ${record.pid}.`);
      console.log(`  ay tail ${record.pid}\n  ay send ${record.pid} "message"`);
      process.exit(0);
    }

    // Non-tty stdout (e.g. an agent ran this via its Bash tool): detach the
    // agent so we don't block the parent's tool call for the whole session, then
    // print how to drive it and exit. `--attach`/AGENT_YES_ATTACH=1 opts out.
    const attach = config.attach || process.env.AGENT_YES_ATTACH === "1";
    const {
      shouldForkNested,
      buildSpawnTutorial,
      waitForRegistration,
      REGISTRATION_LIMIT_MS,
      confirmAgentStarted,
      predictedLogPath,
      detachedChildEnv,
      forkedChildStdin,
    } = await import("./forkNested.ts");
    // Help/version requests and a CLI that is not installed stay in the
    // foreground: their output and exit code are the whole point.
    const cliFound = await (async () => {
      try {
        const { loadSharedCliDefaults } = await import("./configShared.ts");
        const binary =
          streamCliConfig?.binary ?? (await loadSharedCliDefaults())[config.cli]?.binary;
        const { binaryOnPath } = await import("./forkNested.ts");
        return binaryOnPath(binary || config.cli, process.env.PATH, {
          pathExt: process.env.PATHEXT,
        });
      } catch {
        return undefined; // unknown: decide as before
      }
    })();
    if (
      !streamLaunch &&
      shouldForkNested({
        isTTY: Boolean(process.stdout.isTTY),
        ayPid: process.env.AGENT_YES_PID,
        attach,
        detach: config.detach,
        cliArgs: config.cliArgs,
        cliFound,
      })
    ) {
      const { classifyStdin, isNestedPid } = await import("./pipeInput.ts");
      const childStdin = forkedChildStdin({
        stdinKind: classifyStdin(0),
        nested: isNestedPid(process.env.AGENT_YES_PID),
      });
      const forked = spawn(rustBinary, rustArgs, {
        detached: true,
        stdio: [childStdin, "ignore", "ignore"],
        env: detachedChildEnv(process.env),
        cwd: process.cwd(),
      });
      const forkedPid = forked.pid;
      if (!forkedPid) {
        console.error("Failed to spawn agent: no pid.");
        process.exit(1);
      }
      // A box run's owner is now the forked runner, not this launcher, which
      // exits in a moment: `ay box ls` and gc must see the run as running.
      if (process.env.AY_BOX_RUN) {
        const { updateRecord } = await import("./box/fork.ts");
        updateRecord(process.env.AY_BOX_RUN, (r) => (r.ownerPid = forkedPid));
      }
      // Race a fast startup failure against registration becoming visible in the
      // global pid registry — the actual contract `ay tail`/`ay send` need — so we
      // never print a success tutorial for a pid that's dead OR still unaddressable.
      // The wrapper keeps its own per-pid log, so real output stays reachable via
      // `ay tail` even with stdio ignored. Store a pre-formatted message (not a
      // union) — the callbacks run async, so control-flow analysis can't narrow a
      // union here anyway.
      let deathMsg: string | null = null;
      // The wrapper's own exit code, once it is gone: 0 is an agent that already
      // finished, anything else is passed on as this launcher's exit code.
      let exitCode: number | null = null;
      forked.on("error", (err) => {
        deathMsg ??= `Failed to spawn agent: ${err.message}`;
      });
      forked.on("exit", (code, signal) => {
        if (!signal) exitCode = code;
        deathMsg ??= `Agent exited immediately (${signal ?? `code ${code}`}). See: ay tail ${forkedPid}`;
      });
      const finished = () => {
        console.log(
          `Spawned ${config.cli || "agent"} agent as pid ${forkedPid}; it already finished (exit 0).\n` +
            `  ay tail ${forkedPid}    # read its output`,
        );
        process.exit(0);
      };
      const registered = await waitForRegistration(
        forkedPid,
        REGISTRATION_LIMIT_MS,
        () => deathMsg !== null,
        console.error,
      );
      if (deathMsg) {
        if (exitCode === 0) finished();
        console.error(deathMsg);
        process.exit(exitCode || 1);
      }
      if (!registered) {
        forked.unref();
        console.error(
          `Agent pid ${forkedPid} spawned but never became addressable (ay tail/ay send) within ${REGISTRATION_LIMIT_MS / 1000}s.\n` +
            `Log (if written yet): ${predictedLogPath(process.cwd(), forkedPid)}\n` +
            `It may still be starting up — retry: ay tail ${forkedPid}`,
        );
        process.exit(1);
      }
      // Registration only proves the wrapper got far enough to write its record —
      // the CLI can still die immediately after. Confirm it actually started before
      // claiming success, or a caller fanning out reads "Spawned pid N" + exit 0 for
      // a dead agent (#387). Keep the exit/error listeners live until this resolves.
      const started = await confirmAgentStarted(forkedPid, 1500, () => deathMsg !== null);
      forked.unref();
      if (!started.ok) {
        // The registry can say "exited" a moment before our exit event fires.
        if (exitCode === null && forked.exitCode === null)
          await new Promise((resolve) => {
            forked.once("exit", resolve);
            setTimeout(resolve, 1000);
          });
        exitCode ??= forked.exitCode;
        if (exitCode === 0) finished();
        console.error(deathMsg ?? started.reason);
        process.exit(exitCode || 1);
      }
      console.log(buildSpawnTutorial(config.cli || "agent", forkedPid));
      process.exit(0);
    }

    // Become the native binary (execve) instead of idling as its parent: a
    // resident bun launcher costs ~11 MB per lane for nothing. Falls through to
    // the spawn below where exec is unsupported or fails (AGENT_YES_NO_EXEC=1
    // forces the spawn path).
    // Loading the helper itself resolves bun:ffi. Node must reach spawn
    // without evaluating that module.
    if (process.versions.bun && (process.platform === "linux" || process.platform === "darwin")) {
      const { execReplace } = await import("./execReplace.ts");
      execReplace(rustBinary, rustArgs, process.env);
    }

    const child = spawn(rustBinary, rustArgs, {
      stdio: "inherit",
      env: process.env,
      cwd: process.cwd(),
    });

    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        console.error(`Rust binary '${rustBinary}' not found. Try: npx agent-yes --rust --verbose`);
      } else {
        console.error(`Failed to spawn Rust binary: ${err.message}`);
      }
      process.exit(1);
    });

    child.on("exit", (code, signal) => {
      if (signal) {
        process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1));
      }
      process.exit(code ?? 1);
    });

    process.on("SIGINT", () => child.kill("SIGINT"));
    process.on("SIGTERM", () => child.kill("SIGTERM"));

    await new Promise(() => {}); // Never resolves, exits via child.on("exit")
  }
}

if (config.profile !== undefined && config.cli !== "codex-cloud") {
  console.error("Local --profile requires the native Rust runner.");
  process.exit(1);
}

// TypeScript stream fallback (when --no-rust is set or Rust binary is unavailable).
if (streamLaunch) {
  const { runStream } = await import("./stream/runner.ts");
  const args = [...streamLaunch.args];
  if (config.skipPermissions) args.push("--dangerously-skip-permissions");
  if (config.resume) args.push("--continue");
  if (config.detach) {
    const { detachStream } = await import("./stream/detach.ts");
    const record = await detachStream({
      entry: process.argv[1]!,
      args: process.argv.slice(2),
      cwd: config.cwd,
    });
    console.log(`Spawned ${record.cli} stream session as pid ${record.pid}.`);
    console.log(`  ay tail ${record.pid}\n  ay send ${record.pid} "message"`);
    process.exit(0);
  }
  await (await import("./usageCli.ts")).prepareUsage(config.cwd, config.cli);
  process.exit(
    await runStream({
      ...config,
      ...streamLaunch,
      cliArgs: args,
      binary: streamCliConfig?.binary,
      input: process.stdin.isTTY ? undefined : process.stdin,
    }),
  );
}

// Handle --version: display version and exit (also reached when --version comes after other flags)
if (config.showVersion) {
  await displayVersion(runtimeNote());
  process.exit(0);
}

// Handle --append-prompt: write to active IPC (FIFO/Named Pipe) and exit
if (config.appendPrompt) {
  const { PidStore } = await import("./pidStore.ts");
  const ipcPath = await PidStore.findActiveFifo(process.cwd());
  if (!ipcPath) {
    console.error("No active agent with IPC found in current directory.");
    process.exit(1);
  }

  try {
    if (process.platform === "win32") {
      // Windows named pipe
      const { connect } = await import("net");
      await new Promise<void>((resolve, reject) => {
        const client = connect(ipcPath);
        client.on("connect", () => {
          client.write(config.appendPrompt + "\r");
          client.end();
          console.log(`Sent prompt to Windows named pipe: ${ipcPath}`);
          resolve();
        });
        client.on("error", (error) => {
          console.error(`Failed to connect to named pipe: ${error}`);
          reject(error);
        });
        // Timeout after 5 seconds
        setTimeout(() => {
          client.destroy();
          reject(new Error("Connection timeout"));
        }, 5000);
      });
    } else {
      // Linux FIFO (original implementation)
      const { writeFileSync, openSync, closeSync } = await import("fs");
      const fd = openSync(ipcPath, "w");
      writeFileSync(fd, config.appendPrompt + "\r");
      closeSync(fd);
      console.log(`Sent prompt to FIFO: ${ipcPath}`);
    }
  } catch (error) {
    console.error(`Failed to send prompt: ${error}`);
    process.exit(1);
  }
  process.exit(0);
}

// Validate CLI name
if (!config.cli) {
  config.cli = "claude"; // default to claude, for smooth UX
  logger.warn("Warning: No CLI name provided. Using default 'claude'.");
}

// console.log(`Using CLI: ${config.cli}`);

if (config.verbose) {
  process.env.VERBOSE = "true"; // enable verbose logging in yesLog.ts
  console.log("Launching", config.cli, "with verbose logging");
}

const { default: cliYes } = await import("./index.ts");
await (await import("./usageCli.ts")).prepareUsage(config.cwd, config.cli);
const { exitCode } = await cliYes({ ...config, autoYes: config.autoYes });

console.log("exiting process");
process.exit(exitCode ?? 1);
