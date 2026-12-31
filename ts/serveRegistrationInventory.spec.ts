import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { analyzeRegistrationSnapshot, registrationCatalog } from "./serveRegistrationInventory.ts";

describe("offline serve registration inventory", () => {
  it.each([
    ["darwin-conflict", "conflict"],
    ["linux-conflict", "conflict"],
    ["win32-conflict", "conflict"],
    ["linux-single", "clear"],
    ["linux-empty", "clear"],
    ["linux-unknown", "unknown"],
  ])("replays committed synthetic fixture %s", (name, outcome) => {
    const snapshot = JSON.parse(
      readFileSync(
        new URL(`../docs/serve-registration/fixtures/${name}.json`, import.meta.url),
        "utf8",
      ),
    );
    const result = analyzeRegistrationSnapshot(snapshot);
    expect(result.outcome).toBe(outcome);
    expect(result.actions).toEqual([]);
  });
  for (const platform of ["darwin", "linux", "win32"] as const) {
    it(`${platform}: detects both runtimes without scheduling any action`, () => {
      const observations = registrationCatalog(platform).map((r) => ({
        ...r,
        state: r.backend === "pm2" ? "absent" : "present",
      }));
      const result = analyzeRegistrationSnapshot({ platform, observations });
      expect(result.outcome).toBe("conflict");
      expect(result.actions).toEqual([]);
      expect(
        analyzeRegistrationSnapshot({ platform, observations: observations.toReversed() }),
      ).toEqual(result);
    });
    it(`${platform}: one stopped registration still counts; complete absence is clear`, () => {
      const observations = registrationCatalog(platform).map((r, i) => ({
        ...r,
        state: i === 0 ? "present" : "absent",
      }));
      expect(analyzeRegistrationSnapshot({ platform, observations }).outcome).toBe("clear");
      expect(
        analyzeRegistrationSnapshot({
          platform,
          observations: observations.map((r) => ({ ...r, state: "absent" })),
        }).outcome,
      ).toBe("clear");
    });
  }
  it("does not mistake missing or failed probes for absence", () => {
    const result = analyzeRegistrationSnapshot({ platform: "linux", observations: [] });
    expect(result.outcome).toBe("unknown");
    expect(result.incomplete).toBe(true);
    expect(result.registrations).toHaveLength(4);
    expect(
      analyzeRegistrationSnapshot({
        platform: "linux",
        observations: [{ backend: "oxmgr", name: "agent-yes", state: "unknown" }],
      }),
    ).toEqual(result);
  });
  it("detects TS supervisor duplication even with unknown Rust evidence", () => {
    const result = analyzeRegistrationSnapshot({
      platform: "linux",
      observations: [
        { backend: "oxmgr", name: "agent-yes", state: "present" },
        { backend: "pm2", name: "agent-yes", state: "present" },
      ],
    });
    expect(result.outcome).toBe("conflict");
    expect(result.incomplete).toBe(true);
  });
  it.each([
    null,
    {},
    { platform: "freebsd", observations: [] },
    { platform: "darwin", observations: null },
    { platform: "darwin", observations: [null] },
    {
      platform: "darwin",
      observations: [{ backend: "oxmgr", name: "unrelated", state: "present" }],
    },
    {
      platform: "darwin",
      observations: [{ backend: "oxmgr", name: "agent-yes", state: "running" }],
    },
    {
      platform: "darwin",
      observations: Array(2).fill({ backend: "oxmgr", name: "agent-yes", state: "present" }),
    },
  ])("rejects invalid or ambiguous evidence %#", (snapshot) => {
    expect(() => analyzeRegistrationSnapshot(snapshot)).toThrow();
  });
});
