import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import { windowsPowerShell } from "./windowsPrograms.ts";

const execFileAsync = promisify(execFile);

export interface WindowsProcess {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  started: number;
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; timeout: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

/**
 * Inspects live Windows processes for candidate wrapper PIDs and their direct
 * child processes so recovered registry rows missing a CLI name can be resolved.
 */
export async function readWindowsAgentProcesses(
  pids: number[],
  execFileImpl: ExecFileFn = execFileAsync,
): Promise<WindowsProcess[]> {
  const filter = pids
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff)
    .map((pid) => `ProcessId=${pid} OR ParentProcessId=${pid}`)
    .join(" OR ");
  if (!filter) return [];
  const { file, args, env } = windowsPowerShell(
    `Get-CimInstance Win32_Process -ErrorAction Stop -Filter '${filter}' | ` +
      "Select-Object ProcessId,ParentProcessId,Name," +
      "@{n='started';e={if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }}} | " +
      "ConvertTo-Json -Compress",
  );
  try {
    const { stdout } = await execFileImpl(file, args, { windowsHide: true, timeout: 3000, env });
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const rows = JSON.parse(trimmed);
    return Array.isArray(rows) ? rows : [rows];
  } catch {
    return [];
  }
}

/**
 * Infers the wrapped agent CLI for a recovered Windows record by checking
 * that `record.pid` is an agent-yes wrapper started just before `record.started_at`
 * and owns a single non-ConPTY child matching a known agent CLI.
 */
export function recoveredWindowsCli(
  record: GlobalPidRecord,
  processes: WindowsProcess[],
  isKnownAgent: (name: string) => boolean,
): string | undefined {
  const wrapper = processes.find((row) => row.ProcessId === record.pid);
  // Recovery records are stamped from log creation. Require the wrapper to
  // predate that log by a small margin to reject a recycled PID.
  if (
    !wrapper ||
    !/^agent-yes(?:-win32-(?:x64|arm64))?\.exe$/i.test(wrapper.Name) ||
    !Number.isFinite(wrapper.started) ||
    !(wrapper.started <= record.started_at && record.started_at - wrapper.started <= 2000)
  )
    return;

  // Only accept the wrapper's own CLI. ConPTY adds a console host alongside
  // it, and agents launched through an intermediate shell stay ambiguous.
  const children = processes.filter(
    (row) =>
      row.ParentProcessId === wrapper.ProcessId &&
      !/^(?:conhost|openconsole)\.exe$/i.test(row.Name),
  );
  if (children.length !== 1) return;
  const [child] = children;
  if (!Number.isFinite(child.started) || child.started < wrapper.started) return;
  const name = /^([\w-]+)\.exe$/i.exec(child.Name)?.[1]?.toLowerCase();
  if (name && isKnownAgent(name)) return name;
}
