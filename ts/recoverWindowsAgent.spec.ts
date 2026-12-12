import { describe, expect, it, vi } from "vitest";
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
const isKnown = (name: string) => name === "codex";

describe("recoveredWindowsCli", () => {
  it("identifies the direct CLI child alongside ConPTY", () => {
    expect(recoveredWindowsCli(record, [wrapper, consoleHost, child], isKnown)).toBe("codex");
  });

  it("rejects a recycled wrapper PID or an older child from a prior process", () => {
    expect(
      recoveredWindowsCli(record, [{ ...wrapper, started: 1600 }, child], isKnown),
    ).toBeUndefined();
    expect(
      recoveredWindowsCli(record, [wrapper, { ...child, started: 999 }], isKnown),
    ).toBeUndefined();
  });

  it("rejects an unrelated parent, an indirect agent and ambiguous children", () => {
    const shell = { ...consoleHost, Name: "pwsh.exe" };
    expect(
      recoveredWindowsCli(record, [{ ...wrapper, Name: "cmd.exe" }, child], isKnown),
    ).toBeUndefined();
    expect(
      recoveredWindowsCli(
        record,
        [wrapper, shell, { ...child, ParentProcessId: shell.ProcessId }],
        isKnown,
      ),
    ).toBeUndefined();
    expect(recoveredWindowsCli(record, [wrapper, shell, child], isKnown)).toBeUndefined();
  });
});

describe("readWindowsAgentProcesses", () => {
  it("skips querying when no valid PIDs are provided", async () => {
    const execFileMock = vi.fn();
    expect(await readWindowsAgentProcesses([0, -1, 1.5], execFileMock)).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("normalizes single-object and array JSON responses", async () => {
    const singleExec = vi.fn(async () => ({ stdout: JSON.stringify(wrapper) }));
    expect(await readWindowsAgentProcesses([1111], singleExec)).toEqual([wrapper]);

    const arrayExec = vi.fn(async () => ({ stdout: JSON.stringify([wrapper, child]) }));
    expect(await readWindowsAgentProcesses([1111], arrayExec)).toEqual([wrapper, child]);

    const emptyExec = vi.fn(async () => ({ stdout: "   " }));
    expect(await readWindowsAgentProcesses([1111], emptyExec)).toEqual([]);
  });

  it("returns an empty array when the process query throws", async () => {
    const failingExec = vi.fn(async () => {
      throw new Error("powershell unavailable");
    });
    expect(await readWindowsAgentProcesses([1111], failingExec)).toEqual([]);
  });
});
