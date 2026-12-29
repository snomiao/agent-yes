import { describe, expect, it } from "vitest";
import {
  RELAY_ANSWER_MS,
  RELAY_LOCK_MS,
  RELAY_STALE_MS,
  relayRetryMs,
  relayStep,
} from "./relay.ts";

const NOW = 1_000_000_000;
const MIN = 60_000;

const NONE = { beat: 0, ping: 0, opened: 0, opens: 0 };

/**
 * Run the page's 20 s check for `total` ms. `answers`: is the last opened tab able to
 * answer a ping, `since` ms after it opened? Its own timers never run here.
 */
function simulate(total: number, answers: (since: number) => boolean) {
  const s = { ...NONE };
  for (let t = NOW; t < NOW + total; t += 20_000) {
    const step = relayStep(s, t);
    if (step === "ping") {
      s.ping = t;
      if (s.opened && answers(t - s.opened)) s.beat = t + 500;
    } else if (step === "open") {
      s.opened = t;
      s.opens++;
    }
  }
  return s.opens;
}
const DAY = 24 * 60 * MIN;

describe("relayStep", () => {
  it("asks first, and opens one when nobody answers", () => {
    expect(relayStep(NONE, NOW)).toBe("ping");
    expect(relayStep({ ...NONE, ping: NOW }, NOW + RELAY_ANSWER_MS - 1)).toBe("wait");
    expect(relayStep({ ...NONE, ping: NOW }, NOW + RELAY_ANSWER_MS)).toBe("open");
  });

  it("an answer, even an old unanswered ping, never opens a tab by itself", () => {
    const beat = NOW - RELAY_STALE_MS;
    expect(relayStep({ ...NONE, beat, ping: beat - 100 }, NOW)).toBe("ping");
    expect(relayStep({ ...NONE, ping: NOW - 60 * MIN }, NOW)).toBe("ping");
  });

  it("a hidden tab whose timers never run, but that answers, counts as open", () => {
    expect(simulate(DAY, () => true)).toBe(1);
  });

  it("tabs that never load, or freeze after 15 minutes, don't pile up", () => {
    expect(simulate(DAY, () => false)).toBeLessThanOrEqual(9);
    expect(simulate(DAY, (since) => since < 15 * MIN)).toBeLessThanOrEqual(9);
  });

  it("the user opening the panel skips the long pause, not the lock or a live tab", () => {
    const s = { beat: 0, ping: NOW - RELAY_ANSWER_MS, opened: NOW - RELAY_LOCK_MS, opens: 5 };
    expect(relayStep(s, NOW)).toBe("wait");
    expect(relayStep(s, NOW, true)).toBe("open");
    expect(relayStep({ ...s, opened: NOW - 1_000 }, NOW, true)).toBe("wait");
    expect(relayStep({ ...s, beat: NOW - RELAY_STALE_MS + 1 }, NOW, true)).toBe("wait");
  });

  it("the pause doubles up to 6 hours", () => {
    expect([1, 2, 3, 50].map((n) => relayRetryMs(n) / MIN)).toEqual([10, 20, 40, 360]);
  });
});
