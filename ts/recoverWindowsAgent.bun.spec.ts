import { describe, expect, it } from "bun:test";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import { readWindowsAgentProcesses, recoveredWindowsCli } from "./recoverWindowsAgent.ts";

const record: GlobalPidRecord = {
  pid: 1111,
  cli: "unknown",
  prompt: null,
  cwd: "C:/repo/alpha",
  log_file: "C:/repo/alpha/.agent-yes/1111.raw.log",
  status: "active",
  exit_code: null,
  exit_reason: null,
  started_at: 1500,
};
const wrapper = {
  ProcessId: 1111,
  ParentProcessId: 7,
  Name: "agent-yes-win32-x64.exe",
  started: 1000,
};
const consoleHost = {
  ProcessId: 1112,
  ParentProcessId: 1111,
  Name: "conhost.exe",
  started: 1100,
};
const child = {
  ProcessId: 1113,
  ParentProcessId: 1111,
  Name: "codex.exe",
  started: 1200,
};

describe("recoverWindowsAgent (bun)", () => {
  it("recovers the direct CLI child and ignores empty PID queries", async () => {
    expect(
      recoveredWindowsCli(record, [wrapper, consoleHost, child], (name) => name === "codex"),
    ).toBe("codex");

    let called = false;
    const rows = await readWindowsAgentProcesses([-5], async () => {
      called = true;
      return { stdout: "[]" };
    });
    expect(rows).toEqual([]);
    expect(called).toBe(false);
  });
});
