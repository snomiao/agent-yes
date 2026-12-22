import { RawTypingGuard, selectFullScreenSends, type TypingMatch } from "./configShared.ts";

/**
 * Drop `raw` per-line matches already sent for this (response, line) pair, claiming the
 * rest. Only what remains counts as a line action: a line whose matches were all
 * suppressed must not block full-screen rules on a stationary prompt.
 */
export function claimLineTypingMatches(
  guard: RawTypingGuard,
  matches: TypingMatch[],
  line: string,
): TypingMatch[] {
  return matches.filter((m) => !m.raw || guard.claim(m.sendString, line));
}

/**
 * Whether a line-level action (enter / per-line typing) is considered to have handled the
 * current bottom rows. Recomputed whenever the bottom rows changed; otherwise (an upper
 * screen repaint only) the previous verdict carries over so full-screen rules stay
 * suppressed on a prompt that a line action already answered.
 */
export function carryLineActed(
  renderedChanged: boolean,
  actedNow: boolean,
  previous: boolean,
): boolean {
  return renderedChanged ? actedNow : previous;
}

/**
 * Run `tick` unless the previous call is still in flight: a heartbeat awaiting
 * `sendEnter` (~400 ms) must not be overtaken by a newer tick, or the stale one
 * resumes later and resets guards / verdicts the newer tick already advanced.
 */
export function serializeTicks(tick: () => Promise<void>): () => Promise<void> {
  let inFlight = false;
  return async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await tick();
    } finally {
      inFlight = false;
    }
  };
}

/**
 * Full-screen send selection that treats a raw response also matched by the
 * per-line path (`lineRawSends`: sendStrings of raw line rules active on the
 * bottom rows) as already handled: it is claimed in the full-screen guard, so a
 * repaint of another row while the prompt stays visible never sends it twice.
 */
export function selectFullScreenSendsOwned(
  guard: RawTypingGuard,
  matches: TypingMatch[],
  lineRawSends: ReadonlySet<string>,
): TypingMatch[] {
  for (const m of matches)
    if (m.raw && lineRawSends.has(m.sendString)) guard.claim(m.sendString, "");
  return selectFullScreenSends(guard, matches);
}

/** Keep a raw full-screen claim alive (no send) while its dialog stays visible. */
export function retainFullScreenRaw(
  guard: RawTypingGuard,
  matches: TypingMatch[],
  lineRawSends: ReadonlySet<string>,
): void {
  for (const m of matches)
    if (m.raw && lineRawSends.has(m.sendString)) guard.claim(m.sendString, "");
  guard.retain(
    new Set(matches.filter((m) => m.raw).map((m) => RawTypingGuard.key(m.sendString, ""))),
  );
}
