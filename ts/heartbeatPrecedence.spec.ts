import { describe, expect, it } from "vitest";
import {
  hasRawLineTypingRespond,
  matchLineTypingRespond,
  normalizeCliConfig,
  RawTypingGuard,
} from "./configShared.ts";
import {
  answeredLineRawSends,
  carryLineActed,
  currentFullScreenOwned,
  claimLineTypingMatches,
  dropStaleRaw,
  heartbeatPlan,
  retainFullScreenRaw,
  selectFullScreenSendsOwned,
  serializeTicks,
  updateFullScreenOwned,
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

describe("full-screen raw ownership, full-screen first", () => {
  it("does not re-send when a repaint moves the dialog into the bottom rows", () => {
    const fsGuard = new RawTypingGuard();
    const lineGuard = new RawTypingGuard();
    const dialog = [{ sendString: "y", raw: true }];
    // 1) Full-screen path sends the raw response for the visible dialog.
    const sent = selectFullScreenSendsOwned(fsGuard, dialog, new Set());
    expect(sent).toEqual(dialog);
    let owned = updateFullScreenOwned(new Set(), sent, dialog);
    expect([...owned]).toEqual(["y"]);
    // 2) A repaint moves the same prompt into the bottom 12 rows: the per-line path
    //    matches it, but the full-screen path owns the response.
    expect(claimLineTypingMatches(lineGuard, dialog, "Yes, proceed  y", owned)).toEqual([]);
    // Still owned across further repaints while the dialog stays visible.
    owned = updateFullScreenOwned(owned, [], dialog);
    expect(claimLineTypingMatches(lineGuard, dialog, "Yes, proceed  y", owned)).toEqual([]);
    // 3) Dialog gone: ownership is released and a fresh prompt may fire per line.
    owned = updateFullScreenOwned(owned, [], []);
    expect(claimLineTypingMatches(lineGuard, dialog, "Yes, proceed  y", owned)).toEqual(dialog);
  });
});

describe("line-sent raw response ownership across bottom -> up -> bottom", () => {
  it("does not send the raw key again when the prompt moves up and back down", () => {
    const lineGuard = new RawTypingGuard();
    const dialog = [{ sendString: "y", raw: true }];
    const line = "Yes, proceed  y";
    // 1) Prompt on the bottom rows: the per-line path answers it; the full-screen rule
    //    also matches the visible screen, so ownership is recorded.
    expect(claimLineTypingMatches(lineGuard, dialog, line, new Set())).toEqual(dialog);
    let owned = updateFullScreenOwned(new Set(), [], dialog, new Set(["y"]));
    expect([...owned]).toEqual(["y"]);
    // 2) Prompt scrolls above the bottom 12 rows (full-screen match persists, no line match).
    lineGuard.retain(new Set());
    owned = updateFullScreenOwned(owned, [], dialog, new Set());
    expect([...owned]).toEqual(["y"]);
    // 3) Prompt moves back down: still owned, so no second raw send.
    expect(claimLineTypingMatches(lineGuard, dialog, line, owned)).toEqual([]);
  });

  it("does not own a line-sent response the full screen no longer shows", () => {
    const owned = updateFullScreenOwned(new Set(), [], [], new Set(["y"]));
    expect([...owned]).toEqual([]);
  });
});

describe("dispatch single-flight leaves monitoring running", () => {
  it("keeps monitoring every tick while an earlier dispatch is still awaiting", async () => {
    let monitored = 0;
    let dispatched = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const dispatch = serializeTicks(async () => {
      dispatched++;
      await gate; // e.g. sendEnter's ~400 ms wait
    });
    const tick = async () => {
      monitored++; // menu / queue / auto-retry monitoring: never serialized
      await dispatch();
    };
    const first = tick();
    await tick();
    await tick();
    expect(monitored).toBe(3);
    expect(dispatched).toBe(1);
    release();
    await first;
    await tick();
    expect(dispatched).toBe(2);
  });
});

describe("answeredLineRawSends", () => {
  const rule = [{ sendString: "y", raw: true }];
  it("counts nothing while auto-response is off, so re-enabling still answers the prompt", () => {
    const line = new RawTypingGuard();
    const full = new RawTypingGuard();
    expect(answeredLineRawSends(rule, false, new Set())).toEqual([]);
    // Nothing was claimed or owned while disabled: after re-enabling, the stationary
    // prompt is answered by the line path...
    expect(answeredLineRawSends(rule, true, new Set())).toEqual(["y"]);
    expect(claimLineTypingMatches(line, rule, "Allow? (y/n)")).toEqual(rule);
    // ...and the full-screen path (owning nothing yet) defers only now.
    expect(selectFullScreenSendsOwned(full, rule, new Set(["y"]))).toEqual([]);
  });
  it("skips responses the full-screen path already owns", () => {
    expect(answeredLineRawSends(rule, true, new Set(["y"]))).toEqual([]);
  });
});

describe("currentFullScreenOwned", () => {
  const rule = [{ sendString: "y", raw: true }];
  it("drops ownership of a dialog that left the screen before the line claim", () => {
    const line = new RawTypingGuard();
    const owned = new Set(["y"]);
    // Dialog still visible: the line path stays suppressed.
    const still = currentFullScreenOwned(owned, rule);
    expect(claimLineTypingMatches(line, rule, "Allow? (y/n)", still)).toEqual([]);
    // Dialog gone, replaced by a different bottom-line prompt with the same response.
    const gone = currentFullScreenOwned(owned, []);
    expect(claimLineTypingMatches(line, rule, "Run it? (y/n)", gone)).toEqual(rule);
  });
});

describe("raw per-line rules over all visible rows", () => {
  const cfg = normalizeCliConfig({
    typingRespond: { k: [{ pattern: "^Press any key$", raw: true }] },
  });
  it("matches a short raw prompt on row 2 of a 24-row screen, which tail(12) misses", () => {
    expect(hasRawLineTypingRespond(cfg.typingRespond)).toBe(true);
    const rows = Array.from({ length: 24 }, (_, i) => (i === 1 ? "Press any key" : ""));
    const rawHits = (rs: string[]) =>
      rs.filter((r) => r.trim()).flatMap((r) => matchLineTypingRespond(cfg.typingRespond, r));
    expect(rawHits(rows.slice(-12))).toEqual([]); // the old bottom-12 view
    expect(rawHits(rows)).toEqual([{ sendString: "k", raw: true }]);
    // Duplicate suppression still holds across repeated evaluations of the same row.
    const guard = new RawTypingGuard();
    const hit = rawHits(rows);
    expect(claimLineTypingMatches(guard, hit, "Press any key")).toEqual(hit);
    expect(claimLineTypingMatches(guard, hit, "Press any key")).toEqual([]);
  });
  it("a plain per-line rule does not enable the visible-row pass", () => {
    const plain = normalizeCliConfig({ typingRespond: { y: [{ pattern: "Continue?" }] } });
    expect(hasRawLineTypingRespond(plain.typingRespond)).toBe(false);
  });
});

describe("dropStaleRaw", () => {
  it("never sends a raw match from a snapshot an awaited Enter may have replaced", () => {
    const matches = [
      { sendString: "k", raw: true },
      { sendString: "n", raw: false },
    ];
    expect(dropStaleRaw(matches, false)).toEqual({ send: matches, skippedRaw: false });
    expect(dropStaleRaw(matches, true)).toEqual({
      send: [{ sendString: "n", raw: false }],
      skippedRaw: true,
    });
    expect(dropStaleRaw([{ sendString: "n", raw: false }], true).skippedRaw).toBe(false);
  });
});

describe("heartbeatPlan", () => {
  it("re-checks raw rules alone on an unchanged screen, never replaying the line actions", () => {
    expect(
      heartbeatPlan({ renderedChanged: false, visibleAnyChanged: false, pendingRawRecheck: false }),
    ).toEqual({ run: false, rawOnly: false });
    expect(
      heartbeatPlan({ renderedChanged: false, visibleAnyChanged: false, pendingRawRecheck: true }),
    ).toEqual({ run: true, rawOnly: true });
    // A changed screen is a normal full evaluation, pending or not.
    expect(
      heartbeatPlan({ renderedChanged: true, visibleAnyChanged: false, pendingRawRecheck: true }),
    ).toEqual({ run: true, rawOnly: false });
  });

  it("fires an awaited enter once and the raw match once the snapshot settles, with no loop", () => {
    // A screen showing both an `enter` prompt and a raw prompt, unchanged across ticks.
    const fired: string[] = [];
    let pendingRawRecheck = false;
    let lastScreen = "";
    const screen = "enter-prompt\nraw-prompt";
    const tick = () => {
      const changed = screen !== lastScreen;
      const plan = heartbeatPlan({
        renderedChanged: changed,
        visibleAnyChanged: false,
        pendingRawRecheck,
      });
      if (!plan.run) return;
      lastScreen = screen;
      pendingRawRecheck = false;
      let snapshotStale = false;
      if (!plan.rawOnly) {
        fired.push("enter"); // the awaited line action
        snapshotStale = true;
      }
      const { send, skippedRaw } = dropStaleRaw([{ sendString: "k", raw: true }], snapshotStale);
      if (skippedRaw) pendingRawRecheck = true; // keep the snapshot; re-check raw only
      for (const m of send) fired.push(`raw:${m.sendString}`);
    };
    for (let i = 0; i < 10; i++) tick();
    expect(fired).toEqual(["enter", "raw:k"]);
  });
});
