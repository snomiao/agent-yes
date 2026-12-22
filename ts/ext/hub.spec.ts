import { describe, expect, it } from "vitest";
import { oneRowPerAgent } from "./hub.ts";

describe("oneRowPerAgent", () => {
  it("keeps the agent's own row when helper processes share its id", () => {
    const rows = [
      { agent_id: "a1a1a1a1a1a1", pid: 2222, cli: "unknown" },
      { agent_id: "a1a1a1a1a1a1", pid: 1111, cli: "codex" },
      { agent_id: "a1a1a1a1a1a1", pid: 3333, cli: "unknown" },
      { agent_id: "b2b2b2b2b2b2", pid: 4444, cli: "claude" },
    ];
    expect(oneRowPerAgent(rows).map((r) => r.pid)).toEqual([1111, 4444]);
  });

  it("falls back to the first row when none names its cli", () => {
    const rows = [
      { agent_id: "c3c3c3c3c3c3", pid: 5555, cli: "unknown" },
      { agent_id: "c3c3c3c3c3c3", pid: 6666, cli: "unknown" },
    ];
    expect(oneRowPerAgent(rows).map((r) => r.pid)).toEqual([5555]);
  });
});
