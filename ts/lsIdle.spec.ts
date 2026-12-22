import { describe, expect, it } from "vitest";
import {
  applyFleetIdle,
  filterIdleOver,
  idleFields,
  latestOfIdle,
  lsRowChangeKey,
  selectRemoteIdleRows,
  parseIdleOver,
  pickLastActive,
  rowLastActiveAt,
  rowNow,
} from "./lsIdle.ts";

const H = 3_600_000;
const D = 24 * H;

describe("parseIdleOver", () => {
  it("parses human durations", () => {
    expect(parseIdleOver("7d")).toBe(7 * D);
    expect(parseIdleOver("3h")).toBe(3 * H);
    expect(parseIdleOver("90m")).toBe(90 * 60_000);
    expect(parseIdleOver(" 30s ")).toBe(30_000);
  });
  it("reads a bare number as seconds", () => {
    expect(parseIdleOver("120")).toBe(120_000);
    expect(parseIdleOver(60)).toBe(60_000);
  });
  it("reads bare fractional seconds as seconds", () => {
    expect(parseIdleOver(".5")).toBe(500);
    expect(parseIdleOver("1.5")).toBe(1500);
  });
  it("rejects durations that round to 0 ms", () => {
    expect(parseIdleOver("0.0001")).toBeNull();
    expect(parseIdleOver("0.1ms")).toBeNull();
  });
  it("rejects junk, zero and negatives", () => {
    for (const v of ["", "soon", "0", "0s", "-5m", undefined, null])
      expect(parseIdleOver(v)).toBe(null);
  });
});

describe("pickLastActive", () => {
  it("takes the latest known time", () => {
    expect(pickLastActive(100, 300, 200)).toBe(300);
    expect(pickLastActive(100, null, 250)).toBe(250);
  });
  it("falls back to started_at when nothing is newer or known", () => {
    expect(pickLastActive(100, null, undefined)).toBe(100);
    expect(pickLastActive(100, 50)).toBe(100);
    expect(pickLastActive(100, Number.NaN)).toBe(100);
  });
});

describe("idleFields", () => {
  it("gives ISO time and whole idle seconds", () => {
    const at = Date.UTC(2030, 0, 1, 0, 0, 0);
    expect(idleFields(at, at + 3 * H + 999)).toEqual({
      last_active: "2030-01-01T00:00:00.000Z",
      idle_for_s: 3 * 3600,
    });
  });
  it("never goes negative (clock skew on a remote row)", () => {
    expect(idleFields(2000, 1000).idle_for_s).toBe(0);
  });
  it("is null for a timestamp outside the Date range", () => {
    expect(idleFields(1e18, 0)).toEqual({ last_active: null, idle_for_s: null });
  });
  it("is null when the time is unknown", () => {
    expect(idleFields(undefined, 1000)).toEqual({ last_active: null, idle_for_s: null });
  });
});

describe("filterIdleOver", () => {
  const now = 100 * D;
  const rows = [
    { pid: 1111, status: "idle", at: now - 21 * D },
    { pid: 2222, status: "active", at: now - 5 * 60_000 },
    { pid: 3333, status: "stopped", at: now - 30 * D },
    { pid: 4444, status: "idle", at: undefined as number | undefined },
    { pid: 5555, status: "idle", at: now - 7 * D },
  ];
  const pick = (minMs: number) =>
    filterIdleOver(
      rows,
      minMs,
      now,
      (r) => r.at,
      (r) => r.status === "stopped",
    ).map((r) => r.pid);

  it("keeps live agents idle at least the threshold (inclusive)", () => {
    expect(pick(7 * D)).toEqual([1111, 5555]);
  });
  it("drops stopped agents and rows with no activity time", () => {
    expect(pick(1000)).toEqual([1111, 2222, 5555]);
  });
});

describe("rowLastActiveAt", () => {
  it("combines last_active_at, last_stdin_at, and started_at", () => {
    expect(rowLastActiveAt({ started_at: 100, last_active_at: 200, last_stdin_at: 500 })).toBe(500);
    expect(rowLastActiveAt({ started_at: 100, last_active_at: 600, last_stdin_at: 500 })).toBe(600);
    expect(rowLastActiveAt({ started_at: 100, last_active_at: null, last_stdin_at: null })).toBe(
      100,
    );
    expect(rowLastActiveAt({})).toBe(null);
  });
});

