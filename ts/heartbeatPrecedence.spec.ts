import { describe, expect, it } from "vitest";
import { RawTypingGuard } from "./configShared.ts";
import {
  carryLineActed,
  claimLineTypingMatches,
  retainFullScreenRaw,
  selectFullScreenSendsOwned,
  serializeTicks,
} from "./heartbeatPrecedence.ts";

describe("claimLineTypingMatches", () => {
  it("returns nothing once a raw line match was already sent, so it is not a line action", () => {
    const guard = new RawTypingGuard();
    const hit = [{ sendString: "y", raw: true }];
    expect(claimLineTypingMatches(guard, hit, "Allow? (y/n)")).toEqual(hit);
    // Same stationary line on the next heartbeat: suppressed, nothing left to act on.
    expect(claimLineTypingMatches(guard, hit, "Allow? (y/n)")).toEqual([]);
  });

  it("keeps non-raw matches on every call", () => {
    const guard = new RawTypingGuard();
    const plain = [{ sendString: "n", raw: false }];
    expect(claimLineTypingMatches(guard, plain, "line")).toEqual(plain);
    expect(claimLineTypingMatches(guard, plain, "line")).toEqual(plain);
  });
});

describe("carryLineActed", () => {
  it("recomputes when the bottom rows changed", () => {
    expect(carryLineActed(true, false, true)).toBe(false);
    expect(carryLineActed(true, true, false)).toBe(true);
  });

  it("carries the previous verdict across an upper-screen-only repaint", () => {
    expect(carryLineActed(false, false, true)).toBe(true);
    expect(carryLineActed(false, false, false)).toBe(false);
  });
});

describe("line action published before awaiting", () => {
  it("an upper-screen repaint tick during sendEnter still sees the line action", async () => {
    let lastLineAutoActed = false;
    let release!: () => void;
    const sendEnter = new Promise<void>((r) => (release = r));
    // Tick 1: bottom rows changed and an `enter` rule matched. Publish, then await.
    const tick1 = (async () => {
      lastLineAutoActed = true; // published synchronously, as in the heartbeat
      await sendEnter;
    })();
    // Tick 2 (100 ms later, still inside sendEnter): only the upper screen repainted.
    const tick2Acted = carryLineActed(false, false, lastLineAutoActed);
    expect(tick2Acted).toBe(true); // the full-screen rule must be suppressed
    release();
    await tick1;
  });
});

describe("serializeTicks", () => {
  it("drops a tick that starts while the previous one is awaiting", async () => {
    let release!: () => void;
    let runs = 0;
    const tick = serializeTicks(async () => {
      runs++;
      await new Promise<void>((r) => (release = r));
    });
    const first = tick();
    await tick(); // overlapping: dropped, returns at once
    expect(runs).toBe(1);
    release();
    await first;
    const second = tick(); // free again
    expect(runs).toBe(2);
    release();
    await second;
  });

  it("frees the slot even when a tick throws", async () => {
    let runs = 0;
    const tick = serializeTicks(async () => {
      runs++;
      throw new Error("boom");
    });
    await expect(tick()).rejects.toThrow("boom");
    await expect(tick()).rejects.toThrow("boom");
    expect(runs).toBe(2);
  });
});

describe("raw line + raw full-screen overlap", () => {
  const rule = [{ sendString: "y", raw: true }];

  it("sends once via the line path; a later repaint never re-sends via full-screen", () => {
    const line = new RawTypingGuard();
    const full = new RawTypingGuard();
    // Tick 1: the line path claims and sends; the full-screen path defers to it.
    expect(claimLineTypingMatches(line, rule, "Allow? (y/n)")).toEqual(rule);
    const owned = new Set(["y"]);
    expect(selectFullScreenSendsOwned(full, rule, owned)).toEqual([]);
    // Tick 2: another bottom row changed; the line path is suppressed (stationary
    // prompt) yet still active, and the dialog is still in the full screen.
    expect(claimLineTypingMatches(line, rule, "Allow? (y/n)")).toEqual([]);
    expect(selectFullScreenSendsOwned(full, rule, owned)).toEqual([]);
  });

  it("keeps the claim while a line action blocks full-screen, then re-arms after the dialog leaves", () => {
    const full = new RawTypingGuard();
    const owned = new Set(["y"]);
    retainFullScreenRaw(full, rule, owned); // line acted; full-screen only retains
    expect(selectFullScreenSendsOwned(full, rule, owned)).toEqual([]);
    expect(selectFullScreenSendsOwned(full, [], new Set())).toEqual([]); // dialog gone
    expect(selectFullScreenSendsOwned(full, rule, new Set())).toEqual(rule); // reappears
  });
});
