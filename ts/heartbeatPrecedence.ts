import { RawTypingGuard, type TypingMatch } from "./configShared.ts";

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
