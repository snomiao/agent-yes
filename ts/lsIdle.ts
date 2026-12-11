/**
 * Idle time for `ay ls`: when an agent last did real work, how long ago that
 * was, and the `--idle-over <dur>` filter that lists idle agents as candidates
 * to stop (to free memory).
 *
 * The activity clock is the agent's output log mtime (the runtime skips
 * query-only PTY chunks such as an idle Claude's cursor-position polls, so a
 * resting TUI does not move it), or the event file for stream-mode agents,
 * combined with the last human keystroke at its terminal. Input sent with
 * `ay send` shows up as output (the echo and the answer), so it moves the
 * clock too. Pure helpers only; the file reads live in ts/subcommands.ts.
 */
import ms from "ms";

/** Latest of the known activity times, falling back to `startedAt`. */
export function pickLastActive(startedAt: number, ...times: (number | null | undefined)[]): number {
  let best = startedAt;
  for (const t of times) if (typeof t === "number" && Number.isFinite(t) && t > best) best = t;
  return best;
}

/** The `last_active` (ISO) and `idle_for_s` fields `ay ls --json` adds to each row. */
export function idleFields(
  lastActiveAt: number | null | undefined,
  now: number,
): { last_active: string | null; idle_for_s: number | null } {
  if (typeof lastActiveAt !== "number" || !Number.isFinite(lastActiveAt))
    return { last_active: null, idle_for_s: null };
  return {
    last_active: new Date(lastActiveAt).toISOString(),
    idle_for_s: Math.max(0, Math.floor((now - lastActiveAt) / 1000)),
  };
}

/**
 * Parse an `--idle-over` value ("90s", "30m", "3h", "7d"; a bare number is
 * seconds) to ms. Null when it isn't a positive duration.
 */
export function parseIdleOver(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const n = /^\d+(\.\d+)?$/.test(s) ? Number(s) * 1000 : (ms(s as ms.StringValue) as unknown);
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Keep the rows idle for at least `minMs`. Stopped agents are dropped (they
 * hold no memory), and so are rows with no known activity time.
 */
export function filterIdleOver<T>(
  rows: T[],
  minMs: number,
  now: number,
  lastActiveOf: (row: T) => number | null | undefined,
  isStopped: (row: T) => boolean,
): T[] {
  return rows.filter((row) => {
    if (isStopped(row)) return false;
    const at = lastActiveOf(row);
    return typeof at === "number" && Number.isFinite(at) && now - at >= minMs;
  });
}
