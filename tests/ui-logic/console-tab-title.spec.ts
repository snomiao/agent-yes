// Targeted unit tests for the static overall console tab-title status in
// lab/ui/console-logic.js and its wiring in lab/ui/index.html. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { docTitle, fleetStatusSummary, consoleDocTitle } from "../../lab/ui/console-logic.js";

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

    // SSE drop / WebRTC transient disconnect (live=true but stale=true) must read offline, never live.
    expect(
      fleetStatusSummary([agent({ status: "active" })], {
        sourceCount: 1,
        liveCount: 1,
        reliableLiveCount: 0,
        staleCount: 1,
      }),
    ).toMatchObject({ kind: "offline", label: "! offline", degraded: true });

    // Connected transport awaiting its first snapshot must read connecting, never "0 agents".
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
    // Stale room-b's old "active" entry must not be counted as live; partial outage is marked.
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

describe("consoleDocTitle", () => {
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

    const cachedFleet = fleetStatusSummary([], {
      sourceCount: 1,
      liveCount: 1,
      reliableLiveCount: 0,
      cachedCount: 1,
    });
    expect(consoleDocTitle({ fleet: cachedFleet })).toBe("~ cached · agent-yes");

    const noFleet = fleetStatusSummary([], { sourceCount: 0, liveCount: 0 });
    expect(consoleDocTitle({ fleet: noFleet })).toBe("agent-yes · console");
    // Existing docTitle helper remains backwards-compatible.
    expect(docTitle("Refactor router", "active")).toBe("● Refactor router - agent-yes");
  });
});

describe("console index.html tab-title wiring", () => {
  it("computes static aggregate-only tab title from reliably live sources and updates on disconnect", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../../lab/ui/index.html"), "utf8");
    expect(html).toContain("fleetStatusSummary");
    expect(html).toContain("consoleDocTitle");
    expect(html).toContain("currentFleetSummary");
    expect(html).toContain("reliableSourceIds");
    expect(html).toContain("document.title = consoleDocTitle({ fleet: currentFleetSummary() })");
    // Ensure multi-room Codehost offline detection iterates every chRoom individually.
    expect(html).toContain("for (const r of chRooms.values())");
  });
});
