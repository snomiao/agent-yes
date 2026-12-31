import {
  answeredLineRawSends,
  carryLineActed,
  currentFullScreenOwned,
  dropStaleRaw,
  heartbeatPlan,
  claimLineTypingMatches,
  retainFullScreenRaw,
  updateFullScreenOwned,
  selectFullScreenSendsOwned,
  serializeTicks,
} from "./heartbeatPrecedence.ts";
import { homedir as codexUserHome } from "node:os";
import { CodexRestart, RestartKeys } from "./resume/codexRestart.ts";
import { ConptyModeFilter } from "./conptyModeFilter.ts";
import { codexSubcommandIndex, localCodexTui } from "./codexFlags.ts";
import { randomBytes } from "node:crypto";
import { QueuedImmediate } from "./queuedImmediate.ts";
import { writeMarker } from "./stdinActivity.ts";
import { SubagentApproval } from "./subagentApproval.ts";
import { execaCommandSync, parseCommandString } from "execa";
import { fromWritable } from "from-node-stream";
import { mkdir, open, readFile, stat, writeFile } from "fs/promises";
import path from "path";
import DIE from "phpdie";
import sflow from "sflow";
import { XtermProxy } from "./xterm-proxy.ts";
import { agentYesHome } from "./agentYesHome.ts";
import {
  extractSessionId,
  getSessionForCwd,
  isCodexFamily,
  storeSessionForCwd,
} from "./resume/codexSessionManager.ts";
import pty, { ptyPackage } from "./pty.ts";
import { removeControlCharacters } from "./removeControlCharacters.ts";
import {
  isTerminalQueryOnly,
  isTerminalReply,
  isUnpromptedTerminalReply,
} from "./terminalReply.ts";
import { fillPtyTerminalEnv, stripClaudeSessionPin } from "./sessionEnv.ts";
import { acquireLock, releaseLock, shouldUseLock } from "./runningLock.ts";
import { logger } from "./logger.ts";
import { createFifoStream } from "./beta/fifo.ts";
import { withIpcLock } from "./ipcLock.ts";
import { listPending } from "./composerGuard.ts";
import { IdleHooks, idleClients } from "./idleHooks.ts";
import { listenIdle } from "./idleSocket.ts";
import { PidStore } from "./pidStore.ts";
import { StdinReplyTracker } from "./terminalReply.ts";
import { TitlePublisher, TitleScanner } from "./titleScanner.ts";
import {
  sendEnter,
  sendMessage,
  sendTypingMatch,
  shouldHandleRobustExit,
  shutdownAgent,
} from "./core/messaging.ts";
import {
  AUTO_RETRY_GIVE_UP_MS,
  AUTO_RETRY_MIN_IDLE_MS,
  AUTO_RETRY_REASON_FALLBACK,
  autoRetryBackoffMs,
  buildAutoRetryMessage,
  classifyAutoRetryReason,
  formatDurationSecs,
  shouldFireRetry,
} from "./autoRetry.ts";
import {
  CTRL_END,
  retainScrollBottomSent,
  scrollBottomIdleMs,
  shouldScrollBottom,
} from "./scrollBottom.ts";
import { recordInbox } from "./messageLog.ts";
import { initializeLogPaths, setupDebugLogging, saveDeprecatedLogFile } from "./core/logging.ts";
import { spawnAgent } from "./core/spawner.ts";
import { resolveProgram } from "./resolveBinary.ts";
import { AgentContext } from "./core/context.ts";
import { createTerminatorStream } from "./core/streamHelpers.ts";
import { globalAgentRegistry } from "./agentRegistry.ts";
import { notifyWebhook } from "./webhookNotifier.ts";
import { readGlobalPids } from "./globalPidIndex.ts";
import * as reaper from "./reaper.ts";
import { derivePermissions } from "./agentPermissions.ts";
import { usageRetryAllowed } from "./usagePace.ts";
import {
  hasFullScreenTypingRespond,
  hasRawLineTypingRespond,
  anyMatchFresh,
  RawTypingGuard,
  matchFullScreenTypingRespond,
  matchLineTypingRespond,
  matchesWorkingScreen,
} from "./configShared.ts";
import {
  PipeSource,
  classifyStdin,
  collectFirstBatch,
  composePrompt,
  createEnvelopeRenderer,
  createFits,
  decideStdin,
  decodeStdin,
  envNumber,
  flattenForTyping,
  PUMP_EXIT_QUEUED,
  releaseStdinToDevNull,
  waitForTurnToSettle,
  PASTE_DEFERRED,
  pipeBoxOccupied,
  pasteAndSubmit,
  waitWhileBusy,
  waitWhileDraft,
  isInteractive,
  isNestedPid,
  openControllingTty,
  parseStdinEnv,
  runPipePump,
  composerBlocksPipe,
  localKeystrokeActive,
  STDIN_REMARK_PLAIN,
  type PumpResult,
} from "./pipeInput.ts";
import { framePaste as frameAsPaste, shouldFramePaste } from "./bracketedPaste.ts";
import { ownEnv } from "./ownEnv.ts";

export { removeControlCharacters };
export { AgentContext };

// `ay todo` library surface — only symbols listed here reach the published
// `dist/index.js` a consuming project (e.g. a thin project-specific shell
// around this engine) actually imports; creating the underlying modules
// alone is not sufficient.
export { openStore, TodoStore, CycleError } from "./todoStore.ts";
export type {
  TodoRecord,
  CreateInput,
  ListFilter,
  GateRegistration,
  GateEvidence,
} from "./todoStore.ts";
export {
  LIFECYCLES,
  DONE_STATE,
  ORPHANED_STATE,
  nextStates,
  canTransition,
  requiredGate,
  initialState,
  statesOf,
  isKnownKind,
} from "./todoLifecycle.ts";
export type { LifecycleKind, LifecycleGraph, LifecycleTransition } from "./todoLifecycle.ts";
export { monitorHint, describeBlock } from "./todoBlock.ts";
export type { TodoBlock, MonitorHint } from "./todoBlock.ts";
export { unblockedTasks, openBlockers, renderTree, renderDigest } from "./todoDigest.ts";
export { reconcileTodos } from "./todoAutomation.ts";
export type { TodoAction, LiveAgent } from "./todoAutomation.ts";
export { listAsks, listAsksForProject, answerAsk, hasTodoStore } from "./askApi.ts";
export type { AskItem, AnswerInput, AnswerResult } from "./askApi.ts";

// Raw PTY logs are an append-only capture; the reader (`readLogForRender`) only
// ever replays the trailing ~64 MiB, so older bytes are dead weight on disk (a
// runaway capture was seen at ~1 GB). Once the file passes RAW_LOG_TRIGGER_BYTES,
// compact it to its last RAW_LOG_KEEP_BYTES (kept above the render window so no
// visible output is lost). Mirrors the Rust runtime's LogWriter cap in
// rs/src/log_files.rs — keep the two in sync.
const RAW_LOG_KEEP_BYTES = 80 * 1024 * 1024;
const RAW_LOG_TRIGGER_BYTES = 160 * 1024 * 1024;

/** Shrink a raw log to its trailing `keepBytes` **in place** (rewrite tail→front
 * + truncate), returning the new length. Deliberately NOT temp-file+rename:
 * rename swaps the inode, freezing any live follower (`ay serve` `/api/tail`,
 * incl. the agent-yes.com viewer over WebRTC) whose fd is bound to the old inode.
 * Rewriting the same inode lets serve's `if (size < offset) offset = size`
 * "truncated/rotated" guard resume the stream. Mirrors rs/src/log_files.rs. */
async function compactRawLogTail(logPath: string, keepBytes = RAW_LOG_KEEP_BYTES): Promise<number> {
  const fh = await open(logPath, "r+");
  try {
    const { size } = await fh.stat();
    if (size <= keepBytes) return size;
    // Read the tail fully before overwriting the front so it can't be clobbered.
    const buf = Buffer.allocUnsafe(keepBytes);
    const { bytesRead } = await fh.read(buf, 0, keepBytes, size - keepBytes);
    await fh.write(buf, 0, bytesRead, 0);
    await fh.truncate(bytesRead);
    return bytesRead;
  } finally {
    await fh.close();
  }
}

export type AgentCliConfig = {
  // cli
  install?:
    | string
    | { powershell?: string; bash?: string; npm?: string; unix?: string; windows?: string }; // hint user for install command if not installed
  version?: string; // hint user for version command to check if installed
  binary?: string; // actual binary name if different from cli, e.g. cursor -> cursor-agent
  // Env vars injected into the spawned agent (e.g. glm points `claude` at Z.AI).
  // Values support ${VAR} expansion against the launching env; an entry whose
  // variable is unset is skipped so it can't blank out an inherited value.
  env?: Record<string, string>;
  defaultArgs?: string[]; // function to ensure certain args are present
  yesArgs?: string[]; // appended when `-y`/--yes is passed: the per-CLI "yolo" flag (claude: --dangerously-skip-permissions; codex: --dangerously-bypass-approvals-and-sandbox)
  help?: string; // documentation/help URL for the CLI
  bunx?: boolean; // metadata for bunx-based launches
  systemPrompt?: string; // flag name for system prompt injection
  system?: string; // system prompt content to inject

  // status detect, and actions
  ready?: RegExp[]; // regex matcher for stdin ready. Set to empty array [] to disable ready check entirely.
  fatal?: RegExp[]; // array of regex to match for fatal errors
  working?: RegExp[]; // regex matcher for working status
  updateAvailable?: RegExp[]; // regex matcher for update available banners
  exitCommands?: string[]; // commands to exit the cli gracefully
  promptArg?: (string & {}) | "first-arg" | "last-arg" | "typed"; // argument name to pass the prompt, e.g. --prompt, first-arg for positional arg, or "typed" to type it into an interactive session after ready (shells)

  // handle special format
  /**
   * The CLI turns bracketed-paste mode on (DECSET 2004), so `ay send` can
   * deliver a body as ONE paste instead of a burst the CLI has to segment by
   * timing — see ts/bracketedPaste.ts for the failure this prevents. Opt-in
   * because a CLI without the mode would show the markers as literal text.
   * Verify before setting it: the agent's `.raw.log` contains `ESC[?2004h`.
   */
  bracketedPaste?: boolean;
  noEOL?: boolean; // if true, do not split lines by \n when handling inputs, e.g. for codex, which uses cursor-move csi code instead of \n to move lines

  // auto responds
  enter?: RegExp[]; // array of regex to match for sending Enter
  enterExclude?: RegExp[]; // array of regex to exclude from auto-enter (even if enter matches)
  typingRespond?: { [message: string]: RegExp[] }; // type specified message to a specified pattern
  autoRetry?: RegExp[]; // recoverable API errors (overload/rate-limit/usage-limit): type "retry" with exponential backoff (up to 8h) instead of exiting
  scrolledUp?: RegExp[]; // fullscreen transcript scrolled away from the bottom (see ts/scrollBottom.ts)
  needsInput?: RegExp[]; // agent is blocked on an interactive selection menu it did NOT auto-resolve; surfaced as the `needs_input` state by `ay ls`/`ay status`; while one is on screen the run loop also lets user keystrokes through before the first ready match

  // crash/resuming-session behaviour
  restoreArgs?: string[]; // arguments to continue the session when crashed
  restartWithoutContinueArg?: RegExp[]; // array of regex to match for errors that require restart without continue args
  resumeCommand?: RegExp; // optional: scraped from the agent's log on `ay restart`. Capture group 1 is the argument string (whitespace-split) to relaunch with — i.e. a resume command the CLI printed, like "--resume <id>". When absent or unmatched, restart falls back to restoreArgs (e.g. --continue).
};
export type AgentYesConfig = {
  configDir?: string; // directory to store agent-yes config files, e.g. session store
  logsDir?: string; // directory to store agent-yes log files
  clis: { [key: string]: AgentCliConfig };
};

// load user config from agent-yes.config.ts if exists (in ./clisConfig.ts,
// which does not load the PTY module; see there)
import { config, CLIS_CONFIG } from "./clisConfig.ts";
export { config, CLIS_CONFIG };

/**
 * Main function to run agent-cli with automatic yes/no responses
 * @param options Configuration options
 * @param options.continueOnCrash - If true, automatically restart agent-cli when it crashes:
 *   1. Shows message 'agent-cli crashed, restarting..'
 *   2. Spawns a new 'agent-cli --continue' process
 *   3. Re-attaches the new process to the shell stdio (pipes new process stdin/stdout)
 *   4. If it crashes with "No conversation found to continue", exits the process
 * @param options.exitOnIdle - Exit when agent-cli is idle. Boolean or timeout in milliseconds, recommended 5000 - 60000, default is false
 * @param options.cliArgs - Additional arguments to pass to the agent-cli CLI
 * @param options.removeControlCharactersFromStdout - Remove ANSI control characters from stdout. Defaults to !process.stdout.isTTY
 * @param options.disableLock - Disable the running lock feature that prevents concurrent agents in the same directory/repo
 *
 * @example
 * ```typescript
 * import agentYes from 'agent-yes';
 * await agentYes({
 *   prompt: 'help me solve all todos in my codebase',
 *
 *   // optional
 *   cliArgs: ['--verbose'], // additional args to pass to agent-cli
 *   exitOnIdle: 30000, // exit after 30 seconds of idle
 *   robust: true, // auto restart with --continue if claude crashes, default is true
 *   logFile: 'claude-output.log', // save logs to file
 *   disableLock: false, // disable running lock (default is false)
 * });
 * ```
 */
