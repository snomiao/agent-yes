// When may a page open the console tab the ext keeps in the background? The pure
// part of ensureRelay (ext/src/main.ts). A heartbeat can't tell a closed tab from a
// slow, frozen or discarded one, so a mistake here piles up tabs: err on waiting.

/** How often the console tab stamps its heartbeat (when its timers aren't throttled). */
export const RELAY_BEAT_MS = 5_000;
/**
 * A heartbeat older than this means no console tab. Chrome runs a hidden tab's timers
 * only once a minute, so this must cover a few of those.
 */
export const RELAY_STALE_MS = 3 * 60_000;
/** Pages loading together, or the user opening the panel twice, open one tab. */
export const RELAY_LOCK_MS = 60_000;
const RETRY_MS = 10 * 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

export type RelayState = {
  /** Last heartbeat of any console tab; 0 for none. */
  beat: number;
  /** When a page last opened one; 0 for never. */
  opened: number;
  /** Tabs opened since the user last looked at a console tab. */
  opens: number;
};

/** Pause after the nth automatic open: 10 min, doubling, at most 6 h. */
export function relayRetryMs(opens: number): number {
  return opens < 1 ? RELAY_LOCK_MS : Math.min(RETRY_MS * 2 ** (opens - 1), RETRY_MAX_MS);
}

/** `asked`: the user just opened the panel and needs the console, so skip the long pause. */
export function shouldOpenRelay(s: RelayState, now: number, asked = false): boolean {
  if (now - s.beat < RELAY_STALE_MS) return false;
  return now - s.opened >= (asked ? RELAY_LOCK_MS : relayRetryMs(s.opens));
}
