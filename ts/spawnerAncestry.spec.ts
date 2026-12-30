import { describe, expect, it } from "vitest";
import type { GlobalPidRecord } from "./globalPidIndex";
import { inferParentAgentPid, parentFromAncestry } from "./spawnerAncestry";

const NOW = Date.now();
const rec = (over: Partial<GlobalPidRecord>): GlobalPidRecord =>
  ({
    pid: 1111,
    wrapper_pid: 1110,
    cli: "codex",
    prompt: null,
    cwd: "/repo/alpha",
    log_file: null,
    status: "active",
    exit_code: null,
    exit_reason: null,
    started_at: NOW - 3_600_000,
    ...over,
  }) as GlobalPidRecord;

// self(9000) -> shell(8000) -> agent cli(1111) -> wrapper(1110) -> init
const table = new Map([
  [9000, { ppid: 8000, ageSecs: 5 }],
  [8000, { ppid: 1111, ageSecs: 60 }],
  [1111, { ppid: 1110, ageSecs: 3600 }],
  [1110, { ppid: 1, ageSecs: 3600 }],
]);

describe("parentFromAncestry", () => {
  it("returns the wrapper pid of the nearest live registered ancestor", async () => {
    expect(await parentFromAncestry([rec({})], table, 9000)).toBe(1110);
  });

  it("returns undefined when no ancestor is registered (top-level launch)", async () => {
    expect(await parentFromAncestry([rec({ pid: 2222, wrapper_pid: 2221 })], table, 9000)).toBe(
      undefined,
    );
  });

  it("ignores exited records", async () => {
    expect(await parentFromAncestry([rec({ status: "exited" })], table, 9000)).toBe(undefined);
  });

  // A launch from an ordinary terminal with a recovered `unknown` row (or a
  // shell lane) above it is a human's launch: its prompt must not be attributed.
  it.each(["unknown", "bash"])(
    "skips an ancestor row whose cli is %s: it names no agent",
    async (cli) => {
      expect(await parentFromAncestry([rec({ cli, wrapper_pid: undefined })], table, 9000)).toBe(
        undefined,
      );
    },
  );

  it("walks past a non-agent row to a real agent further up", async () => {
    // self(9000) -> shell(8000) [recovered unknown row] -> agent(1111) -> wrapper(1110)
    const unknownRow = rec({ pid: 8000, wrapper_pid: undefined, cli: "unknown" });
    expect(await parentFromAncestry([unknownRow, rec({})], table, 9000)).toBe(1110);
  });

  it("rejects a reused pid: the process is younger than the registration", async () => {
    const young = new Map(table);
    young.set(1111, { ppid: 1110, ageSecs: 10 });
    young.set(1110, { ppid: 1, ageSecs: 10 });
    expect(await parentFromAncestry([rec({})], young, 9000)).toBe(undefined);
  });
});

describe("inferParentAgentPid", () => {
  it("trusts a valid AGENT_YES_PID without touching the process table", async () => {
    expect(await inferParentAgentPid({ AGENT_YES_PID: "4242" })).toBe(4242);
  });

  it.each([{ AGENT_YES_NO_INFER_PARENT: "1" }, { VITEST: "true" }, { NODE_ENV: "test" }])(
    "skips the process-tree walk when disabled (%o)",
    async (env) => {
      expect(await inferParentAgentPid(env)).toBe(undefined);
    },
  );
});
