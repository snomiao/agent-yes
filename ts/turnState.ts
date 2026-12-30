import { readFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";

/**
 * The end of a turn as the Rust wrapper saw it on its live screen:
 * `activity/<pid>.turn`, written by `publish_turn` in rs/src/context.rs (format
 * in `TurnState` in rs/src/fifo.rs).
 *
 * The log's mtime alone cannot tell a finished turn from a quiet tool call, so
 * `idle` used to mean "no output for a whole minute" — `ay status --wait-idle`
 * returned a minute late, and slept through any idle stretch shorter than that.
 * The wrapper knows when the busy marker went away and the input box came back.
 *
 * Only ever makes `idle` come SOONER: a missing, stale or unreadable marker (an
 * older wrapper, the TS runtime, a CLI whose screen is not understood) leaves
 * the minute-of-quiet rule in charge, and so does a marker that says "working"
 * while the log has gone quiet — a wrapper that misreads its screen can never
 * hold an agent `active` forever.
 */
export interface TurnState {
  agentId: string | null;
  /** The CLI sits at its prompt (true) or a turn runs (false). */
  idle: boolean;
  /** Unix-ms when the current phase began. */
  since: number;
  /** The latest idle stretch that already ended, unix-ms; null if none yet. */
  idleStart: number | null;
  idleEnd: number | null;
}

/**
 * How long the turn must have been over, AND the log quiet, before it counts.
 * Same as the wrapper's own QUIET before it types an idle message
 * (rs/src/idle_hooks.rs): a redraw right after the busy marker goes away is not
 * yet the end of the turn.
 */
export const TURN_SETTLE_MS = 1500;

export function turnStateFile(pid: number): string {
  return path.resolve(agentYesHome(), "activity", `${pid}.turn`);
}

const ms = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** Parse a marker; null when it is not one. */
export function parseTurnState(raw: string): TurnState | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const since = ms(o.since);
  if (since === null || (o.state !== "idle" && o.state !== "working")) return null;
  return {
    agentId: typeof o.agent_id === "string" ? o.agent_id : null,
    idle: o.state === "idle",
    since,
    idleStart: ms(o.idle_start),
    idleEnd: ms(o.idle_end),
  };
}

/**
 * The marker for this record, or null when there is none or it belongs to
 * someone else: a pid the OS recycled can find a marker a hard-killed agent
 * left behind. The agent id decides when both sides have one; otherwise a
 * marker older than the record is not this agent's.
 */
export async function readTurnState(r: {
  pid: number;
  agent_id?: string | null;
  started_at: number;
}): Promise<TurnState | null> {
  const raw = await readFile(turnStateFile(r.pid), "utf-8").catch(() => null);
  if (raw === null) return null;
  const t = parseTurnState(raw);
  if (!t) return null;
  if (t.agentId && r.agent_id) return t.agentId === r.agent_id ? t : null;
  return t.since >= r.started_at ? t : null;
}

/** The turn is over, and has stayed over, with the log quiet too. */
export function turnSaysIdle(
  t: TurnState | null,
  logMtimeMs: number | null,
  now = Date.now(),
): boolean {
  if (!t?.idle || now - t.since < TURN_SETTLE_MS) return false;
  return logMtimeMs === null || now - logMtimeMs >= TURN_SETTLE_MS;
}

/**
 * A whole idle stretch began at or after `sinceMs` and has already ended — the
 * agent finished, then something (an `ay on-idle` message, another sender)
 * started a new turn before the poller looked again.
 */
export function idleStretchSince(t: TurnState | null, sinceMs: number): boolean {
  if (!t || t.idleStart === null || t.idleEnd === null) return false;
  return t.idleStart >= sinceMs && t.idleEnd - t.idleStart >= TURN_SETTLE_MS;
}
