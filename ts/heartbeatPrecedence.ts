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
  /** sendStrings of raw full-screen rules already sent while their dialog stays visible. */
  ownedByFullScreen: ReadonlySet<string> = new Set(),
): TypingMatch[] {
  return matches.filter(
    (m) => !m.raw || (!ownedByFullScreen.has(m.sendString) && guard.claim(m.sendString, line)),
  );
}

/**
 * Raw responses the full-screen path owns after this evaluation: the ones it was
 * owning or just sent, narrowed to rules still matched on the visible screen. A prompt
 * that a repaint moves into the bottom rows is then not answered a second time by the
 * per-line path.
 */
export function updateFullScreenOwned(
  previous: ReadonlySet<string>,
  sentNow: TypingMatch[],
  matched: TypingMatch[],
  /** sendStrings of raw line rules active on the bottom rows (already answered per line). */
  lineRawSends: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const visibleRaw = new Set(matched.filter((m) => m.raw).map((m) => m.sendString));
  const owned = new Set<string>();
  for (const k of previous) if (visibleRaw.has(k)) owned.add(k);
  for (const m of sentNow) if (m.raw && visibleRaw.has(m.sendString)) owned.add(m.sendString);
  // A raw response the per-line path answered while the dialog is also visible full-screen
  // stays owned when the prompt scrolls above the bottom rows, so it is not sent again
  // when it moves back down.
  for (const k of lineRawSends) if (visibleRaw.has(k)) owned.add(k);
  return owned;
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
