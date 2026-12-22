/**
 * `ay restart` helpers: the in-place restart request (`--foreground`), the
 * relaunch env for the detached path, and the "am I restarting my own agent"
 * check. Mirrors `rs/src/restart_request.rs` for the marker file.
 *
 * In-place restart: the Rust wrapper owns the PTY and the terminal and already
 * loops over respawns, so `ay restart --foreground` writes a JSON marker keyed
 * by the wrapper pid,
 *
 *   `$AGENT_YES_HOME/restart/<wrapper pid>.json`
 *
 * and then sends the CLI its graceful exit. The wrapper consumes the marker
 * when the CLI exits (state `requested` → `respawning`), respawns the CLI with
 * resume args, and marks it `ready` once the new CLI shows its ready prompt.
 * The pid, FIFO, agent id and terminal never change.
 */

import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";
import { ancestorPids, type ProcRow } from "./senderAncestry.ts";

export type RestartRequestState = "requested" | "respawning" | "ready";

export interface RestartRequest {
  state: RestartRequestState;
  requested_at: number;
  /** A still-`requested` marker past this (unix ms) is ignored by the wrapper. */
  expires_at?: number;
  /** Replay the original launch (prompt included) instead of resuming. */
  fresh: boolean;
  /** Explicit CLI args to resume with; absent = the wrapper's own resume args. */
  args?: string[] | null;
  requested_by?: number;
  respawned_at?: number;
  ready_at?: number;
}

export function restartRequestPath(pid: number, home: string = agentYesHome()): string {
  return path.join(home, "restart", `${pid}.json`);
}

/** Atomic (tmp + rename) so the wrapper never reads a half-written marker. */
export async function writeRestartRequest(pid: number, req: RestartRequest): Promise<void> {
  const p = restartRequestPath(pid);
  await mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(req));
  await rename(tmp, p);
}

export async function readRestartRequest(pid: number): Promise<RestartRequest | null> {
  try {
    return JSON.parse(await readFile(restartRequestPath(pid), "utf8")) as RestartRequest;
  } catch {
    return null;
  }
}

export async function clearRestartRequest(pid: number): Promise<void> {
  await rm(restartRequestPath(pid), { force: true }).catch(() => {});
}

/**
 * Whether the agent's wrapper can respawn its CLI in place. Only the Rust
 * wrapper does, and it registers its own pid as the agent pid (pid ===
 * wrapper_pid). The TS runtime registers the CLI child's pid with a different
 * wrapper_pid, and a stream-mode agent has no PTY loop at all.
 *
 * A Rust binary that predates the marker also passes this check; it simply
 * never consumes the marker and exits, which `waitForInPlaceRestart` reports
 * as `wrapper-exited` so the caller can fall back.
 */
export function supportsInPlaceRestart(record: {
  pid: number;
  wrapper_pid?: number | null;
  mode?: string;
}): boolean {
  if (record.mode === "stream") return false;
  return record.wrapper_pid == null || record.wrapper_pid === record.pid;
}

export type InPlaceOutcome = "ready" | "wrapper-exited" | "not-consumed" | "not-ready";

/**
 * Wait for the wrapper to consume an in-place restart request and for the
 * respawned CLI to become ready. Pure control flow over injected I/O.
 *
 * - `wrapper-exited`: the wrapper process is gone (an old binary that doesn't
 *   know the marker, or a respawn that failed). The caller falls back to the
 *   detached relaunch.
 * - `not-consumed`: the CLI never exited, even after `forceExit` (called once,
 *   after `consumeTimeoutMs`) and a further `forceGraceMs`.
 * - `not-ready`: respawned, but no ready prompt within `readyTimeoutMs`.
 */
export async function waitForInPlaceRestart(deps: {
  read: () => Promise<RestartRequest | null>;
  wrapperAlive: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  forceExit?: () => Promise<void>;
  consumeTimeoutMs: number;
  forceGraceMs: number;
  readyTimeoutMs: number;
  pollMs?: number;
}): Promise<InPlaceOutcome> {
  const poll = deps.pollMs ?? 250;
  const start = deps.now();
  let forcedAt: number | null = null;
  let consumedAt: number | null = null;
  for (;;) {
    const req = await deps.read();
    if (req?.state === "ready") return "ready";
    if (!deps.wrapperAlive()) return "wrapper-exited";
    const now = deps.now();
    if (req?.state === "respawning") {
      consumedAt ??= now;
      if (now - consumedAt >= deps.readyTimeoutMs) return "not-ready";
    } else if (!req) {
      // Nobody but us removes a `requested` marker; treat it as never consumed.
      return "not-consumed";
    } else if (forcedAt === null && now - start >= deps.consumeTimeoutMs) {
      forcedAt = now;
      if (deps.forceExit) await deps.forceExit();
    } else if (forcedAt !== null && now - forcedAt >= deps.forceGraceMs) {
      return "not-consumed";
    }
    await deps.sleep(poll);
  }
}

/**
 * Env vars that link a newly launched agent to a PARENT agent. The wrapper
 * records an inherited `AGENT_YES_PID` as its `parent_pid` (and wraps the
 * prompt in the parent's `<ay-init-msg>`); the others are the fleet launcher's
 * view of the same link (see fleetLaunchEnv).
 */
export const PARENT_LINK_ENV = [
  "AGENT_YES_PID",
  "AGENT_YES_PARENT_PID",
  "AGENT_YES_CWD",
  "AGENT_YES_CLI",
] as const;

/**
 * Env for the detached relaunch `ay restart` spawns.
 *
 * `ay restart` usually runs inside SOME agent's shell, and when that agent is
 * the one being restarted, the caller's AGENT_YES_PID is the target's own
 * wrapper pid: inherited as-is, the relaunch would record its own dead
 * predecessor as its parent. So drop the caller's parent link and restore the
 * target's ORIGINAL parent (when it is still alive), which is the agent that
 * actually launched it. The agent id is carried over so the resumed agent
 * keeps the same stable id.
 */
export function restartLaunchEnv(
  base: NodeJS.ProcessEnv,
  record: {
    pid: number;
    wrapper_pid?: number | null;
    parent_pid?: number | null;
    agent_id?: string | null;
  },
  isAlive: (pid: number) => boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of PARENT_LINK_ENV) delete env[key];
  const parent = record.parent_pid;
  if (
    parent &&
    parent > 1 &&
    parent !== record.pid &&
    parent !== record.wrapper_pid &&
    isAlive(parent)
  ) {
    env.AGENT_YES_PID = String(parent);
  }
  if (record.agent_id) env.AGENT_YES_AGENT_ID = record.agent_id;
  return env;
}

/**
 * Whether process `pid` runs inside the target agent's process tree — i.e. an
 * agent is restarting itself from its own shell tool. Then the exit command
 * typed into the agent queues behind the very tool call waiting on it, so
 * `ay restart` must detach before it sends anything.
 */
export async function isDescendantOf(
  pid: number,
  targets: Iterable<number | null | undefined>,
  readTable: () => Promise<Map<number, ProcRow>>,
): Promise<boolean> {
  const set = new Set<number>();
  for (const t of targets) if (t && t > 1) set.add(t);
  if (!set.size) return false;
  const ancestors = await ancestorPids(pid, { readTable });
  return ancestors.some((a) => set.has(a));
}
