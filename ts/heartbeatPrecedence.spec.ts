import { describe, expect, it } from "vitest";
import { RawTypingGuard } from "./configShared.ts";
import { carryLineActed, claimLineTypingMatches } from "./heartbeatPrecedence.ts";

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