/** Words Codex reads as a subcommand when they lead its argv. */
const CODEX_SUBCOMMAND_WORDS: ReadonlySet<string> = new Set([
  "exec",
  "resume",
  "app-server",
  "review",
  "login",
  "logout",
  "mcp",
  "fork",
  "cloud",
  "apply",
  "sandbox",
  "debug",
  "features",
  "completion",
  "mcp-server",
  // Aliases: `e` = exec, `a` = apply.
  "e",
  "a",
  "help",
]);

/** Does a leading Codex subcommand mean a first-arg prompt must go after the arguments? */
export function promptBelongsAfterSubcommand(cli: string, cliArgs: readonly string[]): boolean {
  return cli.startsWith("codex") && codexSubcommandIndex(cliArgs) !== undefined;
}

/**
 * Where a `first-arg` prompt goes: first, except after a leading Codex subcommand, where it
 * follows the arguments. A dash-leading prompt there gets a `--` so Codex never reads
 * `--help` as a flag.
 */
export function withFirstArgPrompt(cli: string, cliArgs: string[], prompt: string): string[] {
  const hasSeparator = cliArgs.includes("--");
  if (cli === "codex-cloud" && !promptBelongsAfterSubcommand(cli, cliArgs))
    return hasSeparator ? [...cliArgs, prompt] : [...cliArgs, "--", prompt];
  if (!promptBelongsAfterSubcommand(cli, cliArgs)) {
    // A prompt that Codex would read as a flag or subcommand must not lead the argv: it goes
    // last, behind `--`, so it stays literal prompt text.
    if (cli.startsWith("codex") && (prompt.startsWith("-") || CODEX_SUBCOMMAND_WORDS.has(prompt)))
      return hasSeparator ? [...cliArgs, prompt] : [...cliArgs, "--", prompt];
    return [prompt, ...cliArgs];
  }
  // After `exec` / `resume`: a dash-leading prompt, or `resume` / `review` after `exec` (which would be
  // the nested subcommand), gets `--`.
  const sub = codexSubcommandIndex(cliArgs);
  const needsSeparator =
    prompt.startsWith("-") ||
    (sub !== undefined &&
      cliArgs[sub] === "exec" &&
      (prompt === "resume" || prompt === "review" || prompt === "help"));
  return needsSeparator && !hasSeparator ? [...cliArgs, "--", prompt] : [...cliArgs, prompt];
}

