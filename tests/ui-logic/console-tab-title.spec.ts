// Targeted unit tests for the console tab-title overall status and
// low-frequency attention blink controller in lab/ui/console-logic.js
// and their wiring in lab/ui/index.html. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  docTitle,
  fleetStatusSummary,
  isAttentionFleetKind,
  consoleDocTitle,
  createTabTitleController,
} from "../../lab/ui/console-logic.js";

const agent = (overrides: Record<string, unknown> = {}) => ({
  _key: "local#1111",
  _src: "local",
  pid: 1111,
  status: "idle",
  title: "Private Agent Title",
  note: "Private Operator Note",
  prompt: "Private Prompt Body",
  ...overrides,
});

describe("fleetStatusSummary", () => {
  it("never presents disconnected, stale, connecting, cached, or browser-offline states as live success", () => {
    expect(
      fleetStatusSummary([agent({ status: "idle" })], {
        sourceCount: 1,
        liveCount: 0,
        connecting: false,
      }),
    ).toMatchObject({ kind: "offline", label: "! offline", degraded: true });

    expect(
      fleetStatusSummary([agent({ status: "active" })], {
        sourceCount: 1,
        liveCount: 1,
        reliableLiveCount: 0,
        staleCount: 1,
      }),
    ).toMatchObject({ kind: "offline", label: "! offline", degraded: true });

    expect(
      fleetStatusSummary([], {
        sourceCount: 1,
        liveCount: 1,
        reliableLiveCount: 0,
        connectingCount: 1,
        connecting: true,
      }),
    ).toMatchObject({ kind: "connecting", label: "… connecting", degraded: true });

    expect(
      fleetStatusSummary([agent({ status: "idle", _cached: true })], {
        sourceCount: 1,
        liveCount: 1,
        reliableLiveCount: 0,
        cachedCount: 1,
      }),
    ).toMatchObject({ kind: "cached", label: "~ cached", degraded: true });

    expect(
      fleetStatusSummary([agent({ status: "idle" })], {
        sourceCount: 1,
        liveCount: 1,
        reliableLiveCount: 1,
        browserOffline: true,
      }),
    ).toMatchObject({ kind: "offline", label: "! offline", degraded: true });
  });

  it("ignores entries from cached or stale sources when mixed with a reliably live source", () => {
    const mixed = fleetStatusSummary(
      [
        agent({ _key: "room-a#1", _src: "room-a", status: "idle" }),
        agent({ _key: "room-b#2", _src: "room-b", status: "active" }),
      ],
      {
        sourceCount: 2,
        liveCount: 2,
        reliableLiveCount: 1,
        staleCount: 1,
        reliableSourceIds: new Set(["room-a"]),
      },
    );
    expect(mixed).toMatchObject({ kind: "idle", label: "○ 1 idle · partial", degraded: true });
    expect(mixed.counts.active).toBe(0);
    expect(mixed.counts.idle).toBe(1);
  });

  it("treats unknown or unreliable agent statuses explicitly rather than as idle or success", () => {
    const unknownOnly = fleetStatusSummary(
      [agent({ status: "unknown" }), agent({ status: "idle", status_reliable: false })],
      { sourceCount: 1, liveCount: 1, reliableLiveCount: 1 },
    );
    expect(unknownOnly).toMatchObject({ kind: "unknown", label: "? unknown", degraded: true });
    expect(unknownOnly.counts.unknown).toBe(2);
  });

  it("labels idle explicitly as idle and never as done/ok/success", () => {
    const summary = fleetStatusSummary(
      [agent({ pid: 1, status: "idle" }), agent({ pid: 2, status: "idle" })],
      { sourceCount: 1, liveCount: 1, reliableLiveCount: 1 },
    );
    expect(summary).toMatchObject({ kind: "idle", label: "○ 2 idle", degraded: false });
    expect(summary.label.toLowerCase()).not.toMatch(/done|ok|success|✓|✔/);
  });

  it("ranks needs_input > stuck > active > unknown > idle > empty and marks partial/cached/syncing", () => {
    const live = { sourceCount: 1, liveCount: 1, reliableLiveCount: 1 };
    expect(
      fleetStatusSummary(
        [agent({ status: "active" }), agent({ status: "stuck" }), agent({ status: "needs_input" })],
        live,
      ).label,
    ).toBe("⌨ 1 input");

    expect(
      fleetStatusSummary([agent({ status: "active" }), agent({ status: "stuck" })], live).label,
    ).toBe("⚠ 1 stuck");

    expect(
      fleetStatusSummary([agent({ status: "running" }), agent({ status: "idle" })], live).label,
    ).toBe("● 1 active");

    expect(fleetStatusSummary([agent({ status: "exited" })], live)).toMatchObject({
      kind: "empty",
      label: "0 agents",
      degraded: false,
    });

    expect(
      fleetStatusSummary([agent({ status: "idle" })], {
        sourceCount: 2,
        liveCount: 1,
        reliableLiveCount: 1,
        offlineCount: 1,
      }),
    ).toMatchObject({ kind: "idle", label: "○ 1 idle · partial", degraded: true });

    expect(
      fleetStatusSummary([agent({ status: "active" })], {
        sourceCount: 2,
        liveCount: 2,
        reliableLiveCount: 1,
        cachedCount: 1,
      }),
    ).toMatchObject({ kind: "active", label: "● 1 active · cached", degraded: true });

    expect(
      fleetStatusSummary([agent({ status: "idle" })], {
        sourceCount: 2,
        liveCount: 1,
        reliableLiveCount: 1,
        connectingCount: 1,
      }),
    ).toMatchObject({ kind: "idle", label: "○ 1 idle · syncing", degraded: true });
  });
});

