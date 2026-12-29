import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  endDaemonScript,
  endLegacyAyrsDaemon,
  isHeld,
  launcherErrLogs,
} from "./legacyAyrsDaemon.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "ay-legacy-it's-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const receiptPath = () => path.join(home, ".ayrs-serve.receipt");
const writeReceipt = (body: unknown) => writeFileSync(receiptPath(), JSON.stringify(body));

describe("endLegacyAyrsDaemon", () => {
  it("has nothing to end without a usable receipt", async () => {
    const run = vi.fn(async () => 0);
    expect(await endLegacyAyrsDaemon(home, run)).toBe(true);
    writeFileSync(receiptPath(), "{");
    expect(await endLegacyAyrsDaemon(home, run)).toBe(true);
    for (const pid of [0, -1, 1.5, "1111; exit", undefined]) {
      writeReceipt({ pid, err_log: "x" });
      expect(await endLegacyAyrsDaemon(home, run)).toBe(true);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves a daemon alone that no launcher started", async () => {
    const run = vi.fn(async () => 0);
    writeFileSync(launcherErrLogs(home)[0]!, "");
    for (const err_log of [undefined, null]) {
      writeReceipt({ pid: 1111, err_log });
      expect(await endLegacyAyrsDaemon(home, run)).toBe(true);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("ends the daemon a launcher started, and says when it could not", async () => {
    writeReceipt({ pid: 1111, err_log: "ayrs-serve.err.log" });
    const run = vi.fn(async (_file: string, _args: string[]) => 0);
    expect(await endLegacyAyrsDaemon(home, run)).toBe(true);
    const [file, args] = run.mock.calls[0]!;
    expect(file).toContain("powershell.exe");
    expect(args.at(-1)).toBe(endDaemonScript(1111, receiptPath()));
    expect(await endLegacyAyrsDaemon(home, async () => 2)).toBe(false);
  });

  it("quotes the receipt path", () => {
    expect(endDaemonScript(1111, "C:\\it's\\r")).toContain("'C:\\it''s\\r'");
  });

  it("reports a failed PowerShell start as still running", async () => {
    if (process.platform === "win32") return;
    writeReceipt({ pid: 1111, err_log: "x" });
    expect(await endLegacyAyrsDaemon(home)).toBe(false);
  });
});

// Real processes, as `ay serve install` meets them.
describe.runIf(process.platform === "win32")("on Windows", () => {
  const started: ChildProcess[] = [];
  const idle = async () => {
    const p = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    started.push(p);
    await new Promise((r) => p.once("spawn", r));
    return p;
  };
  const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;
  const gone = (p: ChildProcess) =>
    alive(p) ? new Promise((r) => p.once("exit", () => r(true))) : Promise.resolve(true);
  afterEach(() => {
    for (const p of started.splice(0)) p.kill();
  });

  it("ends only the process that wrote the receipt", async () => {
    const [daemon, other] = [await idle(), await idle()];
    writeReceipt({ pid: daemon.pid, err_log: "x" });
    expect(await endLegacyAyrsDaemon(home)).toBe(true);
    await gone(daemon);
    expect(alive(other)).toBe(true);
  });

  it("does not end a process that only got the receipt's pid", async () => {
    const other = await idle();
    writeReceipt({ pid: other.pid, err_log: "x" });
    const before = new Date(Date.now() - 3_600_000);
    utimesSync(receiptPath(), before, before);
    expect(await endLegacyAyrsDaemon(home)).toBe(true);
    expect(alive(other)).toBe(true);
  });

  it("recognises an older receipt by the log its launcher holds", async () => {
    const log = launcherErrLogs(home)[1]!;
    // Held as cmd's `>>` holds it: others may read, not write.
    const hold = `$f=[IO.File]::Open('${log.replace(/'/g, "''")}','Append','Write','Read'); [Threading.Thread]::Sleep(60000)`;
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", hold], {
      stdio: "ignore",
    });
    started.push(holder);
    await vi.waitFor(() => expect(isHeld(log)).toBe(true), 10_000);
    writeReceipt({ pid: holder.pid });
    expect(await endLegacyAyrsDaemon(home)).toBe(true);
    await gone(holder);
  });
});
