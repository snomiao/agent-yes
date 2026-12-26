import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { ownCwd, ownEnv } from "./ownEnv.ts";

// Ends the daemon of a Windows `ayrs serve install`. `schtasks /end` stops only
// the program the task started: without ay-spawn-hidden.exe that is cmd.exe,
// and the daemon lives on and keeps its WebRTC room. Mirrors stop_task in
// rs/src/serve/service.rs.

/** Runs a program and resolves its exit code. */
export type RunExit = (file: string, args: string[]) => Promise<number>;

const runExit: RunExit = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd: ownCwd(), env: ownEnv(), windowsHide: true, timeout: 20_000 },
      (error) => resolve(error ? (typeof error.code === "number" ? error.code : 1) : 0),
    );
  });

/** The error logs the launcher may use, as in `log_pairs` (service.rs). */
export function launcherErrLogs(home: string): string[] {
  return [1, 2, 3, 4, 5].map((n) =>
    path.join(home, n === 1 ? "ayrs-serve.err.log" : `ayrs-serve.${n}.err.log`),
  );
}

/** Whether a launcher's `>>`, which denies other writers, has `file` open. */
export function isHeld(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    closeSync(openSync(file, "r+"));
    return false;
  } catch {
    return true;
  }
}

/**
 * PowerShell that waits for `pid` to exit and ends it after `graceMs`. Exits 0 when the process is gone or is not the receipt's writer,
 * 2 when it still runs. Only .NET calls: a PSModulePath inherited from
 * PowerShell 7 can break the cmdlets of powershell.exe.
 */
export function endDaemonScript(pid: number, receipt: string, graceMs = 3000): string {
  return [
    "$ErrorActionPreference='Stop'",
    `try { $p=[Diagnostics.Process]::GetProcessById(${pid}) } catch { exit 0 }`,
    // An open handle keeps the pid from being reused from here on.
    "try { $null=$p.Handle; $started=$p.StartTime.ToUniversalTime() } catch { exit 2 }",
    // A process that started after the receipt was written only got its number.
    `if ($started -gt [IO.File]::GetLastWriteTimeUtc('${receipt.replace(/'/g, "''")}')) { exit 0 }`,
    `if ($p.WaitForExit(${graceMs})) { exit 0 }`,
    // This process only: the agents it started keep running.
    "$p.Kill()",
    `if ($p.WaitForExit(${graceMs})) { exit 0 }`,
    "exit 2",
  ].join("; ");
}

/**
 * Call after ending the task. Resolves false when its daemon still runs.
 *
 * `ayrs serve --webrtc` run by hand writes the same receipt and is left alone:
 * only the launcher names an error log. Receipts from before that field tell by
 * the logs only a service writes.
 */
export async function endLegacyAyrsDaemon(home: string, run: RunExit = runExit): Promise<boolean> {
  const receipt = path.join(home, ".ayrs-serve.receipt");
  let pid: unknown;
  let errLog: unknown;
  try {
    ({ pid, err_log: errLog } = JSON.parse(readFileSync(receipt, "utf-8")));
  } catch {
    return true; // no daemon on record
  }
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return true;
  if (typeof errLog !== "string" && !launcherErrLogs(home).some(isHeld)) return true;
  const powershell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const script = endDaemonScript(pid as number, receipt);
  return (await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script])) === 0;
}