describe("applyFleetIdle", () => {
  const now = 100 * D;

  it("does not select a remote row whose last_stdin_at is recent even when last_active_at is old", () => {
    const hosts = [
      {
        host: "remote-a",
        cached: false,
        records: [
          {
            pid: 101,
            status: "idle",
            started_at: now - 10 * D,
            last_active_at: now - 8 * D,
            last_stdin_at: now - 5 * 60_000,
          },
          {
            pid: 102,
            status: "idle",
            started_at: now - 10 * D,
            last_active_at: now - 8 * D,
            last_stdin_at: now - 9 * D,
          },
        ],
      },
    ];
    const { skippedCachedHosts } = applyFleetIdle(hosts, now, 7 * D);
    expect(skippedCachedHosts).toEqual([]);
    expect(hosts[0]!.records.map((r) => r.pid)).toEqual([102]);
    expect(hosts[0]!.records[0].idle_for_s).toBe(8 * 24 * 3600);
  });

  it("excludes stale cached remote hosts from --idle-over candidates and reports them", () => {
    const hosts = [
      {
        host: "local",
        cached: false,
        records: [
          { pid: 1, status: "idle", started_at: now - 10 * D, last_active_at: now - 9 * D },
        ],
      },
      {
        host: "remote-live",
        cached: false,
        records: [
          { pid: 2, status: "idle", started_at: now - 10 * D, last_active_at: now - 8 * D },
        ],
      },
      {
        host: "remote-stale",
        cached: true,
        records: [
          { pid: 3, status: "active", started_at: now - 10 * D, last_active_at: now - 8 * D },
        ],
      },
    ];
    const { skippedCachedHosts } = applyFleetIdle(hosts, now, 7 * D);
    expect(skippedCachedHosts).toEqual(["remote-stale"]);
    expect(hosts[0]!.records.map((r) => r.pid)).toEqual([1]);
    expect(hosts[1]!.records.map((r) => r.pid)).toEqual([2]);
    expect(hosts[2]!.records).toEqual([]);
  });

  it("prefers observed_at over a skewed client fetchedAt for cached rows", () => {
    // The client's fetchedAt (asOf) is 10 h ahead of the host's own clock.
    const hosts = [
      {
        host: "alpha",
        cached: true,
        asOf: 20 * H,
        records: [
          { pid: 1111, status: "idle", started_at: 0, last_active_at: 9 * H, observed_at: 10 * H },
        ],
      },
    ];
    applyFleetIdle(hosts, 100 * H, null);
    expect(hosts[0]!.records[0].idle_for_s).toBe(3600);
  });
  it("keeps same-named hosts separate (a remote alias called local)", () => {
    const hosts = [
      {
        host: "local",
        records: [{ pid: 1111, status: "idle", started_at: 0, last_active_at: 1 * H }],
      },
      {
        host: "local",
        cached: false,
        records: [{ pid: 2222, status: "idle", started_at: 0, last_active_at: 2 * H }],
      },
    ];
    applyFleetIdle(hosts, 10 * H, null);
    expect(hosts[0]!.records.map((r: any) => r.pid)).toEqual([1111]);
    expect(hosts[1]!.records.map((r: any) => r.pid)).toEqual([2222]);
  });
  it("measures a cached host's idle time at its snapshot time", () => {
    const hosts = [
      {
        host: "alpha",
        cached: true,
        asOf: 10 * H,
        records: [{ pid: 1111, status: "idle", started_at: 0, last_active_at: 9 * H }],
      },
    ];
    applyFleetIdle(hosts, 100 * H, null);
    expect(hosts[0]!.records[0].idle_for_s).toBe(3600);
  });
  it("keeps cached remote rows with idle fields when --idle-over is not set", () => {
    const hosts = [
      {
        host: "remote-stale",
        cached: true,
        records: [
          {
            pid: 3,
            status: "idle",
            started_at: now - 10 * D,
            last_active_at: now - 8 * D,
            last_stdin_at: now - 2 * H,
          },
        ],
      },
    ];
    const { skippedCachedHosts } = applyFleetIdle(hosts, now, null);
    expect(skippedCachedHosts).toEqual([]);
    expect(hosts[0]!.records.length).toBe(1);
    expect(hosts[0]!.records[0].idle_for_s).toBe(2 * 3600);
  });
});

