import { accessSync, constants as fsConstants, statSync } from "fs";
import path from "path";
import { isUsableTerm, PTY_TERM } from "./sessionEnv.ts";

/**
 * Should this launch detach (fork) instead of blocking the caller?
 *
 * Whenever stdout is not a TTY, nobody is watching a terminal: the caller is a
 * tool's Bash (a claude/codex agent running `ay <cli> -- <task>`), a script, a
 * pipe, or a non-interactive ssh channel. Blocking for the agent's whole
 * (possibly very long) session would time out the caller's tool call, so we spawn
 * the agent detached, print a tutorial, and return immediately. The agent keeps
 * running and stays reachable through `ay tail` / `ay send`.
 *
 * This deliberately does NOT depend on `AGENT_YES_PID`. A nested agent often
 * loses that env var (the harness scrubs it, or the session was resumed outside
 * the wrapper), and keying the fork on it left exactly those callers blocked.
 * `attach` (the `--attach` flag or `AGENT_YES_ATTACH=1`) forces foreground —
 * use it to stream plain rendered text through a pipe; `detach` (the `--detach`
 * flag) forces the fork even on a TTY, e.g. `ssh host ay --detach claude -- …`.
 *
 * Never forked, whatever else holds: a help or version request to the CLI
 * (`ay claude -h | less` must show the help, with the CLI's exit code), and a
 * CLI whose binary is not on PATH (the runner's pre-flight prints the install
 * hint and exits 127; detached, that would be lost and read as "exited
 * immediately").
 */
export function shouldForkNested(opts: {
  isTTY: boolean;
  /** Retained for callers; no longer part of the decision. */
  ayPid?: string | undefined;
  attach: boolean;
  detach?: boolean;
  /** The arguments written between the CLI name and `--`, which go to the CLI. */
  cliArgs?: readonly string[];
  /** Is the CLI's binary on PATH? Unknown counts as found. */
  cliFound?: boolean;
}): boolean {
  if (opts.cliFound === false) return false;
  if (opts.cliArgs?.some((a) => CLI_INFO_FLAGS.has(a))) return false;
  if (opts.detach) return true;
  if (opts.attach) return false;
  return !opts.isTTY;
}

/**
 * Flags that ask a CLI for its help or version and exit: the answer is the
 * output, so such a launch always runs in the foreground. Mirrored by
 * CLI_INFO_FLAGS in rs/src/front_door.rs.
 */
export const CLI_INFO_FLAGS: ReadonlySet<string> = new Set([
  "-h",
  "--help",
  "-v",
  "-V",
  "--version",
]);

/**
 * Is `binary` (a bare name or a path) an executable on `pathEnv`? On Windows a
 * bare name also matches with each PATHEXT extension, as the runner's
 * pre-flight does (rs/src/installer.rs binary_exists).
 */
