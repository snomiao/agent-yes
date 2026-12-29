import { describe, expect, it } from "vitest";
import {
  RELAY_CLOSED_ASKED_MS,
  RELAY_CLOSED_MS,
  RELAY_LOCK_MS,
  RELAY_SILENT_MS,
  RELAY_STALE_MS,
  relayRetryMs,
  relayStep,
} from "./relay.ts";

const NOW = 1_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NONE = { beat: 0, closed: 0, ping: 0, opened: 0, opens: 0 };

/**
 * Run the page's 20 s check for a day. The opened tab's timers never run; it answers a
 * ping `delay` ms later, or never once it is `dies` ms old.
 */
function simulate(delay: number, dies = Infinity) {
  const s = { ...NONE };
  const answers: number[] = [];
  for (let t = NOW; t < NOW + DAY; t += 20_000) {
    while (answers.length && answers[0]! <= t) s.beat = answers.shift()!;
    const step = relayStep(s, t);
    if (step === "ping") {
      s.ping = t;
      if (s.opened && t - s.opened < dies) answers.push(t + delay);
    } else if (step === "open") {
      s.opened = t;
      s.opens++;
      if (dies > 0) answers.push(t + delay);
    }
  }
  return s.opens;
}

describe("relayStep", () => {
  it("asks first, and opens one when there was never any", () => {
    expect(relayStep(NONE, NOW)).toBe("ping");
    expect(relayStep({ ...NONE, ping: NOW }, NOW + RELAY_CLOSED_MS - 1)).toBe("wait");
    expect(relayStep({ ...NONE, ping: NOW }, NOW + RELAY_CLOSED_MS)).toBe("open");
  });

  it("a hidden tab that answers up to 10 minutes late counts as open", () => {
    for (const delay of [500, MIN, 7 * MIN, 10 * MIN]) expect(simulate(delay)).toBe(1);
  });

  it("tabs that never load, or freeze after 15 minutes, don't pile up", () => {
    expect(simulate(500, 0)).toBeLessThanOrEqual(9);
    expect(simulate(500, 15 * MIN)).toBeLessThanOrEqual(9);
  });

  it("a silent tab that didn't say it closed is left alone, even when the user asks", () => {
    const s = { ...NONE, beat: NOW - 30 * MIN, opened: NOW - 60 * MIN, opens: 1 };
    const silent = { ...s, ping: NOW - RELAY_SILENT_MS + 1 };
    expect(relayStep(s, NOW, true)).toBe("ping");
    expect(relayStep(silent, NOW, true)).toBe("wait");
    expect(relayStep(silent, NOW + 1)).toBe("open");
  });

  it("a console that closed comes back soon when the user opens the panel", () => {
    const closed = NOW - 5 * MIN;
    const s = { beat: closed - 1, closed, ping: 0, opened: closed - MIN, opens: 5 };
    expect(relayStep(s, NOW)).toBe("wait");
    expect(relayStep(s, NOW, true)).toBe("ping");
    const later = NOW + RELAY_CLOSED_ASKED_MS;
    expect(relayStep({ ...s, ping: NOW }, later, true)).toBe("open");
    // Another console tab answered.
    expect(relayStep({ ...s, ping: NOW, beat: NOW + 1 }, later, true)).toBe("wait");
    expect(relayStep({ ...s, ping: NOW, opened: NOW }, later, true)).toBe("wait");
  });

  it("a fresh heartbeat, or a tab just opened, is enough", () => {
    expect(relayStep({ ...NONE, beat: NOW - RELAY_STALE_MS + 1 }, NOW, true)).toBe("wait");
    expect(relayStep({ ...NONE, opened: NOW - RELAY_LOCK_MS + 1, opens: 1 }, NOW, true)).toBe(
      "wait",
    );
  });

  it("an unanswered question from another time is asked again", () => {
    expect(relayStep({ ...NONE, ping: NOW - 60 * MIN }, NOW)).toBe("ping");
  });

  it("the pause doubles up to 6 hours", () => {
    expect([1, 2, 3, 50].map((n) => relayRetryMs(n) / MIN)).toEqual([10, 20, 40, 360]);
  });
});