describe("consoleDocTitle & isAttentionFleetKind", () => {
  it("renders minimal static aggregate status only — never agent titles, notes, paths, or prompts", () => {
    const idleFleet = fleetStatusSummary([agent({ status: "idle" })], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 1,
    });
    const title = consoleDocTitle({ fleet: idleFleet });
    expect(title).toBe("○ 1 idle · agent-yes");
    expect(title).not.toContain("Private Agent Title");
    expect(title).not.toContain("Private Operator Note");
    expect(title).not.toContain("Private Prompt Body");

    const offlineFleet = fleetStatusSummary([], { sourceCount: 1, liveCount: 0 });
    expect(consoleDocTitle({ fleet: offlineFleet })).toBe("! offline · agent-yes");
    // Non-attention states never alter on blinkPhase === 1.
    expect(consoleDocTitle({ fleet: offlineFleet, blinkPhase: 1 })).toBe("! offline · agent-yes");
    expect(consoleDocTitle({ fleet: idleFleet, blinkPhase: 1 })).toBe("○ 1 idle · agent-yes");

    const cachedFleet = fleetStatusSummary([], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 0,
      cachedCount: 1,
    });
    expect(consoleDocTitle({ fleet: cachedFleet, blinkPhase: 1 })).toBe("~ cached · agent-yes");

    const noFleet = fleetStatusSummary([], { sourceCount: 0, liveCount: 0 });
    expect(consoleDocTitle({ fleet: noFleet })).toBe("agent-yes · console");
    expect(docTitle("Refactor router", "active")).toBe("● Refactor router - agent-yes");
  });

  it("identifies only needs_input and stuck as attention states and formats blink frames cleanly", () => {
    expect(isAttentionFleetKind("needs_input")).toBe(true);
    expect(isAttentionFleetKind("stuck")).toBe(true);
    for (const k of [
      "active",
      "idle",
      "empty",
      "offline",
      "connecting",
      "cached",
      "unknown",
      "none",
    ]) {
      expect(isAttentionFleetKind(k)).toBe(false);
    }

    const inputFleet = fleetStatusSummary([agent({ status: "needs_input" })], {
      sourceCount: 2,
      liveCount: 1,
      reliableLiveCount: 1,
      offlineCount: 1,
    });
    expect(consoleDocTitle({ fleet: inputFleet, blinkPhase: 0 })).toBe(
      "⌨ 1 input · partial · agent-yes",
    );
    expect(consoleDocTitle({ fleet: inputFleet, blinkPhase: 1 })).toBe(
      "[1 input · partial] · agent-yes",
    );

    const stuckFleet = fleetStatusSummary([agent({ status: "stuck" })], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 1,
    });
    expect(consoleDocTitle({ fleet: stuckFleet, blinkPhase: 0 })).toBe("⚠ 1 stuck · agent-yes");
    expect(consoleDocTitle({ fleet: stuckFleet, blinkPhase: 1 })).toBe("[1 stuck] · agent-yes");
  });
});