export function binaryOnPath(
  binary: string,
  pathEnv: string | undefined,
  opts: {
    platform?: NodeJS.Platform;
    pathExt?: string;
    isFile?: (candidate: string) => boolean;
  } = {},
): boolean {
  const platform = opts.platform ?? process.platform;
  const isFile = opts.isFile ?? isExecutableFile;
  const exts =
    platform === "win32"
      ? ["", ...(opts.pathExt ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];
  const p = platform === "win32" ? path.win32 : path.posix;
  if (binary.includes("/") || binary.includes("\\")) return exts.some((e) => isFile(binary + e));
  for (const dir of (pathEnv ?? "").split(platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    if (exts.some((e) => isFile(p.join(dir, binary + e)))) return true;
  }
  return false;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate where `--detach` was written and return the args with it removed.
 *
 * Accepted in exactly one spelling and place: the bare token `--detach` as the
 * FIRST argument (`ay --detach <cli> …`), once. That keeps the strip
 * parse-free — the Rust runner would otherwise forward the unknown flag to the
 * target CLI. Any OTHER detach-like token before `--` (`--detach=…`,
 * `--detach true`, `--no-detach`, a repeat, or `--detach` after other flags —
 * even after the CLI name) is refused with the one form that works, rather
 * than half-working. After `--` the words are prompt text and are untouched.
 *
 * `rawArgs` is argv without the runtime + script; `parsedDetach` is what yargs
 * concluded.
 */
export function stripDetachFlag(
  rawArgs: string[],
  parsedDetach: boolean,
): { ok: true; args: string[] } | { ok: false; error: string } {
  const form = "use exactly: ay --detach <cli> [options] -- <prompt>";
  const dash = rawArgs.indexOf("--");
  const end = dash === -1 ? rawArgs.length : dash;
  const hits: number[] = [];
  for (let i = 0; i < end; i++) if (/^--(no-)?detach(=|$)/.test(rawArgs[i]!)) hits.push(i);
  if (hits.length === 0) {
    return parsedDetach
      ? { ok: false, error: `unsupported --detach form — ${form}` }
      : { ok: true, args: rawArgs };
  }
  const leadingBare =
    hits.length === 1 &&
    hits[0] === 0 &&
    rawArgs[0] === "--detach" &&
    !/^(true|false)$/.test(rawArgs[1] ?? "");
  if (!leadingBare) {
    return {
      ok: false,
      error: `unsupported --detach form '${hits.map((i) => rawArgs[i]).join(" ")}' — ${form}`,
    };
  }
  return { ok: true, args: rawArgs.slice(1) };
}

/** The tutorial printed to the parent agent after a detached spawn, telling it
 *  exactly how to drive the agent it just started. */
export function buildSpawnTutorial(cli: string, pid: number): string {
  return [
    `Spawned ${cli} agent as pid ${pid} (detached — this shell returned immediately).`,
    `It runs in the background; drive it with:`,
    `  ay tail ${pid}          # watch its output (live)`,
    `  ay send ${pid} "..."    # send it a message / instruction`,
    `  ay send ${pid} /compact # send a slash command`,
    `  ay ls                   # list running agents`,
    `  ay result get ${pid}    # read its final result when done`,
    `  ay exit ${pid}          # stop it`,
    ``,
    // Both halves of the contract, so the parent picks deliberately instead of
    // defaulting to the bad option (babysitting `ay tail`, which re-blocks the
    // very shell this detached spawn just freed).
    //
    // If your harness HAS a monitor loop, watching is strictly better: you get
    // working/idle/needs_input transitions at your own cadence, with no message
    // landing in your composer. The wrapper's push exists for the parent that
    // ISN'T watching — and it steps aside automatically when you are (see
    // ts/parentWatching.ts), so listing both here doesn't create duplicates.
    `Two ways to keep up with it — use whichever fits your harness:`,
    `  Monitor (preferred, works even without a native monitor tool):`,
    `    ay notify watch --unread      # get notified when it finishes / goes idle / crashes`,
    `                                  # (a background daemon polls liveness every 2s, so even a`,
    `                                  #  hard crash — this wrapper dies too — still reaches you)`,
    `    ay ls --watch --json          # PULL alternative: NDJSON stream of state changes`,
    `    ay status ${pid}                 # one-shot: working | idle | needs_input | stopped`,
    `    ay status ${pid} --wait-idle     # block until it's done (add --timeout=Ns)`,
    `  Or do nothing: it was told to report back to you, and its wrapper will`,
    `  message you if it finishes, gets stuck, or exits without reporting — the`,
    `  report arrives in your own input as an <ay-report …> block. That fallback`,
    `  stays quiet while you are actively watching, so the two don't duplicate.`,
  ].join("\n");
}

/**
 * How long a start waits for its agent to register, while that lives. Under load, or
 * where each new program is scanned first, it can take more than a few seconds, and an
 * agent that is told that its helper never came up may start another one.
 */
export const REGISTRATION_LIMIT_MS = 30_000;

/** After so long it says which agent that is: not everybody waits for the rest. */
const SLOW_START_MS = 5_000;

/**
 * Poll the global pid registry (`~/.agent-yes/pids.jsonl`) for `pid` to become
 * resolvable — the actual contract `ay tail`/`ay send` depend on (both resolve
 * through `readGlobalPids()`), not a proxy signal. The wrapper creates its
 * stdin FIFO BEFORE writing its pid_store record (see rs/src/main.rs), so
 * polling the FIFO's existence — the previous approach — could report "ready"
 * before the registration it's meant to confirm had even happened.
 *
 * A record with `status: "exited"` doesn't count: the agent registered and
 * then immediately died, so it's no more "addressable" than never registering.
 * Resolves true once a live record for this pid appears, false on timeout or
 * if `aborted()` reports the child already died (so a startup failure fails
 * fast instead of waiting out the whole window). `say` gets one line when it
 * takes long.
 */
export async function waitForRegistration(
  pid: number,
  timeoutMs = REGISTRATION_LIMIT_MS,
  aborted?: () => boolean,
  say?: (line: string) => void,
): Promise<boolean> {
  const { readGlobalPids } = await import("./globalPidIndex.ts");
  const isRegistered = async () =>
    (await readGlobalPids()).some((r) => r.pid === pid && r.status !== "exited");
  const start = Date.now();
  while (Date.now() < start + timeoutMs) {
    if (aborted?.()) return false;
    if (await isRegistered()) return true;
    if (say && Date.now() >= start + SLOW_START_MS) {
      say(`Agent pid ${pid} is still starting. To look at it later: ay tail ${pid}`);
      say = undefined;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return isRegistered();
}

/** Predicted per-agent raw log path — deterministic from cwd + pid (see
 *  rs/src/log_files.rs's `project_log_dir`), so it's known even when the
 *  agent never registered. */
export function predictedLogPath(cwd: string, pid: number): string {
  return path.join(cwd, ".agent-yes", `${pid}.raw.log`);
}

/** Outcome of {@link confirmAgentStarted}: started, or died with a reason to print. */
export type StartConfirmation = { ok: true } | { ok: false; reason: string };

/** Last `max` bytes of a file as text, or "" if it can't be read. Used to put the
 *  agent's own error (e.g. `error: unknown option '--cwd'`) in the failure message
 *  instead of making the caller go dig for it. */
async function tailFile(file: string | null | undefined, max = 400): Promise<string> {
  if (!file) return "";
  try {
    const { readFile } = await import("fs/promises");
    const text = (await readFile(file, "utf8")).trim();
    return text.length > max ? `…${text.slice(-max)}` : text;
  } catch {
    return "";
  }
}

/**
 * Confirm a just-registered agent actually STARTED, rather than registering and
 * dying a moment later.
 *
 * `waitForRegistration` is necessary but not sufficient: the wrapper writes its
 * pid record before the target CLI has proven it can run, so a CLI that dies on
 * startup (bad flag, missing binary) registers as `active` and only flips to
 * `exited` afterwards. Returning as soon as the record appears therefore printed
 * a success tutorial and exit 0 for an agent that was already dead — a fan-out
 * could collapse in silence (#387).
 *
 * So after registration we hold a short grace window and watch for death. Failure
 * is checked BEFORE liveness each tick: an agent that produced output and *then*
 * died must still be reported dead. The raw-log check is only an early-exit
 * optimisation — real PTY output means the CLI is up, so healthy spawns usually
 * return in well under the grace instead of paying all of it. Timing out is
 * success, keeping the previous behaviour for anything this can't decide.
 */
export async function confirmAgentStarted(
  pid: number,
  graceMs = 1500,
  aborted?: () => boolean,
): Promise<StartConfirmation> {
  const { readGlobalPids } = await import("./globalPidIndex.ts");
  const { stat } = await import("fs/promises");
  const deadline = Date.now() + graceMs;

  while (Date.now() < deadline) {
    if (aborted?.()) return { ok: false, reason: `Agent pid ${pid} died during startup.` };

    const record = (await readGlobalPids()).find((r) => r.pid === pid);
    // Gone entirely: compaction drops records that are both dead and exited, so a
    // vanished record is a death we merely failed to observe — not "keep waiting".
    if (!record) {
      return {
        ok: false,
        reason: `Agent pid ${pid} disappeared from the registry during startup.`,
      };
    }
    if (record.status === "exited" || record.exit_code !== null) {
      const why = record.exit_reason ?? `exit code ${record.exit_code}`;
      const tail = await tailFile(record.log_file);
      return {
        ok: false,
        reason:
          `Agent pid ${pid} exited during startup (${why}).` +
          (tail ? `\n${tail}` : "") +
          `\nSee: ay tail ${pid}`,
      };
    }
    // Positive proof of life: the wrapper only has PTY bytes to write once the CLI
    // is actually running. Built from the RECORD's cwd, not ours — under `--cwd`
    // they differ, and that divergence is exactly what this path gets wrong.
    try {
      if ((await stat(record.log_file ?? predictedLogPath(record.cwd, pid))).size > 0)
        return { ok: true };
    } catch {
      // No raw log yet — normal this early; keep watching for death instead.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: true };
}

/**
 * Environment for a detached/forked agent. A caller without a terminal (an
 * agent's shell tool, cron) often has TERM unset or `dumb`; the child CLI then
 * draws its UI with no colour codes, which blinds the composer guard (it reads
 * the input box's dim/gray hint by colour). Give the child a real terminal type
 * unless the caller set a usable one.
 */
export function detachedChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return isUsableTerm(env.TERM) ? env : { ...env, TERM: PTY_TERM };
}

/**
 * stdin for the detached agent. A shell pipeline such as
 * `producer | ay <cli> "prompt" > out.log` now forks too (stdout is not a TTY),
 * and its piped text must still reach the agent, so a pipe or file on fd 0 is
 * handed to the child. A nested spawn (`AGENT_YES_PID` is a pid) keeps the
 * previous behaviour: its stdin is the parent tool's, never meant as messages.
 */
export function forkedChildStdin(opts: {
  stdinKind: "tty" | "pipe" | "file" | "null" | "closed";
  nested: boolean;
}): "inherit" | "ignore" {
  if (opts.nested) return "ignore";
  return opts.stdinKind === "pipe" || opts.stdinKind === "file" ? "inherit" : "ignore";
}
