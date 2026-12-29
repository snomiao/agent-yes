import { describe, expect, it } from "vitest";
import { RELAY_LOCK_MS, RELAY_STALE_MS, relayRetryMs, shouldOpenRelay } from "./relay.ts";

const NOW = 1_000_000_000;
const MIN = 60_000;

/** Run the page's 20 s check for `total` ms against a tab that beats as `beatAt` says. */
function simulate(total: number, beatAt: (sinceOpen: number, last: number) => boolean) {
  const s = { beat: 0, opened: 0, opens: 0 };
  for (let t = NOW; t < NOW + total; t += 1_000) {
    if (s.opened && beatAt(t - s.opened, t - s.beat)) s.beat = t;
    if ((t - NOW) % 20_000 === 0 && shouldOpenRelay(s, t)) {
      s.opened = t;
      s.opens++;
    }
  }
  return s.opens;
}

describe("shouldOpenRelay", () => {
  it("opens one when there was never a console tab", () => {
    expect(shouldOpenRelay({ beat: 0, opened: 0, opens: 0 }, NOW)).toBe(true);
  });

  it("a hidden tab whose timers run once a minute counts as open", () => {
    expect(simulate(24 * 60 * MIN, (_since, last) => last >= MIN)).toBe(1);
  });

  it("tabs that never load, or freeze after 5 minutes, don't pile up", () => {
    expect(simulate(24 * 60 * MIN, () => false)).toBeLessThanOrEqual(9);
    expect(simulate(24 * 60 * MIN, (since) => since < 5 * MIN)).toBeLessThanOrEqual(9);
  });

  it("the user opening the panel skips the long pause, not the lock or a live tab", () => {
    const s = { beat: 0, opened: NOW - RELAY_LOCK_MS, opens: 5 };
    expect(shouldOpenRelay(s, NOW)).toBe(false);
    expect(shouldOpenRelay(s, NOW, true)).toBe(true);
    expect(shouldOpenRelay({ ...s, opened: NOW - 1_000 }, NOW, true)).toBe(false);
    expect(shouldOpenRelay({ ...s, beat: NOW - RELAY_STALE_MS + 1 }, NOW, true)).toBe(false);
  });

  it("the pause doubles up to 6 hours", () => {
    expect([1, 2, 3, 50].map((n) => relayRetryMs(n) / MIN)).toEqual([10, 20, 40, 360]);
  });
});
