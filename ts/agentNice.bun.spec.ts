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
    // A configured nice is 1..19; the macOS runners run at -10.
    const want = Math.min(Math.max(ours, 0) + 3, 19);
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

// The same through the runner's own spawner (ts/core/spawner.ts spawnAgent):
// the program it resolves, under the PTY (bun-pty here), at the nice the
// configuration asks for. /bin/sh stands in for the agent CLI.
describe.skipIf(process.platform === "win32")("spawnAgent, for real", () => {
  it("starts the agent at its nice through the PTY", async () => {
    const { spawnAgent } = await import("./core/spawner.ts");
    const ours = getPriority();
    if (ours >= 19) return;
    // A configured nice is 1..19; the macOS runners run at -10.
    const want = Math.min(Math.max(ours, 0) + 3, 19);
    const saved = process.env.AGENT_YES_AGENT_NICE;
    process.env.AGENT_YES_AGENT_NICE = String(want);
    try {
      for (let i = 0; i < 3; i++) {
        const agent = spawnAgent({
          cli: "claude",
          cliConf: { binary: "/bin/sh" },
          // The sleep keeps the PTY open until its output has been read.
          cliArgs: ["-c", "exec /bin/sh -c 'ps -o nice= -p $$; sleep 0.3'"],
          verbose: false,
          install: false,
          ptyOptions: {
            name: "xterm",
            cols: 80,
            rows: 24,
            cwd: process.cwd(),
            env: { ...process.env } as Record<string, string>,
          },
        });
        let out = "";
        agent.onData((d: string) => {
          out += d;
        });
        await new Promise<void>((resolve) => agent.onExit(() => resolve()));
        expect(out.trim()).toBe(String(want));
      }
    } finally {
      if (saved === undefined) delete process.env.AGENT_YES_AGENT_NICE;
      else process.env.AGENT_YES_AGENT_NICE = saved;
    }
  }, 20_000);
});