describe("createTabTitleController", () => {
  function makeTimerHarness() {
    let nextId = 1;
    let activeId: number | null = null;
    let activeCb: (() => void) | null = null;
    let createCount = 0;
    let clearCount = 0;
    const setTimer = (cb: () => void, _ms: number) => {
      createCount++;
      activeId = nextId++;
      activeCb = cb;
      return activeId;
    };
    const clearTimer = (id: number) => {
      clearCount++;
      if (id === activeId) {
        activeId = null;
        activeCb = null;
      }
    };
    const tick = () => {
      if (activeCb) activeCb();
    };
    return {
      setTimer,
      clearTimer,
      tick,
      get createCount() {
        return createCount;
      },
      get clearCount() {
        return clearCount;
      },
    };
  }

  it("blinks at low frequency ONLY when hidden in needs_input/stuck and stops on focus, recovery, or opt-out", () => {
    const titles: string[] = [];
    const timers = makeTimerHarness();
    const ctrl = createTabTitleController({
      setTitle: (t) => titles.push(t),
      intervalMs: 1200,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    const inputFleet = fleetStatusSummary([agent({ status: "needs_input" })], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 1,
    });
    const idleFleet = fleetStatusSummary([agent({ status: "idle" })], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 1,
    });
    const offlineFleet = fleetStatusSummary([], { sourceCount: 1, liveCount: 0 });

    // Visible tab stays static even on needs_input.
    ctrl.update({ fleet: inputFleet, hidden: false, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    expect(timers.createCount).toBe(0);
    expect(titles.at(-1)).toBe("⌨ 1 input · agent-yes");

    // Backgrounding starts a single timer and alternates cleanly.
    ctrl.update({ fleet: inputFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(true);
    expect(timers.createCount).toBe(1);
    timers.tick();
    expect(titles.at(-1)).toBe("[1 input] · agent-yes");
    timers.tick();
    expect(titles.at(-1)).toBe("⌨ 1 input · agent-yes");

    // Repeated polls while already blinking do not leak/reset timers.
    ctrl.update({ fleet: inputFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(timers.createCount).toBe(1);

    // Returning focus stops blinking and snaps back to static phase 0.
    timers.tick();
    expect(titles.at(-1)).toBe("[1 input] · agent-yes");
    ctrl.update({ fleet: inputFleet, hidden: false, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    expect(titles.at(-1)).toBe("⌨ 1 input · agent-yes");

    // Reduced motion and user opt-out keep background tabs static.
    ctrl.update({ fleet: inputFleet, hidden: true, reducedMotion: true, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    ctrl.update({ fleet: inputFleet, hidden: true, reducedMotion: false, enabled: false });
    expect(ctrl.isBlinking()).toBe(false);

    // Idle and offline never blink even when hidden.
    ctrl.update({ fleet: idleFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    expect(titles.at(-1)).toBe("○ 1 idle · agent-yes");

    ctrl.update({ fleet: offlineFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    expect(titles.at(-1)).toBe("! offline · agent-yes");

    // Transition from blinking stuck -> offline immediately halts the timer.
    const stuckFleet = fleetStatusSummary([agent({ status: "stuck" })], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 1,
    });
    ctrl.update({ fleet: stuckFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(true);
    ctrl.update({ fleet: offlineFleet, hidden: true, reducedMotion: false, enabled: true });
    expect(ctrl.isBlinking()).toBe(false);
    expect(titles.at(-1)).toBe("! offline · agent-yes");

    ctrl.dispose();
    expect(ctrl.isBlinking()).toBe(false);
  });
});

describe("console index.html tab-title wiring", () => {
  it("wires aggregate-only tab title, reduced-motion guard, visibility stop, and settings toggle", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../../lab/ui/index.html"), "utf8");
    expect(html).toContain('id="tabblinkbtn"');
    expect(html).toContain("fleetStatusSummary");
    expect(html).toContain("createTabTitleController");
    expect(html).toContain("currentFleetSummary");
    expect(html).toContain("reliableSourceIds");
    expect(html).toContain("prefers-reduced-motion: reduce");
    expect(html).toContain("tabTitleController.update(");
    expect(html).toContain("for (const r of chRooms.values())");
  });
});
