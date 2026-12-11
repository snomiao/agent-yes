import { describe, expect, it } from "vitest";
import { filterIdleOver, idleFields, parseIdleOver, pickLastActive } from "./lsIdle.ts";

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
