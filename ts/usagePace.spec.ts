import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  claimUsagePace,
  DEFAULT_PACE,
  paceDecision,
  publishUsagePace,
  readActiveUsagePace,
  readPacePolicy,
  setPacePolicy,
  usageRetryAllowed,
  validatePolicy,
  waitForUsagePace,
} from "./usagePace.ts";
import { ingestUsage, collectUsage, type UsageSnapshot } from "./usageStore.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ADAPTIVE_PACE = { ...DEFAULT_PACE, mode: "adaptive" as const };

const snapshot = (at: number, pct: number, reset: number | null): UsageSnapshot => ({
  version: 1,
  provider: "codex",
  scope: "test",
  sessionId: "a",
  source: "test",
  observedAt: at,
  collectedAt: at,
  tokens: null,
  costUsd: null,
  partial: false,
  quotas: [{ name: "primary", usedPercent: pct, resetsAt: reset, observedAt: at }],
});
describe("workspace admission pacing", () => {
  test("fresh near-limit usage delays new admissions", () => {
    expect(paceDecision(ADAPTIVE_PACE, [snapshot(100000, 95, 200000)], 100000, 99000).waitMs).toBe(
      59000,
    );
    expect(paceDecision(ADAPTIVE_PACE, [snapshot(100000, 79, 200000)], 100000, 99000).waitMs).toBe(
      0,
    );
  });
  test("exhaustion waits for reset, but stale/expired data cannot wedge the workspace", () => {
    expect(paceDecision(ADAPTIVE_PACE, [snapshot(100000, 100, 200000)], 100000, 0).waitMs).toBe(
      100000,
    );
    expect(paceDecision(ADAPTIVE_PACE, [snapshot(100000, 100, 200000)], 200001, 0).waitMs).toBe(0);
    expect(paceDecision(ADAPTIVE_PACE, [snapshot(100000, 100, 900000)], 500001, 0).waitMs).toBe(0);
  });
  test("newest window replaces an older exhausted observation", () => {
    expect(
      paceDecision(
        ADAPTIVE_PACE,
        [snapshot(100000, 100, 900000), snapshot(101000, 10, 900000)],
        102000,
        0,
      ).waitMs,
    ).toBe(0);
  });
  test("manual intervals work with unknown quota; off allows immediate work", () => {
    expect(
      paceDecision({ ...DEFAULT_PACE, mode: "manual", minIntervalMs: 1000 }, [], 10000, 9500)
        .waitMs,
    ).toBe(500);
    expect(
      paceDecision({ ...DEFAULT_PACE, mode: "off" }, [snapshot(10000, 100, 900000)], 10000, 9999)
        .waitMs,
    ).toBe(0);
  });
  test("concurrent admissions share a provider reservation but workspaces stay independent", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-"));
    try {
      await setPacePolicy(cwd, {
        ...DEFAULT_PACE,
        mode: "manual",
        minIntervalMs: 1000,
      });
      const claims = await Promise.all([
        claimUsagePace(cwd, "codex", 10000),
        claimUsagePace(cwd, "codex", 10000),
      ]);
      expect(claims.map((c) => c.waitMs).sort((a, b) => a - b)).toEqual([0, 1000]);
      expect((await claimUsagePace(cwd, "claude", 10000)).waitMs).toBe(0);
      expect((await claimUsagePace(path.join(cwd, "other"), "codex", 10000)).waitMs).toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("validates policy bounds and rejects corrupt policy files", async () => {
    expect(() => validatePolicy(null)).toThrow("Invalid usage pacing policy");
    expect(() => validatePolicy({ mode: "bogus", minIntervalMs: 0, staleMs: 60_000 })).toThrow(
      "Invalid usage pacing policy",
    );
    expect(() => validatePolicy({ mode: "manual", minIntervalMs: -1, staleMs: 60_000 })).toThrow(
      "Invalid usage pacing policy",
    );
    expect(() => validatePolicy({ mode: "manual", minIntervalMs: 0, staleMs: 500 })).toThrow(
      "Invalid usage pacing policy",
    );

    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-policy-"));
    try {
      expect(await readPacePolicy(cwd)).toEqual(DEFAULT_PACE);
      await mkdir(path.join(cwd, ".agent-yes/usage"), { recursive: true });
      await writeFile(path.join(cwd, ".agent-yes/usage/policy.json"), "{bad");
      await expect(readPacePolicy(cwd)).rejects.toThrow();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("publishes runtime pace files and enforces usageRetryAllowed", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-runtime-"));
    try {
      expect(usageRetryAllowed(cwd, "bash", 0)).toBe(true);
      expect(usageRetryAllowed(cwd, "codex", 0)).toBe(true);

      await setPacePolicy(cwd, { mode: "adaptive", minIntervalMs: 2000, staleMs: 300_000 });
      await ingestUsage(cwd, "codex", {
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 100, resets_at: Math.floor((Date.now() + 60_000) / 1000) },
          },
        },
      });
      await publishUsagePace(cwd);

      const now = Date.now();
      expect(usageRetryAllowed(cwd, "codex", 5000, now)).toBe(false);
      expect(usageRetryAllowed(cwd, "codex", 5000, now + 120_000)).toBe(true);

      await setPacePolicy(cwd, { mode: "manual", minIntervalMs: 2000, staleMs: 300_000 });
      await publishUsagePace(cwd);
      const afterManual = Date.now();
      expect(usageRetryAllowed(cwd, "codex", 500, afterManual)).toBe(false);
      expect(usageRetryAllowed(cwd, "codex", 2500, afterManual)).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("waitForUsagePace skips unsupported CLIs, detects dead targets, and waits out intervals", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-wait-"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await waitForUsagePace(cwd, "bash");
      await expect(waitForUsagePace(cwd, "codex", () => false)).rejects.toThrow(
        "Target exited while waiting for usage pacing",
      );
      // Wide enough that the gap between the two claims (file I/O on a loaded
      // runner) can't outlast it; 60 ms flaked under the full suite on Windows.
      await setPacePolicy(cwd, { mode: "manual", minIntervalMs: 1_000, staleMs: 60_000 });
      expect((await claimUsagePace(cwd, "codex")).waitMs).toBe(0);
      await waitForUsagePace(cwd, "codex", () => true);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("usage pace:"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("leaves empty workspaces untouched and avoids mkdir on non-existent cwds", async () => {
    const { existsSync } = await import("node:fs");
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-empty-"));
    const home = path.join(cwd, "home");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", path.join(cwd, "codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(cwd, "claude"));
    vi.stubEnv("GEMINI_CLI_HOME", path.join(cwd, "gemini"));
    try {
      expect(await collectUsage(cwd, home)).toEqual([]);
      await publishUsagePace(cwd);
      expect(await claimUsagePace(cwd, "claude")).toEqual({
        waitMs: 0,
        reason: "no pacing active",
      });
      expect(existsSync(path.join(cwd, ".agent-yes", "usage"))).toBe(false);
      expect(await claimUsagePace(path.join(cwd, "missing", "nested"), "claude")).toEqual({
        waitMs: 0,
        reason: "no pacing active",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("defaults to off and never blocks codex startup even with a fresh 100% quota snapshot", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-default-off-"));
    try {
      expect(DEFAULT_PACE.mode).toBe("off");
      expect(paceDecision(DEFAULT_PACE, [snapshot(100000, 100, 900000)], 100000, 0).waitMs).toBe(0);
      await ingestUsage(cwd, "codex", {
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 100, resets_at: Math.floor((Date.now() + 60_000) / 1000) },
          },
        },
      });
      await publishUsagePace(cwd);
      expect(usageRetryAllowed(cwd, "codex", 0)).toBe(true);
      await waitForUsagePace(cwd, "codex");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("readActiveUsagePace returns remaining wait only when validUntil and notBefore are in the future", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ay-pace-active-"));
    try {
      const now = 1_700_000_000_000;
      expect(readActiveUsagePace("", "codex", now)).toBeNull();
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();
      expect(readActiveUsagePace(cwd, "bash", now)).toBeNull();

      const usagePath = path.join(cwd, ".agent-yes", "usage");
      await mkdir(usagePath, { recursive: true });
      const file = path.join(usagePath, "runtime-codex.json");

      // Active hold: validUntil > now && notBefore > now
      await writeFile(
        file,
        JSON.stringify({ validUntil: now + 60_000, notBefore: now + 42_000, minIntervalMs: 5000 }),
      );
      expect(readActiveUsagePace(cwd, "codex", now)).toEqual({
        waitMs: 42_000,
        notBefore: now + 42_000,
      });

      // Default `now` parameter (Date.now()) works for a live hold
      const liveNow = Date.now();
      await writeFile(
        file,
        JSON.stringify({
          validUntil: liveNow + 60_000,
          notBefore: liveNow + 30_000,
          minIntervalMs: 5000,
        }),
      );
      const liveHold = readActiveUsagePace(cwd, "codex");
      expect(liveHold).not.toBeNull();
      expect(liveHold!.waitMs).toBeGreaterThan(0);

      // JSON null payload
      await writeFile(file, "null");
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();

      // Missing / non-finite validUntil
      await writeFile(file, JSON.stringify({ notBefore: now + 42_000, minIntervalMs: 5000 }));
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();

      // Missing / non-finite notBefore
      await writeFile(file, JSON.stringify({ validUntil: now + 60_000, minIntervalMs: 5000 }));
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();

      // Expired validUntil -> inactive
      await writeFile(
        file,
        JSON.stringify({ validUntil: now - 1, notBefore: now + 42_000, minIntervalMs: 5000 }),
      );
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();

      // Elapsed notBefore -> inactive
      await writeFile(
        file,
        JSON.stringify({ validUntil: now + 60_000, notBefore: now - 1, minIntervalMs: 5000 }),
      );
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();

      // Corrupt JSON -> never throws
      await writeFile(file, "{bad");
      expect(readActiveUsagePace(cwd, "codex", now)).toBeNull();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
