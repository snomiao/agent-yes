/**
 * Scheduler policy: agent CLIs run at a positive nice so they YIELD CPU to the
 * interactive `ay serve` daemon (which stays at nice 0) under host load. This is
 * why the web console (/w/) lags while the local terminal stays smooth: every
 * byte for /w/ flows through the single `ay serve` event loop, which competes
 * with N busy agent CLIs for CPU. We deprioritize the agents rather than raise
 * serve because RAISING priority (negative nice) needs CAP_SYS_NICE, which is
 * dropped in many containers (e.g. this one) — LOWERING priority is always
 * allowed for your own processes, so this is portable.
 *
 * The value applies to the freshly-spawned CLI child; its threads and descendant
 * processes inherit it. Standalone `ay claude` with no contention is unaffected
 * (nice only matters when CPU is scarce).
 *
 * Configure with AGENT_YES_AGENT_NICE: an integer 0..19. Default 5. 0 disables.
 * Mirrored in the Rust runtime (rs/src/pty_spawner.rs) — keep them in sync.
 */

import { existsSync } from "node:fs";
import { getPriority } from "node:os";

const DEFAULT_AGENT_NICE = 5;

/** The nice(1) programs, by absolute path: the agent's PATH may be overridden. */
const NICE_PROGRAMS = ["/usr/bin/nice", "/bin/nice"];

/** Parse AGENT_YES_AGENT_NICE → a clamped positive nice (0..19). 0 = disabled. */
export function agentNiceValue(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_YES_AGENT_NICE;
  if (raw === undefined || raw === "") return DEFAULT_AGENT_NICE;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_AGENT_NICE;
  // Positive-only: we never elevate (negative needs CAP_SYS_NICE and would fight
  // the daemon). Clamp into the standard nice range.
  return Math.max(0, Math.min(19, Math.trunc(n)));
}

/**
 * Best-effort: deprioritize a freshly-spawned agent process to the configured
 * nice. Swallows all errors — a scheduling hint must never break a spawn (and on
 * a platform/where setpriority is unavailable it simply no-ops).
 */
export async function applyAgentNice(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const nice = agentNiceValue(env);
  if (nice <= 0) return;
  try {
    const os = await import("os");
    os.setPriority(pid, nice);
  } catch {
    /* setpriority unavailable / raced with exit — ignore */
  }
}

export interface NiceCommand {
  file: string;
  args: string[];
  /** True when nice(1) gives the agent its nice; false: applyAgentNice after the spawn. */
  niced: boolean;
}

/**
 * The command that starts the agent already at its nice (Unix): `nice -n
 * <nice - our nice> <program> <args>`, so the agent's process lowers its own
 * priority before it execs the agent, and every later exec (a `#!/usr/bin/env
 * node` script's env → node) copies the value from the process itself.
 *
 * Renicing the agent from outside after the spawn is not enough on macOS: XNU's
 * exec clones a new proc (copying its nice) before it loads the image and
 * switches the pid over to the clone only afterwards, so a setpriority from the
 * parent that lands in between changes the old proc and is lost — the agent
 * keeps the runner's nice. nice(1) only takes a relative increment; ours is
 * fixed, so the increment gives the absolute value.
 *
 * Unchanged (`niced: false`, renice with applyAgentNice after the spawn) on
 * Windows, when there is nothing to lower (nice 0, or not above ours — raising
 * priority back needs privilege, and nice(1) would print its failure into the
 * agent's terminal), or with no nice(1). Mirrors nice_prefix in
 * rs/src/pty_spawner.rs.
 */
export function niceCommand(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: {
    platform?: NodeJS.Platform;
    ownNice?: () => number;
    exists?: (file: string) => boolean;
  } = {},
): NiceCommand {
  const unchanged = { file: program, args, niced: false };
  if ((deps.platform ?? process.platform) === "win32") return unchanged;
  const nice = agentNiceValue(env);
  if (nice <= 0) return unchanged;
  let ours: number;
  try {
    ours = (deps.ownNice ?? (() => getPriority()))();
  } catch {
    return unchanged;
  }
  const increment = nice - ours;
  if (increment <= 0) return unchanged;
  const nicePath = NICE_PROGRAMS.find(deps.exists ?? existsSync);
  if (!nicePath) return unchanged;
  return { file: nicePath, args: ["-n", String(increment), program, ...args], niced: true };
}
