import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { getPriority } from "node:os";
import { agentNiceValue, niceCommand } from "./agentNice.ts";

describe("agentNice.agentNiceValue", () => {
  it("defaults to 5 when unset or empty", () => {
    expect(agentNiceValue({})).toBe(5);
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "" })).toBe(5);
  });

  it("honors a valid positive value", () => {
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "10" })).toBe(10);
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "0" })).toBe(0); // 0 = disabled
  });

  it("clamps into the 0..19 nice range (never elevates)", () => {
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "-5" })).toBe(0); // no negative (needs CAP_SYS_NICE)
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "40" })).toBe(19);
  });

  it("falls back to the default on garbage", () => {
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "abc" })).toBe(5);
    expect(agentNiceValue({ AGENT_YES_AGENT_NICE: "3.9" })).toBe(3); // truncates
  });
});

// The agent runs at its nice from its first instruction on, through an exec
// chain like a `#!/usr/bin/env node` script's: no renice from outside is
// involved, so no exec can lose it (the macOS race niceCommand exists for).
describe.skipIf(process.platform === "win32")("agentNice.niceCommand, for real", () => {
  it("starts the agent at its nice", () => {
    const ours = getPriority();
    if (ours >= 19) return;
    const want = Math.min(ours + 3, 19);
    const c = niceCommand("/bin/sh", ["-c", "exec /bin/sh -c 'ps -o nice= -p $$'"], {
      AGENT_YES_AGENT_NICE: String(want),
    });
    expect(c.niced).toBe(true);
    for (let i = 0; i < 20; i++) {
      const r = spawnSync(c.file, c.args, { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe(String(want));
    }
  });
});
