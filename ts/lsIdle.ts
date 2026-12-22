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

/**
 * Latest known activity timestamp on a local or remote `/api/ls` row: combines
 * `last_active_at` (output log or stream event-file mtime) and `last_stdin_at`
 * (keystroke / stdin write), falling back to `started_at`. Null when none of
 * the three is a finite number.
 */
export function rowLastActiveAt(row: {
  started_at?: number | null;
  last_active_at?: number | null;
  last_stdin_at?: number | null;
}): number | null {
  let best: number | null = null;
  for (const t of [row.last_active_at, row.last_stdin_at, row.started_at]) {
    if (typeof t === "number" && Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best;
}

/**
 * "Now" for one remote row: the server's own clock at observation
 * (`observed_at`, so a skewed local clock cannot misjudge idle time), falling
 * back to the local clock for older servers that do not send it.
 */
export function rowNow(row: { observed_at?: number | null }, fallback: number): number {
  const t = row?.observed_at;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : fallback;
}

/**
 * Decorate each fleet host's rows with `last_active` / `idle_for_s` and, when
 * `idleOverMs` is set, apply `--idle-over`. Stale / unconfirmed cached remote
 * hosts (`cached: true`) are excluded from `--idle-over` candidates so an old
 * snapshot of an active agent is never falsely flagged as idle; their host
 * names are returned in `skippedCachedHosts`.
 */
export function applyFleetIdle<
  H extends { host: string; records: any[]; cached?: boolean; asOf?: number | null },
>(hosts: H[], idleNow: number, idleOverMs?: number | null): { skippedCachedHosts: string[] } {
  const skippedCachedHosts: string[] = [];
  for (const h of hosts) {
    if (idleOverMs != null && h.cached) {
      skippedCachedHosts.push(h.host);
      h.records = [];
      continue;
    }
    // A cached host's idle time is measured at its snapshot time, not today (an
    // old snapshot must not read as a day of confirmed inactivity) — preferring
    // the row's own `observed_at` so host-vs-client clock skew does not distort it.
    const at = h.cached && typeof h.asOf === "number" ? h.asOf : idleNow;
    const out = h.records.map((r) => ({
      ...r,
      ...idleFields(rowLastActiveAt(r), rowNow(r, at)),
    }));
    h.records =
      idleOverMs == null
        ? out
        : filterIdleOver(
            out,
            idleOverMs,
            idleNow,
            (r) => rowLastActiveAt(r),
            (r) => r.status === "stopped" || r.status === "exited",
            (r) => rowNow(r, at),
          );
  }
  return { skippedCachedHosts };
}

/** The `last_active` (ISO) and `idle_for_s` fields `ay ls --json` adds to each row. */
export function idleFields(
  lastActiveAt: number | null | undefined,
  now: number,
): { last_active: string | null; idle_for_s: number | null } {
  if (typeof lastActiveAt !== "number" || !Number.isFinite(lastActiveAt))
    return { last_active: null, idle_for_s: null };
  if (Number.isNaN(new Date(lastActiveAt).getTime()))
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
  const n = /^(\d+(\.\d*)?|\.\d+)$/.test(s)
    ? Math.round(Number(s) * 1000)
    : (ms(s as ms.StringValue) as unknown);
  return typeof n === "number" && Number.isFinite(n) && Math.round(n) >= 1 ? Math.round(n) : null;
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
  nowOf?: (row: T) => number,
): T[] {
  return rows.filter((row) => {
    if (isStopped(row)) return false;
    const at = lastActiveOf(row);
    return (
      typeof at === "number" && Number.isFinite(at) && (nowOf ? nowOf(row) : now) - at >= minMs
    );
  });
}

/**
 * `--latest` after `--idle-over`: keep only the newest qualifying row (the list is
 * newest-first), matching the Rust `ay ls --idle-over … --latest`.
 */
export function latestOfIdle<T>(rows: T[], latest: boolean | undefined): T[] {
  return latest ? rows.slice(0, 1) : rows;
}

/**
 * The rows a direct `ay ls <remote>` shows: `--idle-over` filtering first, then
 * `--latest` keeps the newest qualifying row (local `ay ls` does the same).
 */
export function selectRemoteIdleRows<T extends { status?: string }>(
  fetched: T[],
  idleOverMs: number | null | undefined,
  now: number,
  latest: boolean | undefined,
  lastActiveOf: (row: T) => number | null | undefined,
  nowOf?: (row: T) => number,
): T[] {
  if (idleOverMs == null) return fetched;
  const idle = filterIdleOver(
    fetched,
    idleOverMs,
    now,
    lastActiveOf,
    (r) => r.status === "stopped" || r.status === "exited",
    nowOf,
  );
  return latestOfIdle(idle, latest);
}

/**
 * Change-detection key for `/api/ls/subscribe`: the row without `observed_at`, which
 * is stamped fresh on every poll. The emitted payload still carries `observed_at`.
 */
export function lsRowChangeKey(row: Record<string, unknown>): string {
  const { observed_at: _observedAt, ...stable } = row;
  return JSON.stringify(stable);
}
