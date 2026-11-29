/**
 * Start an agent from the serve daemon on Windows so that it outlives the
 * daemon.
 *
 * The daemon runs under `ay-spawn-hidden`, which holds a kill-on-close Job
 * Object, and oxmgr stops it with `taskkill /T`, which walks the parent-pid
 * tree. Spawned plainly, or through the launcher's managed mode, an agent is
 * caught by both and dies whenever the daemon exits or restarts.
 * `ay-spawn-hidden --detach` starts the agent outside the daemon's jobs, prints
 * its pid and exits, so the agent is not in the daemon's tree either (see
 * rs/src/bin/ay-spawn-hidden.rs).
 *
 * The launcher found on a host can predate `--detach`, because
 * findSpawnHiddenLauncher falls back to whatever is on PATH. Such a launcher
 * tries to run `--detach` as a program and exits without printing a pid. In
 * that case this starts the agent the old way, through the launcher's managed
 * mode, so the spawn still works; the agent just doesn't survive the daemon.
 *
 * The same happens when the launcher that runs the daemon predates agent
 * breakaway: its job refuses it, and the new launcher reports `<pid> in-job`.
 * Both cases are logged, because the fix stays inert until that launcher is
 * replaced.
 */

/** The slice of a Bun subprocess this module uses. */
export interface LauncherChild {
  readonly pid: number;
  readonly stdout?: unknown;
  readonly exited: Promise<number>;
  kill(): void;
  unref(): void;
}

export interface LauncherSpawnOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  detached: true;
  stdin: "ignore";
  stdout: "pipe" | "ignore";
  stderr: unknown;
}

export type SpawnLauncher = (argv: string[], opts: LauncherSpawnOptions) => LauncherChild;

export interface DetachedSpawnOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  /**
   * stderr for the launcher, which passes it on to the agent. Called once per
   * attempt, so a file target can be reset before the fallback reuses it.
   * Defaults to "ignore".
   */
  stderr?: () => unknown;
  /**
   * Keep the launcher up for this long after the start. If the agent exits
   * within the window, `exited` resolves with the agent's exit code, so a
   * caller can still catch a command that failed at once.
   */
  waitMs?: number;
  /** How long to wait for the launcher to print the pid. */
  pidTimeoutMs?: number;
  /** Injected in tests; Bun.spawn otherwise. */
  spawn?: SpawnLauncher;
  /** Where the "this agent will die with the daemon" warning goes; stderr by default. */
  warn?: (msg: string) => void;
}

export interface DetachedSpawn {
  /** The agent's pid; the launcher's pid when the fallback ran. */
  pid: number;
  /** True when the launcher detached the agent; false on the fallback. */
  detached: boolean;
  /**
   * True when the agent is still in the daemon's Job Object: the daemon's job
   * refused breakaway, or the fallback ran. Such an agent dies with the daemon.
   */
  inJob: boolean;
  /** Exit code of the launcher process. */
  exited: Promise<number>;
  unref(): void;
}

const DEFAULT_PID_TIMEOUT_MS = 10_000;

export async function spawnHiddenDetached(
  launcher: string,
  argv: string[],
  opts: DetachedSpawnOptions,
): Promise<DetachedSpawn> {
  const spawn = opts.spawn ?? defaultSpawn;
  const stderr = opts.stderr ?? (() => "ignore");
  const warn = opts.warn ?? ((msg: string) => void process.stderr.write(`${msg}\n`));
  const flags = ["--detach"];
  if (opts.waitMs && opts.waitMs > 0) flags.push(`--wait-ms=${Math.ceil(opts.waitMs)}`);

  const child = spawn([launcher, ...flags, ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: stderr(),
  });
  const report = await readPidLine(child.stdout, opts.pidTimeoutMs ?? DEFAULT_PID_TIMEOUT_MS);
  if (report) {
    if (report.inJob)
      warn(
        "[spawn] this daemon's Job Object forbids breakaway: the agent will die with the " +
          "daemon. The ay-spawn-hidden that runs the daemon predates agent breakaway; " +
          "replace it (or re-run `ay serve install`) and restart the daemon.",
      );
    return {
      pid: report.pid,
      detached: true,
      inJob: report.inJob,
      exited: child.exited,
      unref: () => child.unref(),
    };
  }

  // No pid. A launcher that predates --detach ran "--detach" as a program and
  // exited non-zero; only then is spawning the old way safe. A launcher that
  // exited 0 did start the agent and just failed to report it: spawning again
  // would start a second agent.
  const code = await Promise.race([
    child.exited,
    new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
  ]);
  if (code === 0) {
    warn("[spawn] ay-spawn-hidden started the agent but reported no pid");
    return {
      pid: child.pid,
      detached: true,
      inJob: false,
      exited: child.exited,
      unref: () => child.unref(),
    };
  }
  if (code === null) {
    // Hung: stop it before reusing its stderr target.
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    await Promise.race([child.exited, new Promise((r) => setTimeout(r, 2_000))]);
  }
  warn(
    `[spawn] ${launcher} predates --detach: the agent will die with the daemon. ` +
      "Update ay-spawn-hidden and re-run `ay serve install`.",
  );
  const legacy = spawn([launcher, ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: stderr(),
  });
  return {
    pid: legacy.pid,
    detached: false,
    inJob: true,
    exited: legacy.exited,
    unref: () => legacy.unref(),
  };
}

/**
 * Read the launcher's report from the first line of `stream`: `<pid>`, or
 * `<pid> in-job` when the daemon's job refused breakaway. Returns undefined on
 * EOF before a newline, a line that isn't a report, or the deadline. It never
 * waits for EOF after the line, and on the deadline it abandons the read
 * rather than awaiting it.
 */
export async function readPidLine(
  stream: unknown,
  timeoutMs: number,
): Promise<{ pid: number; inJob: boolean } | undefined> {
  if (!(stream instanceof ReadableStream)) return undefined;
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((r) => {
    timer = setTimeout(() => r("timeout"), timeoutMs);
  });
  try {
    while (!text.includes("\n")) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === "timeout" || next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
  } catch {
    /* a read error is the same as no pid */
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  // Only a complete line counts: a partial one cut off by the deadline doesn't.
  const end = text.indexOf("\n");
  if (end < 0) return undefined;
  const m = /^(\d+)( in-job)?$/.exec(text.slice(0, end).trim());
  if (!m) return undefined;
  const pid = Number(m[1]);
  return pid > 0 ? { pid, inJob: m[2] !== undefined } : undefined;
}

const defaultSpawn: SpawnLauncher = (argv, opts) =>
  Bun.spawn(argv, opts as Parameters<typeof Bun.spawn>[1]) as unknown as LauncherChild;