export default async function agentYes({
  cli,
  profile,
  cliArgs = [],
  skipPermissions = false,
  prompt,
  robust = true,
  cwd,
  env,
  exitOnIdle,
  logFile,
  removeControlCharactersFromStdout = false, // = !process.stdout.isTTY,
  verbose = false,
  queue = false,
  install = false,
  resume = false,
  useSkills = false,
  useStdinAppend = false,
  autoYes = true,
  idleAction,
  swarmHint = true,
}: {
  profile?: string;
  cli: keyof typeof CLIS_CONFIG;
  cliArgs?: string[];
  skipPermissions?: boolean; // if true (`-y`/--yes), append the per-CLI yesArgs ("yolo" flag)
  prompt?: string;
  robust?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  exitOnIdle?: number;
  logFile?: string;
  removeControlCharactersFromStdout?: boolean;
  verbose?: boolean;
  queue?: boolean;
  install?: boolean; // if true, install the cli tool if not installed, e.g. will run `npm install -g cursor-agent`
  resume?: boolean; // if true, resume previous session in current cwd if any
  useSkills?: boolean; // if true, prepend SKILL.md header to the prompt for non-Claude agents
  useStdinAppend?: boolean; // if true, enable FIFO input stream on Linux,  for additional stdin input
  autoYes?: boolean; // if true, auto-yes is enabled (default), toggle with Ctrl+Y during session
  idleAction?: string; // if set, type this message when idle instead of exiting
  swarmHint?: boolean; // if true (default), inject peer discovery hint when other agents are running; --no-swarm-hint to opt out
}) {
  if (!cli) throw new Error(`cli is required`);
  const conf =
    CLIS_CONFIG[cli] ||
    DIE(`Unsupported cli tool: ${cli}, current process.argv: ${process.argv.join(" ")}`);

  const cloud = cli === "codex-cloud";
  if (
    (cloud || cli === "codex") &&
    cliArgs.some((a) => a === "--account" || a.startsWith("--account="))
  )
    throw new Error("Unknown --account. Use --profile before the Codex CLI name");
  const selected =
    profile !== undefined || cloud || cli === "codex"
      ? await (
          await import("./codexProfiles.ts")
        ).selectCodexProfile(cli, profile, conf.binary, env ?? process.env, conf.env)
      : undefined;
  if (cloud || selected) {
    if (resume)
      throw new Error("Use resume with an explicit thread ID for Cloud or a named Codex profile");
    robust = false;
  }
  if (cloud) {
    if (skipPermissions) throw new Error("codex-cloud does not support --yes");
    if (
      conf.binary !== "codex" ||
      conf.defaultArgs?.length !== 1 ||
      conf.defaultArgs[0] !== "--cloud"
    )
      throw new Error("codex-cloud requires the built-in codex --cloud launch");
    autoYes = false;
    useSkills = false;
    swarmHint = false;
  }

  // Acquire lock before starting agent (if in git repo or same cwd and lock is not disabled)
  const workingDir = cwd ?? process.cwd();
  if (queue) {
    if (queue && shouldUseLock(workingDir)) {
      await acquireLock(workingDir, prompt ?? "Interactive session");
    }

    // Register cleanup handlers for lock release
    const cleanupLock = async () => {
      if (queue && shouldUseLock(workingDir)) {
        await releaseLock().catch(() => null); // Ignore errors during cleanup
      }
    };

    process.on("exit", () => {
      if (queue) releaseLock().catch(() => null);
    });
    process.on("SIGINT", async (code) => {
      await cleanupLock();
      process.exit(code);
    });
    process.on("SIGTERM", async (code) => {
      await cleanupLock();
      process.exit(code);
    });
  }

  // Initialize process registry
  const pidStore = new PidStore(workingDir);
  await pidStore.init();

  // Track when user sends Ctrl+C to avoid treating intentional exit as crash
  let userSentCtrlC = false;
  // Piped stdin (ts/pipeInput.ts): the pump waits for the prompt to be handled,
  // and a delivery failure is reported once the terminal is restored at exit.
  const promptHandled = Promise.withResolvers<void>();
  let pumpFailure: PumpResult | undefined;

  // What is on fd 0? A pipe or file means `producer | ay <cli> ...`: the text
  // reaches the agent as messages and keystrokes come from /dev/tty instead
  // (ts/pipeInput.ts). Decided once, before anything reads stdin. The launcher
  // (ts/cli.ts) must never consume stdin before this point.
  const stdinPlan = decideStdin({
    kind: classifyStdin(),
    env: parseStdinEnv(process.env.AGENT_YES_STDIN),
    promptArg: conf.promptArg,
    nested: isNestedPid((env ?? process.env).AGENT_YES_PID),
    interactive: isInteractive(),
    windows: process.platform === "win32",
    stream: false, // --stream never reaches here (ts/cli.ts runs the stream runner)
    swarm: false, // --swarm is Rust-only
    graceMs: envNumber(process.env.AGENT_YES_STDIN_GRACE_MS),
    capUnits: envNumber(process.env.AGENT_YES_STDIN_CAP),
  });
  if (verbose) logger.debug(`[stdin] plan: ${JSON.stringify(stdinPlan)}`);
  if (stdinPlan.mode === "off") releaseStdinToDevNull(); // the producer gets EPIPE
  const pipeInput = stdinPlan.mode === "message" ? stdinPlan : undefined;
  // Piped text: start reading now so the first batch collects while we start up.
  const pipeSource = pipeInput
    ? new PipeSource(decodeStdin(process.stdin), () => process.stdin.destroy())
    : undefined;
  const firstBatch =
    pipeInput?.compose && pipeSource
      ? collectFirstBatch(pipeSource, {
          graceMs: pipeInput.graceMs,
          capUnits: pipeInput.capUnits,
        })
      : undefined;
  // Keystrokes for a piped session come from the controlling terminal, in raw
  // mode; undefined (no tty, background job) means pipe-only.
  const controllingTty = stdinPlan.mode === "legacy" ? undefined : openControllingTty();
  if (controllingTty) process.on("exit", () => controllingTty.close());
  if (stdinPlan.mode === "legacy") {
    if (verbose)
      logger.debug(
        `[stdin] isTTY: ${process.stdin.isTTY}, setRawMode available: ${!!process.stdin.setRawMode}`,
      );
    process.stdin.setRawMode?.(true); // must be called any stdout/stdin usage
    if (verbose) logger.debug(`[stdin] Raw mode set, isRaw: ${(process.stdin as any).isRaw}`);
  }

  // XtermProxy: headless xterm emulator that auto-responds to all terminal
  // queries (DSR, DA, etc.) so the spawned CLI never blocks waiting for replies.
  // writeToPty is set after shell spawn (see below).
  let shellWrite: (data: string) => void = () => {};
  const xtermProxy = new XtermProxy({
    ...getTerminalDimensions(),
    writeToPty: (data) => shellWrite(data),
  });

  logger.debug(`Using ${ptyPackage} for pseudo terminal management.`);

  // Detect if running as sub-agent
  const isSubAgent = !!process.env.CLAUDE_PPID;
  if (isSubAgent)
    logger.info(`[${cli}-yes] Running as sub-agent (CLAUDE_PPID=${process.env.CLAUDE_PPID})`);

  // Apply CLI specific configurations (moved to CLI_CONFIGURES)
  const cliConf = (CLIS_CONFIG as Record<string, AgentCliConfig>)[cli] || {};
  const cloudSub = cloud ? codexSubcommandIndex(cliArgs) : undefined;
  if (cloudSub !== undefined) {
    cliArgs = [...cliArgs];
    cliArgs.splice(cloudSub + 1, 0, "--cloud");
  } else {
    cliArgs = cliConf.defaultArgs ? [...cliConf.defaultArgs, ...cliArgs] : cliArgs;
  }

  // `-y`/--yes appends the per-CLI "yolo" args. Each CLI declares its own:
  // claude → --dangerously-skip-permissions; codex →
  // --dangerously-bypass-approvals-and-sandbox (codex rejects the claude flag,
  // and its bwrap sandbox can't init inside an already-sandboxed container).
  if (skipPermissions && cliConf.yesArgs?.length) {
    cliArgs = [...cliArgs, ...cliConf.yesArgs];
  }

  // Capture launch flags before adding a task, --continue or any injected text.
  const checkCodexSocket =
    cli === "codex" && (cliConf.binary ?? cli) === "codex" && localCodexTui(cliArgs, prompt);
  const restartBase = [...cliArgs];

  // The AGENT_YES_PID we INHERITED is the wrapper pid of the agent that spawned
  // us — see the ptyEnv block below, which reads the same value before re-stamping
  // it with our own pid. Resolved here (before any prompt decoration) because the
  // `<ay-init-msg>` wrapper has to go around the RAW task, with the SKILL.md
  // header and the peer hint prepended outside it: those are ambient guidance, not
  // part of what the parent asked for.
  const inheritedParentPid = ((): number | undefined => {
    const n = Number((env ?? (process.env as Record<string, string>)).AGENT_YES_PID);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  })();

  // The task as the caller wrote it, before any wrapping/prefixing and before
  // promptArg clears it — used for the registry (so `ay ls` shows the agent's
  // role, not wrapper boilerplate) and to remind the parent what it asked for
  // when a report fires.
  const originalPrompt = prompt;

  // Wrap a sub-agent's initial prompt in `<ay-init-msg …>` — same attribution +
  // reply route `ay send` puts on every later message, plus the reporting duty.
  // No-ops for a top-level (human-launched) agent and for an interactive session
  // with no prompt. See ts/initMsg.ts (mirrored in rs/src/init_msg.rs).
  if (!cloud && prompt && inheritedParentPid) {
    try {
      const { resolveSpawner } = await import("./parentLink.ts");
      const spawner = await resolveSpawner(inheritedParentPid);
      if (spawner) {
        const { buildInitMsg } = await import("./initMsg.ts");
        const { formatIdentity } = await import("./identity.ts");
        // The spawner runs on THIS host (we resolved it from a local wrapper
        // pid), so the local user/host and its cwd's branch are the right
        // defaults — the same call rs/src/main.rs makes.
        const identity = formatIdentity({ cwd: spawner.cwd, pid: spawner.pid });
        prompt = buildInitMsg(prompt, spawner, randomBytes(4).toString("hex"), identity);
      }
    } catch (error) {
      // Attribution is never worth failing a spawn over.
      if (verbose) logger.warn("[init-msg] failed to wrap initial prompt:", { error });
    }
  }

  // If enabled, read SKILL.md header and prepend to the prompt for non-Claude agents
  try {
    const workingDir = cwd ?? process.cwd();
    if (useSkills && cli !== "claude") {
      // Find git root to determine search boundary
      let gitRoot: string | null = null;
      try {
        const result = execaCommandSync("git rev-parse --show-toplevel", {
          env: ownEnv(),
          extendEnv: false,
          cwd: workingDir,
          reject: false,
        });
        if (result.exitCode === 0) {
          gitRoot = result.stdout.trim();
        }
      } catch {
        // Not a git repo, will only check cwd
      }

      // Walk up from cwd to git root (or stop at filesystem root) collecting SKILL.md files
      const skillHeaders: string[] = [];
      let currentDir = workingDir;
      const searchLimit = gitRoot || path.parse(currentDir).root;

      while (true) {
        const skillPath = path.resolve(currentDir, "SKILL.md");
        const md = await readFile(skillPath, "utf8").catch(() => null);
        if (md) {
          // Extract header (content before first level-2 heading `## `)
          const headerMatch = md.match(/^[\s\S]*?(?=\n##\s)/);
          const headerRaw = (headerMatch ? headerMatch[0] : md).trim();
          if (headerRaw) {
            skillHeaders.push(headerRaw);
            if (verbose)
              logger.info(`[skills] Found SKILL.md in ${currentDir} (${headerRaw.length} chars)`);
          }
        }

        // Stop if we've reached git root or filesystem root
        if (currentDir === searchLimit) break;

        const parentDir = path.dirname(currentDir);
        if (parentDir === currentDir) break; // Reached filesystem root
        currentDir = parentDir;
      }

      if (skillHeaders.length > 0) {
        // Combine all headers (most specific first)
        const combined = skillHeaders.join("\n\n---\n\n");
        const MAX = 2000; // increased limit for multiple skills
        const header = combined.length > MAX ? combined.slice(0, MAX) + "…" : combined;
        const prefix = `Use this repository skill as context:\n\n${header}`;
        prompt = prompt ? `${prefix}\n\n${prompt}` : prefix;
        if (verbose)
          logger.info(
            `[skills] Injected ${skillHeaders.length} SKILL.md header(s) (${header.length} chars total)`,
          );
      } else {
        if (verbose) logger.info("[skills] No SKILL.md found in directory hierarchy");
      }
    }
  } catch (error) {
    // Non-fatal; continue without skills
    if (verbose) logger.warn("[skills] Failed to inject SKILL.md header:", { error });
  }

  // Inject peer discovery hint when other agents are running
  if (swarmHint) {
    try {
      const peers = await readGlobalPids({ liveOnly: true });
      if (peers.length > 0) {
        const hint = `${peers.length} peer agent${peers.length > 1 ? "s are" : " is"} running. Before asking the user for input on any domain-specific topic (design, testing, architecture, etc.), check for relevant peers first: \`ay ls --json\` (see \`prompt\` field for their role). Ask one: \`ay send <pid> <question>\`. Read reply: \`ay tail <pid>\`. Do not use interactive forms or user prompts when a peer can answer.`;
        if (cli === "claude") {
          cliArgs = ["--append-system-prompt", hint, ...cliArgs];
        }
        // Prepend to prompt for all CLIs (including claude) so it's read before the task
        prompt = prompt ? `[${hint}]\n\n${prompt}` : hint;
      }
    } catch {
      // Non-fatal
    }
  }

  // Handle --continue flag for codex session restoration
  if (resume) {
    if (isCodexFamily(cli) && resume) {
      // Try to get stored session for this directory
      const storedSessionId = await getSessionForCwd(workingDir);
      if (storedSessionId) {
        // Replace or add resume args
        cliArgs = ["resume", storedSessionId, ...cliArgs];
        await logger.debug(`resume|using stored session ID: ${storedSessionId}`);
      } else {
        throw new Error(
          `No stored session found for codex in directory: ${workingDir}, please try without resume option.`,
        );
      }
    } else if (cli === "claude") {
      // just add --continue flag for claude
      cliArgs = ["--continue", ...cliArgs];
      await logger.debug(`resume|adding --continue flag for claude`);
    } else {
      throw new Error(
        `Resume option is not supported for cli: ${cli}, make a feature request if you want it. https://github.com/snomiao/agent-yes/issues`,
      );
    }
  }

  // Piped stdin: the first batch of whole lines joins the command-line prompt in
  // one first turn (`<prompt>\n\n<ay-msg-… remark='Source: stdin …'>…</ay-msg-…>`).
  // The registry keeps only `originalPrompt` and `registryCliArgs`, never the
  // piped data. Whatever was read beyond the batch is streamed after the agent
  // is ready.
  let pipeComposed = false;
  // Set while the pipe pump is inside its paste + settle + Enter transaction.
  let pipeTx: Promise<void> | undefined;
  let pipeCarry = "";
  if (firstBatch && pipeInput) {
    const done = await firstBatch;
    pipeCarry = done.carry;
    if (done.batch) {
      pipeComposed = true;
      prompt = composePrompt({
        prompt,
        batch: done.batch,
        complete: done.eof && !done.carry,
        render: await createEnvelopeRenderer(),
        capUnits: pipeInput.capUnits,
      });
    }
    if (verbose)
      logger.debug(
        `[stdin] first batch: ${done.reason}, ${done.batch.length} chars, carry ${done.carry.length}, eof ${done.eof}`,
      );
  }

  // Opportunistic sweep: reap any process group leaked by an agent whose wrapper
  // died without cleanup, before we start a new one. See ts/reaper.ts.
  reaper.sweep().catch(() => {});

  // Spawn the agent CLI process
  const ptyEnv = { ...(env ?? (process.env as Record<string, string>)) };
  // The AGENT_YES_PID we INHERITED (the wrapper of the parent agent that launched
  // this nested `ay`), read above from the same env before we overwrite it with
  // our own pid here. undefined when started from a human shell → tree root.
  const parentPid = inheritedParentPid;
  ptyEnv.AGENT_YES_PID = String(process.pid);
  // A caller-injected AGENT_YES_AGENT_ID (from `ay serve`'s /api/spawn) is meant
  // for THIS agent's record only — pidStore.registerProcess reads it from our own
  // env. Strip it from the wrapped CLI's env so the agent's subagents (a nested
  // `ay`) don't inherit it and register under the same id (which would make that
  // id ambiguous). The wrapper's own process.env still carries it for pidStore.
  delete ptyEnv.AGENT_YES_AGENT_ID;
  // Strip the parent Claude Code session markers so the wrapped CLI is a CLEAN
  // top-level session. Without this, an `ay claude` launched from inside another
  // Claude Code session (or this claude's Bash tool) inherits
  // CLAUDE_CODE_CHILD_SESSION — the child claude then disables transcript saving
  // ("⚠ Transcript saving is off …") — and CLAUDE_CODE_SSE_PORT/SESSION_ID make it
  // attach to the parent's stale session. The daemon /api/spawn path already drops
  // these via freshAgentEnv; this covers the direct-launch path. Idempotent, and
  // AGENT_YES_PID is handled above (read for parentPid, then re-stamped). See
  // ts/sessionEnv.ts (mirrored in rs/src/pty_spawner.rs for the Rust runtime).
  stripClaudeSessionPin(ptyEnv);
  // Inject per-CLI env (e.g. glm → Z.AI endpoint). Expand ${VAR} against the
  // launching env; skip entries whose vars are unset so we never blank out an
  // inherited value (e.g. ANTHROPIC_AUTH_TOKEN when ZAI_API_KEY isn't exported).
  // `${VAR:-default}` falls back to `default` when VAR is unset/empty — used for
  // overridable defaults like the model (glm → z-ai/glm-5.2).
  if (cliConf?.env) {
    for (const [key, raw] of Object.entries(cliConf.env)) {
      let unresolved = false;
      const value = raw.replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
        (_, name, fallback) => {
          const v = ptyEnv[name];
          if (v !== undefined && v !== "") return v;
          if (fallback !== undefined) return fallback;
          unresolved = true;
          return "";
        },
      );
      if (unresolved) continue;
      ptyEnv[key] = value;
    }
  }
  if (selected) ptyEnv.CODEX_HOME = selected.home;
  // A shared daemon breaks process ancestry for ay send. Keep restart
  // arguments in sync and use the final profile home, including overrides.
  if (checkCodexSocket && ptyEnv.AY_CODEX_SHARED_DAEMON !== "1" && process.platform !== "win32") {
    const socket = path.resolve(
      workingDir,
      ptyEnv.CODEX_HOME || path.join(ptyEnv.HOME || codexUserHome(), ".codex"),
      "app-server-control",
      "app-server-control.sock",
    );
    if (
      await stat(socket).then(
        (s) => s.isSocket(),
        () => false,
      )
    ) {
      cliArgs = ["--no-daemon", ...cliArgs];
      restartBase.unshift("--no-daemon");
    }
  }

  let registryCliArgs = [...cliArgs];
  // If possible pass prompt via cli args, its usually faster than stdin
  if (prompt && cliConf.promptArg) {
    const registryPrompt = pipeComposed ? originalPrompt : prompt;
    if (cliConf.promptArg === "first-arg") {
      // Codex subcommands (`exec`, `resume`) take the prompt AFTER them: `codex exec … <prompt>`,
      // never `codex <prompt> exec …`.
      cliArgs = withFirstArgPrompt(cli, cliArgs, prompt);
      if (registryPrompt)
        registryCliArgs = withFirstArgPrompt(cli, registryCliArgs, registryPrompt);
      prompt = undefined; // clear prompt to avoid sending later
    } else if (cliConf.promptArg === "last-arg") {
      cliArgs = [...cliArgs, prompt];
      if (registryPrompt) registryCliArgs = [...registryCliArgs, registryPrompt];
      prompt = undefined; // clear prompt to avoid sending later
    } else if (cliConf.promptArg.startsWith("--")) {
      cliArgs = [cliConf.promptArg, prompt, ...cliArgs];
      if (registryPrompt) registryCliArgs = [cliConf.promptArg, registryPrompt, ...registryCliArgs];
      prompt = undefined; // clear prompt to avoid sending later
    } else if (cliConf.promptArg === "typed") {
      // Shell mode (bash/cmd/powershell): don't pass an argv (that would
      // run-and-exit). Leave `prompt` set so it's typed into the interactive
      // session at onStart, keeping the shell alive afterwards.
    } else {
      logger.warn(`Unknown promptArg format: ${cliConf.promptArg}`);
    }
  }

  // The agent runs in a PTY (a real terminal), so advertise terminal
  // capabilities. A console/daemon-spawned agent inherits an env with no TERM/
  // COLORTERM: neither the daemon (no controlling terminal) nor the recovered
  // login-shell env (captured without a tty) carries them — those vars are set
  // by the terminal emulator, not by the shell. Without them the wrapped CLI
  // renders colorless in the web console. An agent's shell tool passes
  // TERM=dumb instead, and codex then stops at a "Continue anyway? [y/N]"
  // prompt. Replace only an unusable TERM so a terminal-launched agent keeps
  // its real values (e.g. xterm-256color, tmux).
  const ptyTerm = fillPtyTerminalEnv(ptyEnv).TERM;
  const ptyOptions = {
    name: ptyTerm,
    ...getTerminalDimensions(),
    cwd: cwd ?? process.cwd(),
    env: ptyEnv,
  };

  const restartKeys = new RestartKeys();
  const localRestart =
    !cloud && isCodexFamily(cli) && process.stdin.isTTY
      ? new CodexRestart(
          path.resolve(
            workingDir,
            ptyEnv.CODEX_HOME || path.join(ptyEnv.HOME || codexUserHome(), ".codex"),
          ),
          agentYesHome(),
        )
      : undefined;
  let shell = spawnAgent({
    cli,
    cliConf,
    cliArgs,
    verbose,
    install,
    ptyOptions,
  });

  // Wire up the xterm proxy to write back to the PTY
  shellWrite = (data: string) => shell.write(data);

  // Capture the child CLI's terminal title (OSC 0/2) into the registry so
  // `ay whoami` / `ay ls --json` can answer "what is this agent doing".
  // TitlePublisher change-gates + rate-limits the registry writes.
  const titleScanner = new TitleScanner();
  const titlePublisher = new TitlePublisher((title) => {
    pidStore.updateTitle(shell.pid, title).catch(() => null);
  });

  // Attach data handler IMMEDIATELY after spawn to avoid losing early PTY output.
  // node-pty emits 'data' events eagerly — if no listener is attached, events are lost.
  let modeFilter = new ConptyModeFilter();
  let modeFilterPid = shell.pid;
  function onData(data: string, final = false) {
    if (modeFilterPid !== shell.pid) {
      modeFilter = new ConptyModeFilter();
      modeFilterPid = shell.pid;
    }
    if (process.platform === "win32")
      data = modeFilter.feed(data) + (final ? modeFilter.finish() : "");
    if (!data) return;
    const currentPid = shell.pid;
    localRestart?.observe(data, cliConf.ready);
    xtermProxy.write(data);
    globalAgentRegistry.appendStdout(currentPid, data);
    const title = titleScanner.feed(data);
    if (title) titlePublisher.observe(title);
    else titlePublisher.poll();
  }
  shell.onData(onData);

  let hooks: IdleHooks | undefined;
  let maintaining = false;
  const register = async (options: Parameters<typeof pidStore.registerProcess>[0]) => {
    const registration = await pidStore.registerProcess({
      ...options,
      codexProfile: selected?.alias,
    });
    if (registration.agentId && idleClients.has(cli) && process.platform !== "win32")
      hooks = new IdleHooks(registration.agentId, cli);
  };

  // Register process in pidStore (non-blocking - failures should not prevent agent from running)
  try {
    await register({
      pid: shell.pid,
      cli,
      args: registryCliArgs,
      // The task as the user/parent wrote it — NOT the delivered `prompt`, which
      // by now carries the `<ay-init-msg>` wrapper (and any SKILL.md header /
      // peer hint). `ay ls` shows this field as the agent's role; a wall of
      // wrapper boilerplate there would bury the one line that identifies it.
      prompt: originalPrompt,
      cwd: workingDir,
      // We inject our own pid as AGENT_YES_PID into the agent's env above; record
      // it so a child `ay send` can map that env value back to this agent.
      wrapperPid: process.pid,
      // The parent agent's wrapper pid (inherited AGENT_YES_PID), for the tree.
      parentPid,
      // Audit trail: what this agent is actually allowed to do. `auto_continue`
      // is robust AND a CLI that declares restoreArgs — robust alone only
      // restarts, it resumes nothing.
      permissions: derivePermissions({
        cliArgs,
        yesArgs: cliConf.yesArgs,
        robust,
        autoContinue: Boolean(robust && cliConf.restoreArgs?.length),
      }),
    });
  } catch (error) {
    logger.warn(`[pidStore] Failed to register process ${shell.pid}:`, error);
  }
  // Defense-in-depth: record (this wrapper, the agent's process group) so a later
  // sweep reaps the group if we're killed without running onExit cleanup. The PTY
  // child is a session leader, so its pgid == shell.pid. See ts/reaper.ts.
  reaper.register(process.pid, shell.pid).catch(() => {});
  notifyWebhook("RUNNING", prompt ?? "", workingDir).catch(() => null);

  // Initialize log paths (independent of registration)
  const logPaths = await initializeLogPaths(pidStore, shell.pid);
  await setupDebugLogging(logPaths.debuggingLogsPath);

  // Track whether the session ever switched to the alternate screen buffer.
  // render() reconstructs scrollback of the normal buffer only; the alt buffer
  // keeps no scrollback, so for alt-screen apps the rendered log would be just
  // the final frame and must NOT replace the raw byte log. Current CLIs (ink-
  // based claude/codex) stay on the normal buffer, but guard for the future.
  let usedAltScreen = false;

  // Create agent context
  const ctx = new AgentContext({
    shell,
    pidStore,
    logPaths,
    cli,
    cliConf,
    verbose,
    robust,
    autoYes,
  });
  ctx.screen = () => xtermProxy.tail(24);

  // Register agent in global registry (non-blocking)
  try {
    globalAgentRegistry.register(shell.pid, {
      pid: shell.pid,
      context: ctx,
      cwd: workingDir,
      cli,
      prompt: originalPrompt,
      startTime: Date.now(),
      stdoutBuffer: [],
    });
  } catch (error) {
    logger.warn(`[agentRegistry] Failed to register agent ${shell.pid}:`, error);
  }

  // Show startup mode if not default (i.e., when starting in manual mode)
  if (!ctx.autoYesEnabled) {
    process.stderr.write("\x1b[33m[auto-yes: OFF]\x1b[0m Press Ctrl+Y to toggle\n");
  }

  // If ready check is disabled (empty array) or manual mode, mark stdin ready immediately
  // Manual mode needs immediate stdin so user can respond to trust prompts
  if ((cliConf.ready && cliConf.ready.length === 0) || !ctx.autoYesEnabled) {
    ctx.stdinReady.ready();
    ctx.stdinFirstReady.ready();
  }

  // force ready after 10s to avoid stuck forever if the ready-word mismatched
  sleep(10e3).then(() => {
    if (!ctx.stdinReady.isReady) ctx.stdinReady.ready();
    if (!ctx.stdinFirstReady.isReady) ctx.stdinFirstReady.ready();
  });

  let exiting: { shell: typeof shell; done: Promise<void> } | undefined;
  const pendingExitCode = Promise.withResolvers<number | null>();

  if (hooks) {
    void listenIdle(() => hooks)
      .then((close) => pendingExitCode.promise.then(close))
      .catch((error) => logger.warn(`[on-idle] listener unavailable: ${error}`));
  }
  shell.onExit(async function onExit({ exitCode }) {
    hooks = undefined;
    maintaining = false;
    onData("", true); // Flush an incomplete final control sequence before a restart.
    const exitedPid = shell.pid; // Capture PID immediately before any shell reassignment
    // Reap the exited agent's process group. The PTY child is a session/group
    // leader, so a `yes | cmd` (or any descendant) it leaked shares its pgid even
    // after it reparents to PID 1 — kill the group so orphans don't spin at ~100%
    // CPU forever. Targeting the pgid (not ppid==1) is container-safe and never
    // touches processes outside this agent's session. Runs on the final exit AND
    // before each robust restart below.
    if (process.platform !== "win32") {
      try {
        process.kill(-exitedPid, "SIGKILL");
      } catch {
        // ESRCH = no surviving group members left to reap; nothing to do.
      }
    }
    // Unregister from agent registry
    globalAgentRegistry.unregister(exitedPid);
    ctx.stdinReady.unready(); // start buffer stdin
    // Exit codes 130 (SIGINT/Ctrl+C) and 143 (SIGTERM) are intentional exits, not crashes
    // Also check if user sent Ctrl+C recently (within last 2 seconds)
    const intentionalExit = exitCode === 130 || exitCode === 143 || userSentCtrlC;
    const agentCrashed = exitCode !== 0 && !intentionalExit;

    // Handle restart without continue args (e.g., "No conversation found to continue")
    // logger.debug(``, { shouldRestartWithoutContinue, robust })
    let exactResume: string[] | undefined;
    if (localRestart?.pending) {
      try {
        if (exitCode === 0) exactResume = localRestart.prepare(restartBase);
      } catch {
        /* handled below */
      }
      if (!exactResume) {
        localRestart.failed();
        await pidStore
          .updateStatus(exitedPid, "exited", { exitReason: "normal", exitCode: 1 })
          .catch(() => {});
        return pendingExitCode.resolve(1);
      }
    } else if (
      localRestart?.resuming &&
      !intentionalExit &&
      (!localRestart.ready || exitCode !== 0 || ctx.shouldRestartWithoutContinue)
    ) {
      localRestart.failed();
      await pidStore
        .updateStatus(exitedPid, "exited", { exitReason: "crash", exitCode: exitCode || 1 })
        .catch(() => {});
      return pendingExitCode.resolve(exitCode || 1);
    }
    if (exactResume || ctx.shouldRestartWithoutContinue) {
      // Update status (non-blocking)
      try {
        await pidStore.updateStatus(exitedPid, "exited", {
          exitReason: "restarted",
          exitCode: exitCode ?? undefined,
        });
      } catch (error) {
        logger.warn(`[pidStore] Failed to update status for PID ${exitedPid}:`, error);
      }
      ctx.shouldRestartWithoutContinue = false; // reset flag
      ctx.isFatal = false; // reset fatal flag to allow restart

      // Only automatic recovery attempts need crash-loop backoff.
      if (!exactResume) {
        if (ctx.restartCount >= 10) {
          logger.error(`${cli} reached max restarts (10), giving up.`);
          return pendingExitCode.resolve(exitCode);
        }
        const backoffMs = 1000 * Math.pow(2, ctx.restartCount);
        logger.info(`Restart ${ctx.restartCount + 1}/10, waiting ${backoffMs}ms before restart...`);
        await sleep(backoffMs);
        ctx.restartCount++;
      }

      // Restart without continue args - use original cliArgs without restoreArgs
      const cliCommand = cliConf?.binary || cli;
      let [bin, ...args] = [
        ...parseCommandString(cliCommand),
        ...(exactResume ?? cliArgs.filter((arg) => !["--continue", "--resume"].includes(arg))),
      ];
      logger.info(`Restarting ${cli}`);

      const restartPtyOptions = {
        name: ptyOptions.name,
        ...getTerminalDimensions(),
        cwd: cwd ?? process.cwd(),
        env: ptyEnv,
      };
      // Resolve via PATH so a cwd entry named like the CLI can't shadow it (#138).
      try {
        if (exactResume)
          restartPtyOptions.env = { ...ptyEnv, CODEX_HOME: localRestart!.checkScope() };
        shell = pty.spawn(resolveProgram(bin!, ptyEnv.PATH), args, restartPtyOptions);
      } catch (error) {
        if (!exactResume) throw error;
        localRestart!.failed();
        return pendingExitCode.resolve(1);
      }
      shellWrite = (data: string) => shell.write(data);
      ctx.shell = shell;
      shell.onData(onData);
      shell.onExit(onExit);
      // Register process in pidStore (non-blocking)
      try {
        await register({
          pid: shell.pid,
          cli,
          args: exactResume
            ? []
            : [
                ...parseCommandString(cliCommand).slice(1),
                ...registryCliArgs.filter((arg) => !["--continue", "--resume"].includes(arg)),
              ],
          wrapperPid: process.pid,
          parentPid,
          prompt: exactResume ? undefined : originalPrompt,
          cwd: workingDir,
        });
      } catch (error) {
        logger.warn(`[pidStore] Failed to register restarted process ${shell.pid}:`, error);
      }
      // Re-register the NEW process group with the reaper — the restart gave us a
      // fresh pgid; without this the reaper would track the old (now-dead) group
      // and the live one would leak if we're SIGKILLed. Mirrors the Rust loop.
      reaper.register(process.pid, shell.pid).catch(() => {});
      // Register new agent in registry (non-blocking)
      try {
        globalAgentRegistry.register(shell.pid, {
          pid: shell.pid,
          context: ctx,
          cwd: workingDir,
          cli,
          prompt: exactResume ? undefined : originalPrompt,
          startTime: Date.now(),
          stdoutBuffer: [],
        });
      } catch (error) {
        logger.warn(`[agentRegistry] Failed to register restarted agent ${shell.pid}:`, error);
      }
      // Re-mark stdin ready for manual mode after restart
      if ((cliConf.ready && cliConf.ready.length === 0) || !ctx.autoYesEnabled) {
        ctx.stdinReady.ready();
        ctx.stdinFirstReady.ready();
      }
      return;
    }

    if (
      agentCrashed &&
      conf?.restoreArgs &&
      shouldHandleRobustExit(robust, ctx.isFatal, exitedPid, exiting?.shell.pid)
    ) {
      if (!conf.restoreArgs) {
        logger.warn(
          `robust is only supported for ${Object.entries(CLIS_CONFIG)
            .filter(([_, v]) => v.restoreArgs)
            .map(([k]) => k)
            .join(", ")} currently, not ${cli}`,
        );
        return;
      }
      if (ctx.isFatal) {
        // Update status (non-blocking)
        try {
          await pidStore.updateStatus(exitedPid, "exited", {
            exitReason: "fatal",
            exitCode: exitCode ?? undefined,
          });
        } catch (error) {
          logger.warn(`[pidStore] Failed to update status for PID ${exitedPid}:`, error);
        }
        await notifyWebhook("EXIT", `fatal exitCode=${exitCode ?? "?"}`, workingDir).catch(
          () => null,
        );
        return pendingExitCode.resolve(exitCode);
      }

      // Enforce restart limit with exponential backoff
      if (ctx.restartCount >= 10) {
        logger.error(`${cli} reached max restarts (10), giving up.`);
        await notifyWebhook("EXIT", `max-restarts exitCode=${exitCode ?? "?"}`, workingDir).catch(
          () => null,
        );
        return pendingExitCode.resolve(exitCode);
      }
      const backoffMs = 1000 * Math.pow(2, ctx.restartCount);
      logger.info(
        `${cli} crashed (exit code: ${exitCode}), restart ${ctx.restartCount + 1}/10 in ${backoffMs}ms...`,
      );
      await sleep(backoffMs);
      ctx.restartCount++;

      // Update status (non-blocking)
      try {
        await pidStore.updateStatus(exitedPid, "exited", {
          exitReason: "restarted",
          exitCode: exitCode ?? undefined,
        });
      } catch (error) {
        logger.warn(`[pidStore] Failed to update status for PID ${exitedPid}:`, error);
      }

      // For codex, try to use stored session ID for this directory
      let restoreArgs = conf.restoreArgs;
      if (isCodexFamily(cli)) {
        const storedSessionId = await getSessionForCwd(workingDir);
        if (storedSessionId) {
          // Use specific session ID instead of --last
          restoreArgs = ["resume", storedSessionId];
          logger.debug(`restore|using stored session ID: ${storedSessionId}`);
        } else {
          logger.debug(`restore|no stored session, using default restore args`);
        }
      }

      const restorePtyOptions = {
        name: ptyOptions.name,
        ...getTerminalDimensions(),
        cwd: cwd ?? process.cwd(),
        env: ptyEnv,
      };
      // Resolve via PATH so a cwd entry named like the CLI can't shadow it (#138).
      shell = pty.spawn(resolveProgram(cli, ptyEnv.PATH), restoreArgs, restorePtyOptions);
      shellWrite = (data: string) => shell.write(data);
      // Register process in pidStore (non-blocking)
      try {
        await register({
          pid: shell.pid,
          cli,
          args: restoreArgs,
          wrapperPid: process.pid,
          parentPid,
          prompt: originalPrompt,
          cwd: workingDir,
        });
      } catch (error) {
        logger.warn(`[pidStore] Failed to register restored process ${shell.pid}:`, error);
      }
      // Re-register the NEW process group with the reaper (fresh pgid after the
      // restore) so the reaper tracks the live group, not the dead one. See above.
      reaper.register(process.pid, shell.pid).catch(() => {});
      // Update context with new shell
      ctx.shell = shell;
      // Register new agent in registry (non-blocking)
      try {
        globalAgentRegistry.register(shell.pid, {
          pid: shell.pid,
          context: ctx,
          cwd: workingDir,
          cli,
          prompt: originalPrompt,
          startTime: Date.now(),
          stdoutBuffer: [],
        });
      } catch (error) {
        logger.warn(`[agentRegistry] Failed to register restored agent ${shell.pid}:`, error);
      }
      shell.onData(onData);
      shell.onExit(onExit);
      // Re-mark stdin ready for manual mode after restart
      if ((cliConf.ready && cliConf.ready.length === 0) || !ctx.autoYesEnabled) {
        ctx.stdinReady.ready();
        ctx.stdinFirstReady.ready();
      }
      return;
    }
    const exitReason = agentCrashed ? "crash" : "normal";
    // Update status (non-blocking)
    try {
      await pidStore.updateStatus(exitedPid, "exited", {
        exitReason,
        exitCode: exitCode ?? undefined,
      });
    } catch (error) {
      logger.warn(`[pidStore] Failed to update status for PID ${exitedPid}:`, error);
    }
    await notifyWebhook("EXIT", `${exitReason} exitCode=${exitCode ?? "?"}`, workingDir).catch(
      () => null,
    );
    return pendingExitCode.resolve(exitCode);
  });

  // Record the agent's current PTY size to ~/.agent-yes/ptysize/<pid> so `ay serve`
  // / the web console can render the existing buffer at the agent's real width
  // before adapting. Mirrors the Rust runtime (rs/src/pty_spawner.rs).
  const writeCurrentPtysize = (cols: number, rows: number) => {
    const dir = path.join(agentYesHome(), "ptysize");
    void mkdir(dir, { recursive: true })
      .then(() => writeFile(path.join(dir, String(process.pid)), `${cols} ${rows}\n`))
      .catch(() => null);
  };
  {
    const { cols, rows } = getTerminalDimensions();
    writeCurrentPtysize(cols, rows);
  }

  // when current tty resized, resize both pty and xterm proxy
  process.stdout.on("resize", () => {
    const { cols, rows } = getTerminalDimensions();
    shell.resize(cols, rows);
    xtermProxy.resize(cols, rows);
    writeCurrentPtysize(cols, rows);
  });

  const isStillWorkingQ = () => matchesWorkingScreen(conf.working, xtermProxy.tail(24));

  const autoResponseAllowed = () =>
    ctx.autoYesEnabled &&
    (!conf.enterExclude?.length || !anyMatchFresh(conf.enterExclude, xtermProxy.visibleScreen()));

  // Heartbeat for auto-response on rendered terminal output
  // This catches patterns that appear via CSI positioning instead of newlines
  const queuedImmediate = new QueuedImmediate();
  const subagentApproval = new SubagentApproval();
  const sendQueuedImmediately = (screen: string) => {
    const blocked =
      (conf.needsInput?.some((rx: RegExp) => rx.test(screen)) ?? false) ||
      (conf.enterExclude?.some((rx: RegExp) => rx.test(screen)) ?? false);
    const approval =
      cli === "agy" ? subagentApproval.next(screen, ctx.autoYesEnabled, blocked) : null;
    const queued = queuedImmediate.next(
      cli,
      screen,
      ctx.autoYesEnabled,
      blocked || (cli === "agy" && subagentApproval.visible),
    );
    const shortcut = approval ?? queued;
    if (!shortcut) return;
    // Raw shortcut only: sendMessage would append an unrelated Enter.
    ctx.nextStdout.unready();
    shell.write(shortcut);
    ctx.idleWaiter.ping();
  };
  let lastHeartbeatRendered = "";
  let lastHeartbeatAutoAllowed = false;
  // Shared by the stream responder and the heartbeat so a raw typing response for one
  // prompt line is written once, not once per path.
  const rawTypingGuard = new RawTypingGuard();
  const fullScreenRawGuard = new RawTypingGuard();
  let lastHeartbeatVisible = "";
  // A raw match was skipped as stale: re-check raw rules alone on the next tick, leaving
  // the snapshots (and so the already-fired line actions) untouched.
  let pendingRawRecheck = false;
  let lastLineAutoActed = false;
  // sendStrings of raw per-line rules active on the latest bottom rows (see heartbeatPrecedence).
  let lastLineRawSends: ReadonlySet<string> = new Set();
  // sendStrings of raw full-screen rules already sent while their dialog stays visible: the
  // per-line path must not answer the same prompt again once a repaint moves it down.
  let fullScreenOwnedRaw: ReadonlySet<string> = new Set();
  // Auto-retry backoff state (mirrors rs/src/context.rs). `streak` doubles the
  // backoff each consecutive failed retry; `startedAt` anchors the 8h give-up
  // window; `nextAt` is non-null while a retry is scheduled. `autoRetryScreen`
  // is the latest rendered screen captured by the stdout pipeline below — the
  // heartbeat timer reads it (its own xtermProxy.tail() is empty for EOL CLIs).
  let retryStreak = 0;
  let retryStartedAt: number | null = null;
  let retryNextAt: number | null = null;
  let autoRetryScreen = "";
  // Paraphrased reason captured when the error banner was matched — folded
  // into the typed retry message so the agent knows why it is being nudged.
  let retryReason: string | null = null;
  // Scroll-to-bottom nudge (see ts/scrollBottom.ts): the screen we last sent
  // Ctrl+End to, so a key that didn't help isn't repeated on the same screen.
  const scrollBottomLimitMs = scrollBottomIdleMs();
  let scrollBottomSentScreen: string | null = null;
  // Screen-change handling and auto-response dispatch. Single-flight: a dispatch awaiting
  // `sendEnter` (~400 ms) must not be overtaken by a newer one, or the stale one resumes and
  // resets guards / verdicts the newer one already advanced. A skipped call loses nothing
  // (the change caches only advance inside it). Everything else the heartbeat does (menu,
  // queued-message and auto-retry monitoring) is NOT serialized and runs on every tick.
  const dispatchResponses = serializeTicks(async () => {
    const rendered = removeControlCharacters(xtermProxy.tail(12));
    // Skip if output hasn't changed since last heartbeat
    const checkFullScreen = hasFullScreenTypingRespond(conf.typingRespond);
    // Raw per-line rules are matched against every visible row, not just the bottom 12
    // (a short raw prompt near the top of a tall terminal must still be answered).
    const checkRawLine = hasRawLineTypingRespond(conf.typingRespond);
    const needsVisible = checkFullScreen || checkRawLine;
    const visible = needsVisible ? removeControlCharacters(xtermProxy.visibleScreen()) : "";
    // Auto-response turning ON (Ctrl+Y, or enterExclude no longer matching) rechecks
    // the current screen, so a prompt that appeared while it was off is answered.
    const autoAllowedNow = autoResponseAllowed();
    const autoTurnedOn = autoAllowedNow && !lastHeartbeatAutoAllowed;
    lastHeartbeatAutoAllowed = autoAllowedNow;
    const renderedChanged = autoTurnedOn || rendered !== lastHeartbeatRendered;
    const visibleAnyChanged = needsVisible && (autoTurnedOn || visible !== lastHeartbeatVisible);
    const visibleChanged = checkFullScreen && visibleAnyChanged;
    const plan = heartbeatPlan({ renderedChanged, visibleAnyChanged, pendingRawRecheck });
    if (!plan.run) return;
    pendingRawRecheck = false;
    const rawOnly = plan.rawOnly;
    lastHeartbeatRendered = rendered;
    lastHeartbeatVisible = visible;

    // Bottom-line matchers only run when the bottom lines changed, so an upper-screen
    // repaint never replays their responses.
    const lines = renderedChanged ? rendered.split("\n").filter((line) => line.trim()) : [];
    let autoActed = false;
    // Set once an awaited line action has run: later matches come from an older snapshot.
    let snapshotStale = false;
    const activeRawKeys = new Set<string>();
    const lineRawSends = new Set<string>();
    // Full-screen ownership that still holds on the CURRENT screen (a dialog that just
    // vanished must not suppress a new bottom-line prompt with the same response).
    const ownedNow = renderedChanged
      ? currentFullScreenOwned(
          fullScreenOwnedRaw,
          checkFullScreen ? matchFullScreenTypingRespond(conf.typingRespond, visible) : [],
        )
      : fullScreenOwnedRaw;

    for (const line of lines) {
      // ready matcher: if matched, mark stdin ready
      if (conf.ready?.some((rx: RegExp) => rx.test(line))) {
        logger.debug(`heartbeat|ready |${line}`);
        ctx.stdinReady.ready();
        ctx.stdinFirstReady.ready();
      }

      // enter matchers: send Enter when any enter regex matches (takes precedence
      // over typingRespond on the same line/frame so a prompt matching both never
      // emits two actions).
      if (autoResponseAllowed() && conf.enter?.some((rx: RegExp) => rx.test(line))) {
        logger.debug(`heartbeat|sendEnter matched|${line}`);
        autoActed = true;
        // Publish before awaiting: heartbeat ticks (100 ms) overlap this ~400 ms wait,
        // and an overlapping tick must already see the line action.
        lastLineAutoActed = true;
        await sendEnter(ctx.messageContext, 400, undefined, autoResponseAllowed);
        snapshotStale = true; // the screen may have changed while Enter waited
        continue;
      }

      // Per-line typingRespond matchers (not `fullScreen`): checked per bottom line
      // to preserve `^...$` anchoring and avoid replaying scrolled-up prompts.
      // With raw line rules present, `raw` matches are handled for all visible rows below.
      const lineTypingAll = matchLineTypingRespond(conf.typingRespond, line).filter(
        (m) => !(checkRawLine && m.raw),
      );
      for (const m of lineTypingAll)
        if (m.raw) activeRawKeys.add(RawTypingGuard.key(m.sendString, line));
      if (autoResponseAllowed() && lineTypingAll.length) {
        for (const k of answeredLineRawSends(lineTypingAll, true, ownedNow)) lineRawSends.add(k);
        const lineTypingMatched = claimLineTypingMatches(
          rawTypingGuard,
          lineTypingAll,
          line,
          ownedNow,
        );
        if (lineTypingMatched.length) {
          autoActed = true;
          lastLineAutoActed = true; // before any await, see sendEnter above
        }
        await sflow(lineTypingMatched)
          .map(
            async (match) =>
              await sendTypingMatch(ctx.messageContext, match, {
                canSend: autoResponseAllowed,
              }),
          )
          .toCount();
        if (lineTypingMatched.some((m) => !m.raw)) snapshotStale = true;
        continue;
      }

      // fatal matchers: set isFatal flag when matched
      if (conf.fatal?.some((rx: RegExp) => rx.test(line))) {
        logger.debug(`heartbeat|fatal |${line}`);
        ctx.isFatal = true;
        await exitAgent();
        break;
      }

      // restartWithoutContinueArg matchers: set flag to restart without continue args
      if (conf.restartWithoutContinueArg?.some((rx: RegExp) => rx.test(line))) {
        logger.debug(`heartbeat|restart-without-continue|${line}`);
        ctx.shouldRestartWithoutContinue = true;
        ctx.isFatal = true;
        await exitAgent();
        break;
      }

      // session ID capture for codex
      if (
        !cloud &&
        !selected &&
        isCodexFamily(cli) &&
        !localRestart?.pending &&
        !localRestart?.resuming
      ) {
        const sessionId = extractSessionId(line);
        if (sessionId) {
          logger.debug(`heartbeat|session|captured session ID: ${sessionId}`);
          await storeSessionForCwd(workingDir, sessionId);
        }
      }
    }

    if (checkRawLine && (renderedChanged || visibleAnyChanged || rawOnly)) {
      for (const row of visible.split("\n").filter((r) => r.trim())) {
        if (conf.enter?.some((rx: RegExp) => rx.test(row))) continue; // enter wins on its row
        const rawAll = matchLineTypingRespond(conf.typingRespond, row).filter((m) => m.raw);
        for (const m of rawAll) activeRawKeys.add(RawTypingGuard.key(m.sendString, row));
        if (!rawAll.length || !autoResponseAllowed()) continue;
        const { send, skippedRaw } = dropStaleRaw(rawAll, snapshotStale);
        if (skippedRaw) {
          // Re-check raw rules next tick on the real screen; the snapshots stay, so the
          // line actions that already fired for them are not replayed.
          pendingRawRecheck = true;
          continue;
        }
        for (const k of answeredLineRawSends(send, true, ownedNow)) lineRawSends.add(k);
        const toSend = claimLineTypingMatches(rawTypingGuard, send, row, ownedNow);
        if (toSend.length) {
          autoActed = true;
          lastLineAutoActed = true; // before any await
          for (const match of toSend)
            await sendTypingMatch(ctx.messageContext, match, { canSend: autoResponseAllowed });
        }
      }
    }
    if (renderedChanged || (checkRawLine && (visibleAnyChanged || rawOnly))) {
      rawTypingGuard.retain(activeRawKeys);
      lastLineRawSends = lineRawSends;
    }
    // An upper-screen repaint skips the line loop; keep the previous verdict so a
    // full-screen rule does not also fire on a prompt a line action already answered.
    autoActed = carryLineActed(renderedChanged, autoActed, lastLineAutoActed);
    lastLineAutoActed = autoActed;

    // Full-screen (`fullScreen: true`) typingRespond matchers (such as Grok's folder-trust
    // dialog) run against the full visible screen only if no per-line action fired.
    // Rules marked `raw: true` write raw keys without sendMessage's automatic Enter
    // (matching Rust's send_text); other `s`-flag rules keep sendMessage semantics.
    if (visibleChanged) {
      const fullScreenMatched = matchFullScreenTypingRespond(conf.typingRespond, visible);
      // Always evaluated (re-arms raw rules whose dialog disappeared), but only
      // claimed/sent while auto-response is allowed and no per-line action fired.
      const sentNow: typeof fullScreenMatched = [];
      if (!autoActed && autoResponseAllowed()) {
        for (const match of selectFullScreenSendsOwned(
          fullScreenRawGuard,
          fullScreenMatched,
          lastLineRawSends,
        )) {
          if (!autoResponseAllowed()) break;
          await sendTypingMatch(ctx.messageContext, match, { canSend: autoResponseAllowed });
          sentNow.push(match);
        }
      } else {
        retainFullScreenRaw(fullScreenRawGuard, fullScreenMatched, lastLineRawSends);
      }
      // Hand ownership to the per-line path's filter: what was sent stays owned while visible.
      fullScreenOwnedRaw = updateFullScreenOwned(
        fullScreenOwnedRaw,
        sentNow,
        fullScreenMatched,
        lastLineRawSends,
      );
    }
  });
  // Use the same lock and keyboard/FIFO exclusion as piped messages. The
  // composer and the specific registration are rechecked *inside* the lock.
  let deliveringIdle = false;
  let idleGuardUntil = 0;
  let nextDeliveryCheck = 0;
  function hookBusy() {
    return (
      isStillWorkingQ() ||
      (cli === "opencode" &&
        /esc\s+(?:again\s+)?(?:to\s+)?(?:cancel|interrupt|stop)/i.test(xtermProxy.visibleScreen()))
    );
  }
  function canDeliverIdle() {
    if (
      exiting ||
      !ctx.stdinReady.isReady ||
      pipeTx ||
      retryNextAt !== null ||
      ctx.menuOnScreen.isReady ||
      !autoResponseAllowed() ||
      hookBusy() ||
      Date.now() - lastLocalKeystrokeAt < 1500 ||
      (exitOnIdle && ctx.idleWaiter.idleTimeMs() >= exitOnIdle)
    )
      return false;
    const screen = xtermProxy.visibleScreen();
    if (
      /permission required|esc to dismiss/i.test(screen) ||
      conf.scrolledUp?.some((rx) => rx.test(screen))
    )
      return false;
    return xtermProxy.emptyComposer(cli);
  }
  async function checkHooks(current: IdleHooks) {
    if (deliveringIdle) return;
    const active = hookBusy() || performance.now() < idleGuardUntil;
    if (!active) maintaining = false;
    current.observe(active);
    if (performance.now() < nextDeliveryCheck) return;
    const hook = current.due();
    if (!hook) return;
    // Let an imminent exit win over maintenance.
    if (
      hook.name === "compact" &&
      exitOnIdle &&
      !idleAction &&
      ctx.idleWaiter.idleTimeMs() + 60_000 >= exitOnIdle
    )
      return;
    nextDeliveryCheck = performance.now() + 500;
    if (!canDeliverIdle()) return;
    const child = shell;
    deliveringIdle = true;
    let endTx = () => {};
    try {
      const maintenance = hook.name === "compact";
      await pasteAndSubmit({
        payload: !maintenance && cliConf.bracketedPaste ? frameAsPaste(hook.message) : hook.message,
        signal: pumpStop.signal,
        settleMs: maintenance ? 500 : 250,
        lock: (fn) =>
          withIpcLock(child.pid, fn, () => {
            // A delayed action can wait for another heartbeat. Never write it
            // unlocked between another sender's text and Enter.
            throw new Error("Idle delivery needs an exclusive send lock");
          }),
        ready: async () =>
          !(await listPending(child.pid)).length &&
          hooks === current &&
          child === shell &&
          canDeliverIdle() &&
          current.consume(hook),
        begin: () => {
          pipeTx = new Promise<void>((resolve) => {
            endTx = resolve;
          });
        },
        end: () => {
          pipeTx = undefined;
          endTx();
        },
        write: (data) => {
          if (hooks !== current || child !== shell) return;
          if (
            data === "\r" &&
            (hookBusy() || !autoResponseAllowed() || (ctx.menuOnScreen.isReady && !maintenance))
          )
            return;
          maintaining = maintenance;
          child.write(data);
          if (!maintenance) ctx.idleWaiter.ping();
          idleGuardUntil = performance.now() + 1000;
        },
      });
    } finally {
      deliveringIdle = false;
    }
  }
  const heartbeatInterval = setInterval(async () => {
    try {
      const rendered = removeControlCharacters(xtermProxy.tail(12));
      // EOL CLIs can have an empty heartbeat render; only real screens can
      // clear the queued-hint suppression maintained by the stdout path.
      const queueScreen = removeControlCharacters(xtermProxy.tail(24));
      if (queueScreen.trim()) sendQueuedImmediately(queueScreen);
      if (conf.needsInput?.some((rx: RegExp) => rx.test(queueScreen))) ctx.menuOnScreen.ready();
      else ctx.menuOnScreen.unready();
      if (hooks) await checkHooks(hooks);

      if (conf.scrolledUp?.length && scrollBottomLimitMs > 0) {
        // The full visible screen (matches the Rust runtime), not the 24-line tail.
        const scrollScreen = removeControlCharacters(xtermProxy.visibleScreen());
        const scrolledUp = conf.scrolledUp.some((rx: RegExp) => rx.test(scrollScreen));
        // Dedupe only applies to one uninterrupted scrolled-up episode.
        scrollBottomSentScreen = retainScrollBottomSent(scrolledUp, scrollBottomSentScreen);
        if (
          shouldScrollBottom(
            scrolledUp,
            ctx.idleWaiter.idleTimeMs(),
            scrollBottomLimitMs,
            scrollScreen,
            scrollBottomSentScreen,
          )
        ) {
          logger.info(`[${cli}-yes] transcript scrolled up while idle; sending Ctrl+End`);
          // No idleWaiter.ping(): housekeeping, not activity.
          ctx.messageContext.shell.write(CTRL_END);
          scrollBottomSentScreen = scrollScreen;
        }
      }

      // Auto-retry backoff timer — fires the scheduled "retry" using the latest
      // rendered screen captured by the stdout pipeline (consoleResponder). Runs
      // every tick (independent of output) so it still fires while the agent sits
      // idle on an error. Arming/reset lives in the stdout pipeline because this
      // heartbeat's own xtermProxy.tail() is empty for newline (EOL) CLIs like
      // claude. Only types "retry" when idle at a prompt (never mid-work).
      if (retryNextAt !== null) {
        const now = Date.now();
        if (retryStartedAt !== null && now - retryStartedAt >= AUTO_RETRY_GIVE_UP_MS) {
          logger.warn(`[${cli}-yes] auto-retry: giving up after 8h with no recovery`);
          retryNextAt = null;
          retryStartedAt = null;
          retryStreak = 0;
        } else if (now >= retryNextAt) {
          const working = conf.working?.some((rx: RegExp) => rx.test(autoRetryScreen)) ?? false;
          const readyNow = conf.ready?.some((rx: RegExp) => rx.test(autoRetryScreen)) ?? false;
          // Also require a few quiet seconds on top of the backoff delay, so a
          // scheduled retry doesn't collide with a line the user is actively
          // typing into the prompt (see AUTO_RETRY_MIN_IDLE_MS).
          const idleMs = ctx.idleWaiter.idleTimeMs();
          if (
            !autoResponseAllowed() ||
            !shouldFireRetry(working, readyNow, idleMs, AUTO_RETRY_MIN_IDLE_MS) ||
            !usageRetryAllowed(workingDir, cli, idleMs)
          ) {
            retryNextAt = now + 500; // busy / not at prompt / still active — re-check shortly
          } else {
            retryStreak += 1;
            const nextBackoffMs = autoRetryBackoffMs(retryStreak);
            const reason = retryReason ?? AUTO_RETRY_REASON_FALLBACK;
            const sinceFirstSecs = retryStartedAt === null ? 0 : (now - retryStartedAt) / 1000;
            const line = buildAutoRetryMessage(
              retryStreak,
              reason,
              sinceFirstSecs,
              nextBackoffMs / 1000,
            );
            logger.warn(
              `[${cli}-yes] auto-retry: typing retry nudge (attempt ${retryStreak}, reason: ${reason})`,
            );
            // Write the nudge + Enter atomically (mirrors rs do_send_retry); using
            // sendMessage would split text/Enter across the fast heartbeat ticks.
            ctx.messageContext.shell.write(line + "\r");
            ctx.idleWaiter.ping();
            // Structured trace for `ay msgs` / the console (mirrors the Rust
            // runtime's record_auto_retry_inbox) — best-effort, never blocks.
            void recordInbox({
              at: now,
              origin: "wrapper",
              from: null,
              to: { pid: process.pid, cli, cwd: workingDir },
              kind: "auto-retry",
              body: `${reason} (attempt ${retryStreak}, next backoff ${formatDurationSecs(nextBackoffMs / 1000)})`,
              wrapped: false,
            });
            // Self-schedule the next retry with escalated backoff. (Leaving nextAt
            // null and re-arming from the stdout pipeline would tight-loop while the
            // error banner stays on screen.) Reset on recovery cancels this.
            retryNextAt = now + nextBackoffMs;
          }
        }
      }

      // Auto-response dispatch + guard updates: single-flight (see dispatchResponses).
      await dispatchResponses();
    } catch (error) {
      // Silently ignore heartbeat errors to avoid disrupting main flow
      logger.debug(`heartbeat|error: ${error}`);
    }
  }, 100); // Run every 100ms — cheap when unchanged (see the rendered === lastHeartbeatRendered
  // guard above): most ticks bail after one xtermProxy.tail(12) + string compare. A short
  // interval matters for two things this heartbeat drives: no-EOL ready/fatal detection
  // (CSI-redrawn output never fires the newline-driven consoleResponder path) and auto-retry
  // backoff timing precision (AUTO_RETRY_MIN_IDLE_MS gating). Previously 800ms; still coarser
  // than Rust's HEARTBEAT_INTERVAL_MS=50 (rs/src/context.rs) since Rust's per-tick cost is lower.

  // Clear heartbeat on exit
  const cleanupHeartbeat = () => clearInterval(heartbeatInterval);
  void pendingExitCode.promise.then(cleanupHeartbeat);

  // Report to whoever spawned us when this agent settles idle (done), parks on a
  // question (stuck), or exits. `<ay-init-msg>` asks the AGENT to do this; this
  // loop is the guarantee, because an agent that has run out of context, crashed,
  // or simply forgotten is exactly the case the parent is waiting on. No-ops
  // entirely for a top-level agent. See ts/parentPingLoop.ts.
  const { startParentPingLoop } = await import("./parentPingLoop.ts");
  const parentPingLoop = startParentPingLoop({
    parentPid,
    selfWrapperPid: process.pid,
    maintaining: () => maintaining,
    self: { cli, pid: shell.pid, cwd: workingDir, prompt: originalPrompt ?? null },
    patterns: { ready: conf.ready, working: conf.working, needsInput: conf.needsInput },
    // 48 lines: enough to carry a menu plus the question above it, matching what
    // `ay notifyd` sends as evidence.
    screen: () => removeControlCharacters(xtermProxy.tail(48)).split("\n"),
  });

  if (exitOnIdle)
    (async () => {
      while (true) {
        await ctx.idleWaiter.wait(exitOnIdle);
        // A running /compact cannot extend the exit deadline or be interrupted
        // by a timeout command in the middle of its own input.
        if (maintaining || deliveringIdle) {
          await sleep(100);
          continue;
        }
        await pidStore.updateStatus(shell.pid, "idle").catch(() => null);
        if (isStillWorkingQ()) {
          logger.warn(`[${cli}-yes] ${cli} is idle, but seems still working, not exiting yet`);
          continue;
        }
        if (idleAction) {
          logger.info(`[${cli}-yes] ${cli} is idle, performing idle action: ${idleAction}`);
          notifyWebhook("IDLE", `action=${idleAction}`, workingDir).catch(() => null);
          await sendMessage(ctx.messageContext, idleAction);
          continue;
        }
        logger.info(`[${cli}-yes] ${cli} is idle, exiting...`);
        notifyWebhook("IDLE", "", workingDir).catch(() => null);
        await exitAgent();
        break;
      }
    })();

  // Message streaming

  // Message streaming with stdin and optional FIFO (Linux only)

  // read stdin stream
  // CRITICAL FIX: fromReadable() from 'from-node-stream' doesn't work properly with stdin
  // because it doesn't handle Node.js stream modes correctly. We create a custom ReadableStream
  // that properly manages stdin's flowing mode and event listeners.
  // Keystrokes: ay's own stdin normally; the controlling terminal when stdin is
  // a pipe (the pipe itself is read by the pump above, never as keystrokes).
  const keyInput: NodeJS.ReadableStream | undefined =
    stdinPlan.mode === "legacy" ? process.stdin : controllingTty?.stream;
  // When the local keyboard last produced real input (see the data handler below).
  let lastLocalKeystrokeAt = 0;
  // Stamp activity/<pid>.stdin on real terminal keystrokes (throttled), so
  // `ay ls` IDLE / --idle-over see typing like they do for Rust-run agents.
  let lastStdinStampAt = 0;
  const replyTracker = new StdinReplyTracker();
  const stampStdinActivity = (chunk: Buffer) => {
    // A real keyboard: our own TTY stdin, or the controlling terminal when stdin is a pipe.
    if (!(stdinPlan.mode === "legacy" ? process.stdin.isTTY : controllingTty)) return;
    // Terminal auto-replies (cursor-position / attribute reports) are not typing.
    const text = chunk.toString("latin1");
    if (!replyTracker.isHuman(text)) return;
    const now = Date.now();
    if (now - lastStdinStampAt < 1000) return;
    lastStdinStampAt = now;
    void writeMarker(path.resolve(agentYesHome(), "activity", `${shell.pid}.stdin`), now);
  };
  const stdinStream = new ReadableStream<Buffer>(
    {
      start(controller) {
        // Piped session with no controlling terminal: nobody types; the stream
        // simply stays open until the agent exits.
        if (!keyInput) return;
        // Set up stdin in flowing mode so 'data' events fire
        keyInput.resume();

        let closed = false;

        // Handle data events
        const dataHandler = (chunk: Buffer) => {
          stampStdinActivity(chunk);
          // Real keystrokes (not a terminal answering a query) hold the pipe pump back.
          const raw = chunk.toString("latin1");
          if (!isTerminalReply(raw) && !isUnpromptedTerminalReply(raw))
            lastLocalKeystrokeAt = Date.now();
          try {
            if (localRestart) {
              const keys = restartKeys.feed(chunk.toString("latin1"));
              if (keys === null) {
                if (localRestart.start()) shell.write("/quit\r");
                return;
              }
              if (!keys) return;
              chunk = Buffer.from(keys, "latin1");
            }
            controller.enqueue(chunk);
          } catch {
            // Ignore enqueue errors (stream may be closed)
          }
        };

        // Handle end/close - both events can fire, so track state
        const endHandler = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Ignore close errors (already closed)
          }
        };

        const errorHandler = (err: Error) => {
          if (closed) return;
          closed = true;
          try {
            controller.error(err);
          } catch {
            // Ignore error after close
          }
        };

        keyInput.on("data", dataHandler);
        keyInput.on("end", endHandler);
        keyInput.on("close", endHandler);
        keyInput.on("error", errorHandler);
      },
      cancel(_reason) {
        keyInput?.pause();
      },
    },
    { highWaterMark: 16 },
  );

  // Piped stdin, after the first batch: stream the rest as messages once the
  // agent is ready and its prompt has been handled. A finite pipe ends at EOF
  // and the session stays interactive; a never-ending one runs until the agent
  // exits. See ts/pipeInput.ts.
  const pumpStop = new AbortController();
  let pumpResult: Promise<PumpResult> | undefined;
  if (pipeInput && pipeSource) {
    const render = await createEnvelopeRenderer();
    const fits = await createFits(STDIN_REMARK_PLAIN);
    pumpResult = runPipePump({
      source: pipeSource,
      carry: pipeCarry,
      gate: Promise.all([ctx.stdinFirstReady.wait(pumpStop.signal), promptHandled.promise]),
      fits,
      signal: pumpStop.signal,
      deliver: async (body) => {
        // Straight to the agent's input, downstream of the Ctrl+C/Ctrl+Y//auto
        // interpreter: piped text is never read as a control key.
        // A harness without bracketed paste types the text: every line break
        // would be an Enter and submit that line on its own, outside the envelope.
        const typed = !cliConf.bracketedPaste;
        const text = render({
          body: typed ? flattenForTyping(body) : body,
          remark: STDIN_REMARK_PLAIN,
        });
        const payload = shouldFramePaste({
          supported: Boolean(cliConf.bracketedPaste),
          body: text,
          isSlashCommand: false,
        })
          ? frameAsPaste(text)
          : text;
        const isBusy = () => Boolean(isStillWorkingQ());
        const composerHasDraft = async () => {
          // A menu on screen holds the pipe back even when the box cannot be read.
          if (composerBlocksPipe(ctx.menuOnScreen.isReady, "")) return true;
          try {
            const mine = (await readGlobalPids({ liveOnly: true })).find(
              (r) => r.pid === shell.pid,
            );
            if (!mine) return false;
            const { readComposerState } = await import("./subcommands.ts");
            // Like `ay send`: a draft, or a box that holds one out of sight, parks it.
            const { kind } = await readComposerState(mine);
            return composerBlocksPipe(ctx.menuOnScreen.isReady, kind);
          } catch {
            return false; // cannot see the box: deliver, as `ay send` does
          }
        };
        // Leave the box alone while the user has a draft or is typing, and while an
        // earlier parked `ay send` message is still waiting (keeps delivery order).
        const hasDraft = () =>
          pipeBoxOccupied({
            hasDraft: composerHasDraft,
            isTyping: async () => {
              const { isUserTyping, TYPING_WINDOW_MS } = await import("./subcommands.ts");
              // The activity file only records the Rust runtime's input; the TS
              // keyboard handler above tracks its own.
              return (
                localKeystrokeActive(lastLocalKeystrokeAt, Date.now(), TYPING_WINDOW_MS) ||
                (await isUserTyping(shell.pid))
              );
            },
            pendingCount: async () => (await listPending(shell.pid)).length,
          });
        // The paste, its settle wait and the Enter are one transaction, held
        // under the same per-agent lock `ay send` takes: neither a keyboard/FIFO
        // write (held by `pipeTx`) nor another `ay send` can land between them.
        let endTx: () => void = () => {};
        const focus =
          cli === "agy"
            ? async () => {
                const mine = (await readGlobalPids({ liveOnly: true })).find(
                  (r) => r.pid === shell.pid,
                );
                if (!mine) return;
                const { ensureAgyComposerFocus } = await import("./subcommands.ts");
                // Straight to the PTY: the FIFO path would wait behind `pipeTx`.
                await ensureAgyComposerFocus(mine, pidStore.getFifoPath(shell.pid), {
                  write: async (data) => {
                    shell.write(data);
                  },
                }).catch(() => false);
              }
            : undefined;
        // Wait until the agent is ready, idle (not mid-turn), and its input box
        // holds no draft, then paste. The box is checked again once the send lock
        // is held (another `ay send` may have held it while the user started
        // typing); if it was taken meanwhile we go back to waiting.
        // While we wait, later lines stay in the OS pipe and apply backpressure.
        let code = PASTE_DEFERRED;
        while (code === PASTE_DEFERRED) {
          if (pumpStop.signal.aborted) return 1;
          await ctx.stdinReady.wait(pumpStop.signal);
          if (pumpStop.signal.aborted) return 1;
          if (!(await waitWhileBusy({ isBusy, signal: pumpStop.signal }))) return 1;
          // Never type into the user's own half-written message (the check
          // `ay send` makes): wait for the box to be free, give up after a while.
          const clear = await waitWhileDraft({ hasDraft, signal: pumpStop.signal });
          if (pumpStop.signal.aborted) return 1;
          if (!clear) return PUMP_EXIT_QUEUED;
          // Re-check busy in case the agent started a turn while waiting on a draft.
          if (isBusy()) continue;
          code = await pasteAndSubmit({
            payload,
            signal: pumpStop.signal,
            lock: (fn) => withIpcLock(shell.pid, fn),
            ready: async () => !isBusy() && !(await hasDraft()),
            focus,
            begin: () => {
              pipeTx = new Promise<void>((resolve) => (endTx = resolve));
            },
            end: () => {
              pipeTx = undefined;
              endTx();
            },
            write: (data) => {
              ctx.nextStdout.unready();
              if (data === "\r") {
                maintaining = false;
                hooks?.submitted();
              }
              shell.write(data);
              ctx.idleWaiter.ping();
            },
          });
        }
        if (code) return code;
        // Give the agent a moment to start its turn and wait until it finishes
        // before accepting the next piped batch.
        if (!(await waitForTurnToSettle({ isBusy, signal: pumpStop.signal }))) return 1;
        return 0;
      },
    });
    void pumpResult.then((result) => {
      if (result.code) {
        pumpFailure = result;
        logger.warn(`[stdin] piped delivery stopped: ${result.reason}`);
      }
    });
  }

  let aborted = false;
  await sflow(stdinStream)
    .map((buffer) => {
      const str = buffer.toString();

      // CRITICAL FIX: Handle Ctrl+C directly in map instead of forkTo
      // The previous implementation used .forkTo() which created a separate stream branch
      // that wasn't being consumed properly, causing Ctrl+C to never be detected.
      const CTRL_Z = "\u001A";
      const CTRL_C = "\u0003";

      // handle CTRL+Z and filter it out (not supported yet)
      if (!aborted && str === CTRL_Z) {
        return "";
      }

      // handle CTRL+C when stdin is not ready (agent is loading)
      if (!aborted && !ctx.stdinReady.isReady && str === CTRL_C) {
        logger.error("User aborted: SIGINT");
        shell.kill("SIGINT");
        pendingExitCode.resolve(130); // SIGINT exit code
        aborted = true;
        return str; // still pass to agent, but they'll probably be killed
      }

      // Track Ctrl+C when stdin is ready (user is interrupting running CLI)
      if (str === CTRL_C) {
        userSentCtrlC = true;
        // Reset flag after 2 seconds in case CLI doesn't exit immediately
        setTimeout(() => {
          userSentCtrlC = false;
        }, 2000);
      }

      return str;
    })

    // Detect Ctrl+Y or /auto command to toggle auto-yes mode
    .map(
      (() => {
        let line = "";
        const toggleAutoYes = () => {
          ctx.autoYesEnabled = !ctx.autoYesEnabled;
          // When switching to manual mode, mark stdin ready so user keystrokes are not blocked
          if (!ctx.autoYesEnabled) {
            ctx.stdinReady.ready();
            ctx.stdinFirstReady.ready();
          }
          const status = ctx.autoYesEnabled
            ? "\x1b[32m[auto-yes: ON]\x1b[0m"
            : "\x1b[33m[auto-yes: OFF]\x1b[0m";
          process.stderr.write(`\r${status} (Ctrl+Y to toggle)\n`);
        };
        return (data: string) => {
          let out = "";
          for (const ch of data) {
            // Ctrl+Y (\x19) toggles auto-yes immediately
            if (ch === "\x19") {
              toggleAutoYes();
              // Do not forward Ctrl+Y to the PTY
              continue;
            }
            // Handle Enter
            if (ch === "\r" || ch === "\n") {
              // Only check for /auto if line is short enough
              if (line.length <= 20) {
                const cleanLine = line
                  // oxlint-disable-next-line no-control-regex -- intentional: strip ANSI/control chars
                  .replace(/[\x00-\x1f]|\x1b\[[0-9;]*[A-Za-z]|\[[A-Z]/g, "")
                  .trim();
                if (cleanLine === "/clear" || cleanLine === "/new") {
                  hooks?.request({ op: "cancel", name: "all" });
                }
                if (cleanLine === "/auto") {
                  out += "\x15"; // Ctrl+U to clear the /auto text from shell input
                  toggleAutoYes();
                  line = "";
                  continue;
                }
              }
              line = "";
              out += ch;
              continue;
            }
            // Handle backspace
            if (ch === "\x7f" || ch === "\b") {
              if (line.length > 0) line = line.slice(0, -1);
              out += ch;
              continue;
            }
            // Track only printable ASCII for line, with size limit
            if (ch >= " " && ch <= "~" && line.length < 50) line += ch;
            out += ch;
          }
          return out;
        };
      })(),
    )

    // Read from IPC stream if available (FIFO on Linux and macOS, Named Pipes on Windows)
    .by(async (s) => {
      if (!useStdinAppend) return s;
      const fifoPath = pidStore.getFifoPath(shell.pid);
      const ipcResult = await createFifoStream(cli, fifoPath);
      if (!ipcResult) return s;
      pendingExitCode.promise.finally(async () => await ipcResult[Symbol.asyncDispose]());
      process.stderr.write(`\n  Append prompts: ${cli}-yes --append-prompt '...'\n\n`);
      return s.merge(ipcResult.stream);
    })
    .confluenceByConcat() // necessary because .by() above is async

    // .map((e) => e.replaceAll('\x1a', '')) // remove ctrl+z from user's input, to prevent bug (but this seems bug)
    // .forEach(e => appendFile('.cache/io.log', "input |" + JSON.stringify(e) + '\n')) // for debugging

    .onStart(async function promptOnStart() {
      // send prompt when start
      if (prompt) logger.debug("Sending initial prompt");
      try {
        if (prompt) await sendMessage(ctx.messageContext, prompt);
      } finally {
        promptHandled.resolve(); // opens the pipe pump's gate
      }
    })

    // pipe content by shell
    .by({
      writable: new WritableStream<string>({
        write: async (data) => {
          // A needs-input menu shown before the first ready prompt (login
          // picker) must receive keys, not hold them until force-ready.
          if (!ctx.menuOnScreen.isReady)
            await Promise.race([ctx.stdinReady.wait(), ctx.menuOnScreen.wait()]);
          // Hold keyboard/FIFO bytes while a piped paste + Enter is in flight.
          while (pipeTx) await pipeTx;
          if (/[\r\n]$/.test(data)) {
            maintaining = false;
            hooks?.submitted();
          }
          shell.write(data);
          // Forwarded user input counts as activity too (mirrors the Rust
          // runtime's ping on stdin forward) — the auto-retry idle gate below
          // must not fire while the user is actively typing.
          ctx.idleWaiter.ping();
        },
      }),
      readable: xtermProxy.readable,
    })

    .forEach((chunk) => {
      // Only ping activity if there's visible content (not just ANSI/cursor
      // control sequences) — mirrors the Rust runtime's handle_output gate.
      // Without this, periodic control-only chatter (e.g. cursor position
      // queries) would keep resetting the auto-retry idle clock and the
      // scheduled retry could defer indefinitely without ever firing.
      if (!maintaining && removeControlCharacters(chunk).trim()) ctx.idleWaiter.ping();
      pidStore.updateStatus(shell.pid, "active").catch(() => null);
      ctx.nextStdout.ready();
    })
    .forkTo(async function rawLogger(f) {
      const rawLogPath = ctx.logPaths.rawLogPath;
      if (!rawLogPath) return f.run(); // no stream

      // try stream the raw log for realtime debugging, including control chars, note: it will be a huge file
      return await mkdir(path.dirname(rawLogPath), { recursive: true })
        .then(async () => {
          logger.debug(`[${cli}-yes] raw logs streaming to ${rawLogPath}`);
          // Track size (seeded from any pre-existing log) to cap disk growth
          // without a stat() per chunk. See compactRawLogTail.
          let rawWritten = await stat(rawLogPath)
            .then((s) => s.size)
            .catch(() => 0);
          return f
            .forEach(async (chars) => {
              // A chunk of pure terminal queries (an idle Claude polls ESC[?6n
              // ~5x/s) draws nothing, and the xterm proxy still answers it, but
              // appending it bumps the log mtime that serve and `ay ls` read as
              // "last active". See isTerminalQueryOnly.
              if (isTerminalQueryOnly(chars)) return;
              // Detect alt-screen enter (DECSET 1049/1047/47) so we know whether
              // the rendered log can safely stand in for this raw log on exit.
              if (!usedAltScreen && /\[\?(?:1049|1047|47)h/.test(chars)) {
                usedAltScreen = true;
              }
              await writeFile(rawLogPath, chars, { flag: "a" }).catch(() => null);
              rawWritten += Buffer.byteLength(chars);
              if (rawWritten > RAW_LOG_TRIGGER_BYTES) {
                rawWritten = await compactRawLogTail(rawLogPath).catch(() => rawWritten);
              }
            })
            .run();
        })
        .catch(() => f.run());
    })

    // handle cursor position requests and render terminal output
    .by(function consoleResponder(e) {
      // TODO: wait for cli ready and send prompt if provided
      // if (cli === "codex" && !process.stdin.isTTY) shell.write(`\u001b[1;1R`); // send cursor position response when stdin is not tty

      let lastRendered = "";
      return (
        e
          // Terminal query responses (DA, DSR, etc.) are handled automatically
          // by XtermProxy via @xterm/headless — no ad-hoc interception needed.
          .forEach(async (line, lineIndex) => {
            // ============ respond on rendered screen
            const rendered = xtermProxy.tail(24);
            sendQueuedImmediately(rendered);
            // Skip processing if output hasn't changed
            if (rendered === lastRendered) return;
            lastRendered = rendered;

            logger.debug(`stdout|${line}`);

            // Auto-retry on recoverable API errors (overload / rate-limit / usage-
            // limit): arm/reset the backoff on the whole rendered screen (the error
            // banner and the ready prompt are on different lines, so this can't be a
            // per-line check). The firing happens on the heartbeat timer, which
            // reads `autoRetryScreen`. Done here, before the `fatal` check below, so
            // these recoverable errors retry instead of exiting.
            // Latest whole screen for the heartbeat timer (auto-retry and the
            // scroll-to-bottom nudge both read it).
            autoRetryScreen = rendered;
            if (conf.autoRetry?.length) {
              const errVisible = conf.autoRetry.some((rx: RegExp) => rx.test(rendered));
              const readyVisible = conf.ready?.some((rx: RegExp) => rx.test(rendered)) ?? false;
              if (errVisible && readyVisible) {
                // Remember WHY (paraphrased — see classifyAutoRetryReason) so
                // the typed message can explain itself. Refresh on every match:
                // the banner may change across attempts (e.g. overload → 5xx).
                retryReason = classifyAutoRetryReason(rendered);
                if (retryNextAt === null) {
                  if (retryStartedAt === null) retryStartedAt = Date.now();
                  const delayMs = autoRetryBackoffMs(retryStreak);
                  retryNextAt = Date.now() + delayMs;
                  logger.warn(
                    `[${cli}-yes] auto-retry armed: recoverable error detected, retrying in ${
                      delayMs / 1000
                    }s (attempt ${retryStreak + 1})`,
                  );
                }
              } else if (readyVisible && !errVisible && retryStartedAt !== null) {
                logger.debug(`[${cli}-yes] auto-retry: recovered, resetting backoff`);
                retryStreak = 0;
                retryStartedAt = null;
                retryNextAt = null;
              }
            }

            // ready matcher: if matched, mark stdin ready
            if (conf.ready?.some((rx: RegExp) => line.match(rx))) {
              logger.debug(`ready |${line}`);
              ctx.stdinReady.ready();
              ctx.stdinFirstReady.ready();
            }

            // enter matchers: send Enter when any enter regex matches
            if (autoResponseAllowed() && conf.enter?.some((rx: RegExp) => line.match(rx))) {
              logger.debug(`sendEnter matched|${line}`);
              return await sendEnter(ctx.messageContext, 400, undefined, autoResponseAllowed); // wait for idle for a short while and then send Enter
            }

            // Per-line typingRespond matcher (excludes `fullScreen` rules, which are
            // handled once against the rendered screen).
            // `raw: true` per-line rules are handled only by the rendered heartbeat: PTY
            // chunks carry ANSI escapes and several rows, so matching them here would
            // double-send what the heartbeat sees on the next tick.
            const typeingRespondMatched = matchLineTypingRespond(conf.typingRespond, line).filter(
              (m) => !m.raw,
            );
            const typingResponded =
              autoResponseAllowed() &&
              typeingRespondMatched.length &&
              (await sflow(typeingRespondMatched)
                .map(
                  async (match) =>
                    await sendTypingMatch(ctx.messageContext, match, {
                      canSend: autoResponseAllowed,
                    }),
                )
                .toCount());
            if (typingResponded) return;

            // fatal matchers: set isFatal flag when matched
            if (conf.fatal?.some((rx: RegExp) => line.match(rx))) {
              logger.debug(`fatal |${line}`);
              ctx.isFatal = true;
              await exitAgent();
            }

            // restartWithoutContinueArg matchers: set flag to restart without continue args
            if (conf.restartWithoutContinueArg?.some((rx: RegExp) => line.match(rx))) {
              logger.debug(`restart-without-continue|${line}`);
              ctx.shouldRestartWithoutContinue = true;
              ctx.isFatal = true; // also set fatal to trigger exit
              await exitAgent();
            }

            // session ID capture for codex
            if (
              !cloud &&
              !selected &&
              isCodexFamily(cli) &&
              !localRestart?.pending &&
              !localRestart?.resuming
            ) {
              const sessionId = extractSessionId(line);
              if (sessionId) {
                logger.debug(`session|captured session ID: ${sessionId}`);
                await storeSessionForCwd(workingDir, sessionId);
              }
            }
          })
      );
    })

    // auto-response
    // .forkTo(function autoResponse(e) {
    //   return (
    //     e
    //       .map((e) => removeControlCharacters(e))
    //       // .map((e) => e.replaceAll("\r", "")) // remove carriage return
    //       .by((s) => {
    //         if (conf.noEOL) return s; // codex use cursor-move csi code insteadof \n to move lines, so the output have no \n at all, this hack prevents stuck on unended line
    //         return s.lines({ EOL: "NONE" }); // other clis use ink, which is rerendering the block based on \n lines
    //       })

    //       // Generic auto-response handler driven by CLI_CONFIGURES
    //       .forEach(async (line, lineIndex) =>
    //         createAutoResponseHandler(line, lineIndex, { ctx, conf, cli, workingDir, exitAgent }),
    //       )
    //       .run()
    //   );
    // })
    .by((s) => (removeControlCharactersFromStdout ? s.map((e) => removeControlCharacters(e)) : s))

    // terminate whole stream when shell did exited (already crash-handled)
    .by(createTerminatorStream(pendingExitCode.promise))
    .to(fromWritable(process.stdout));

  if (ctx.logPaths.rawLogPath) {
    try {
      const { archiveLog } = await import("./logArchive.ts");
      const rendered = await archiveLog(
        ctx.logPaths.rawLogPath,
        xtermProxy.render(),
        usedAltScreen || xtermProxy.hasUsedAltScreen,
      );
      await pidStore.markRendered(shell.pid, rendered);
    } catch (error) {
      logger.warn("Failed to archive session log; raw replay retained:", error);
    }
  }

  // and then get its exitcode
  const exitCode = await pendingExitCode.promise;
  // Stop streaming piped text (this closes fd 0, so the producer sees EPIPE) and
  // give the terminal back before anything else is printed.
  pumpStop.abort();
  controllingTty?.close();
  if (pumpFailure)
    process.stderr.write(
      `agent-yes: piped stdin delivery stopped (exit ${pumpFailure.code}): ${pumpFailure.reason}\n`,
    );
  logger.info(`[${cli}-yes] ${cli} exited with code ${exitCode}`);

  // Final report to the parent — awaited (not fire-and-forget) so the message is
  // actually handed to `ay send` before this process goes away. Bounded by
  // deliverPing's own timeout and never throws.
  await parentPingLoop.pingExit(exitCode ?? null);

  // Final pidStore cleanup
  await pidStore.close();

  // Capture final render before disposing xterm proxy
  const finalRender = xtermProxy.render();
  xtermProxy.dispose();

  // deprecated logFile option, we have logPath now, but keep for backward compatibility
  await saveDeprecatedLogFile(logFile, finalRender, verbose);

  return { exitCode, logs: finalRender };

  function exitAgent() {
    if (exiting?.shell === shell) return exiting.done;

    const child = shell;
    const done = requestExit(child);
    exiting = { shell: child, done };
    return done;
  }

  async function requestExit(child: typeof shell) {
    ctx.robust = false;
    const exited = Promise.withResolvers<void>();
    const subscription = child.onExit(() => exited.resolve());
    try {
      await shutdownAgent(
        { ...ctx.messageContext, shell: child },
        cliConf.exitCommands ?? ["/exit"],
        exited.promise,
        () => child.kill(),
      );
    } finally {
      subscription.dispose();
    }
  }

  function getTerminalDimensions() {
    if (!process.stdout.isTTY) return { cols: 80, rows: 24 }; // default size when not tty
    return {
      // Enforce minimum 20 columns to avoid layout issues
      cols: Math.max(20, process.stdout.columns),
      // Clamp rows too: a tty whose winsize was never set (e.g. a pty created by
      // `script`/a daemon) reports 0, and bun-pty rejects rows <= 0 outright —
      // the spawn then fails with a bare "PTY spawn failed" and no clue why.
      // Mirrors get_terminal_size() in rs/src/pty_spawner.rs.
      rows: Math.max(4, process.stdout.rows),
    };
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