describe("statusSnapshotFromLsRow log_mtime_ms", () => {
  it("prefers the output-only timestamp over the stdin-inclusive last_active_at", async () => {
    const { statusSnapshotFromLsRow } = await import("./subcommands.ts");
    const snap = statusSnapshotFromLsRow(
      { pid: 1111, status: "idle", started_at: 1, last_output_at: 1000, last_active_at: 9000 },
      10_000,
    );
    expect(snap.log_mtime_ms).toBe(1000);
    const legacy = statusSnapshotFromLsRow(
      { pid: 1111, status: "idle", started_at: 1, last_active_at: 9000 },
      10_000,
    );
    expect(legacy.log_mtime_ms).toBe(9000);
    const noOutput = statusSnapshotFromLsRow(
      { pid: 1111, status: "idle", started_at: 1, last_output_at: null, last_active_at: 9000 },
      10_000,
    );
    expect(noOutput.log_mtime_ms).toBeNull();
  });
});

describe("remote clock skew (observed_at)", () => {
  it("uses the server clock when present and the local clock otherwise", () => {
    expect(rowNow({ observed_at: 5000 }, 9000)).toBe(5000);
    expect(rowNow({}, 9000)).toBe(9000);
    expect(rowNow({ observed_at: null }, 9000)).toBe(9000);
  });
  it("measures idle time against the server clock, not a skewed local one", () => {
    // The local clock runs 10 h ahead; the row was 1 h idle by its own server.
    const hosts = [
      {
        host: "alpha",
        records: [
          { pid: 1111, status: "idle", started_at: 0, last_active_at: 9 * H, observed_at: 10 * H },
        ],
      },
    ];
    applyFleetIdle(hosts, 20 * H, 2 * H);
    expect(hosts[0]!.records).toEqual([]);
    const again = [
      {
        host: "alpha",
        records: [
          { pid: 1111, status: "idle", started_at: 0, last_active_at: 9 * H, observed_at: 10 * H },
        ],
      },
    ];
    applyFleetIdle(again, 20 * H, null);
    expect(again[0]!.records[0].idle_for_s).toBe(3600);
  });
});

describe("latestOfIdle", () => {
  it("keeps only the newest qualifying row under --latest, after --idle-over", () => {
    const now = 100 * H;
    const rows = [
      { pid: 3, started_at: 90 * H },
      { pid: 2, started_at: 50 * H },
      { pid: 1, started_at: 10 * H },
    ];
    const idle = filterIdleOver(
      rows,
      1 * H,
      now,
      (r) => (r.pid === 3 ? now - 10 * 60_000 : now - 5 * H),
      () => false,
    );
    expect(idle.map((r) => r.pid)).toEqual([2, 1]); // two agents qualify
    expect(latestOfIdle(idle, true)).toHaveLength(1);
    expect(latestOfIdle(idle, true)[0]!.pid).toBe(2);
    expect(latestOfIdle(idle, false)).toHaveLength(2);
    expect(latestOfIdle(idle, undefined)).toHaveLength(2);
  });
});

describe("selectRemoteIdleRows", () => {
  it("filters by idle time first, then --latest keeps one row", () => {
    const now = 100 * H;
    const rows = [
      { pid: 3, status: "active", at: now - 10 * 60_000 }, // too fresh
      { pid: 2, status: "active", at: now - 5 * H },
      { pid: 1, status: "active", at: now - 9 * H },
      { pid: 4, status: "exited", at: now - 20 * H }, // stopped never counts
    ];
    const run = (latest: boolean | undefined) =>
      selectRemoteIdleRows(rows, 3 * H, now, latest, (r) => r.at).map((r) => r.pid);
    expect(run(false)).toEqual([2, 1]);
    expect(run(true)).toEqual([2]);
    expect(run(undefined)).toEqual([2, 1]);
    // No --idle-over: untouched, --latest is not applied here.
    expect(selectRemoteIdleRows(rows, null, now, true, (r) => r.at)).toHaveLength(4);
  });
});

describe("lsRowChangeKey", () => {
  it("ignores observed_at so an unchanged poll does not re-emit an upsert", () => {
    const a = { pid: 1, status: "idle", observed_at: 1000 };
    const b = { pid: 1, status: "idle", observed_at: 2000 };
    expect(lsRowChangeKey(a)).toBe(lsRowChangeKey(b));
    expect(lsRowChangeKey({ ...b, status: "active" })).not.toBe(lsRowChangeKey(a));
    // The key is only for comparison: the row itself keeps its observed_at.
    expect(b.observed_at).toBe(2000);
  });
});
