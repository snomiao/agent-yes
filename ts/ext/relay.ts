// When may a page open the console tab the ext keeps in the background? The pure
// part of ensureRelay (ext/src/main.ts). On a busy computer a hidden tab can be silent
// for many minutes: its timers, and even its answers, run late. So a console tab counts
// as open until it says it closed, or stays silent far longer than a slow one would.
// A mistake here piles up tabs: err on waiting.

/** How often the console tab stamps its heartbeat (when its timers aren't throttled). */
export const RELAY_BEAT_MS = 5_000;
/** A heartbeat older than this is worth asking about; it proves nothing alone. */
export const RELAY_STALE_MS = 3 * 60_000;
/** How long an unanswered ping takes to mean "gone" when no tab said it closed. */
export const RELAY_SILENT_MS = 15 * 60_000;
/** After a tab said it closed, another may still be open: time for that one to answer. */
export const RELAY_CLOSED_MS = 60_000;
/** The same when the user just opened the panel and is waiting for the console. */
export const RELAY_CLOSED_ASKED_MS = 15_000;
/** An unanswered ping older than this is from another time: ask again. */
const PING_OLD_MS = 30 * 60_000;
/** Pages loading together, or the user opening the panel twice, open one tab. */
export const RELAY_LOCK_MS = 60_000;
const RETRY_MS = 10 * 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

/** Times in ms; 0 for never. */
export type RelayState = {
  /** Last heartbeat of any console tab. */
  beat: number;
  /** When a console tab last closed or navigated away. */
  closed: number;
  /** When a page last asked whether one is there; answered once beat >= ping. */
  ping: number;
  /** When a page last opened one. */
  opened: number;
  /** Tabs opened since the user last looked at a console tab. */
  opens: number;
};

/** Pause after the nth automatic open: 10 min, doubling, at most 6 h. */
export function relayRetryMs(opens: number): number {
  return opens < 1 ? RELAY_LOCK_MS : Math.min(RETRY_MS * 2 ** (opens - 1), RETRY_MAX_MS);
}

/**
 * What a page should do now: nothing, ask, or open a console tab. `asked`: the user just
 * opened the panel, so a console known to be closed comes back without the long pause.
 */
export function relayStep(s: RelayState, now: number, asked = false): "wait" | "ping" | "open" {
  const closed = s.closed >= s.beat && s.closed >= s.opened;
  if (!closed && now - s.beat < RELAY_STALE_MS) return "wait";
  if (now - s.opened < (asked && closed ? RELAY_LOCK_MS : relayRetryMs(s.opens))) return "wait";
  const age = now - s.ping;
  if (s.ping <= Math.max(s.beat, s.closed, s.opened) || age > PING_OLD_MS) return "ping";
  const patience = !closed ? RELAY_SILENT_MS : asked ? RELAY_CLOSED_ASKED_MS : RELAY_CLOSED_MS;
  return age < patience ? "wait" : "open";
}
