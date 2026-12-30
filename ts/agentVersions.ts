/**
 * `ay ls --versions`: which agent-yes wrapper build each running agent is on,
 * and which version of the agent CLI (codex, claude, …) it is running.
 *
 * Wrapper version: the wrapper is launched from a version-qualified cache dir
 * (`…/bin/<version>/agent-yes-<platform>`), so the running process's exe path
 * names the build it actually loaded — which can be older than the `ay` you
 * type now, since an update never touches an already-running wrapper.
 * CLI version: the banner the CLI prints at startup, read from the head of the
 * session log. (Asking `<cli> --version` would report what is installed now,
 * not what this process is running.)
 */
import { execFile } from "child_process";
import { open, readlink } from "fs/promises";
import { ownEnv } from "./ownEnv.ts";
import { windowsPowerShell } from "./windowsPrograms.ts";

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SEMVER = String.raw`v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)`;
const CLI_BANNERS: Record<string, RegExp> = {
  codex: new RegExp(String.raw`OpenAI Codex[^\n]*?\(${SEMVER}\)`),
  claude: new RegExp(String.raw`Claude Code[^\n]*?${SEMVER}`),
  gemini: new RegExp(String.raw`Gemini CLI[^\n]*?${SEMVER}`),
  agy: new RegExp(String.raw`(?:Antigravity|agy)[^\n]*?${SEMVER}`, "i"),
};

/** The `<version>` dir in a cached wrapper exe path, or null for any other build. */
export function wrapperVersionFromPath(exePath: string): string | null {
  return /[\\/]bin[\\/]v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)[\\/]/.exec(exePath)?.[1] ?? null;
}

/** The CLI version from the banner at the top of a session log, or null. */
export function cliVersionFromLog(cli: string, logHead: string): string | null {
  const re = CLI_BANNERS[cli];
  return re ? (re.exec(logHead.replace(ANSI, ""))?.[1] ?? null) : null;
}

function run(file: string, args: string[], env = ownEnv()): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: 8000, windowsHide: true, env }, (_err, stdout) =>
        resolve(String(stdout ?? "")),
      );
    } catch {
      resolve("");
    }
  });
}

/** pid → exe path for the given live pids (best effort; missing pids are absent). */
async function exePaths(pids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  if (process.platform === "win32") {
    const filter = pids.map((p) => `ProcessId=${p}`).join(" OR ");
    const { file, args, env } = windowsPowerShell(
      `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`,
    );
    const text = await run(file, args, env);
    for (const line of text.split(/\r?\n/)) {
      const [pid, ...rest] = line.split("|");
      if (pid && /^\d+$/.test(pid) && rest.length) out.set(Number(pid), rest.join("|"));
    }
    return out;
  }
  if (process.platform === "linux") {
    await Promise.all(
      pids.map(async (pid) => {
        const p = await readlink(`/proc/${pid}/exe`).catch(() => "");
        if (p) out.set(pid, p);
      }),
    );
    return out;
  }
  const text = await run("ps", ["-o", "pid=,comm=", "-p", pids.join(",")]);
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (m?.[1] && m[2]) out.set(Number(m[1]), m[2]);
  }
  return out;
}

async function readHead(file: string, bytes = 32768): Promise<string> {
  const fh = await open(file, "r").catch(() => null);
  if (!fh) return "";
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.toString("utf8", 0, bytesRead);
  } catch {
    return "";
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Adds `wrapper_version` and `cli_version` (null when unknown) to local records. */
export async function addVersions<
  T extends { pid: number; cli: string; log_file?: string | null; status?: string },
>(records: T[]): Promise<(T & { wrapper_version: string | null; cli_version: string | null })[]> {
  const live = records.filter((r) => r.status !== "exited" && r.status !== "stopped");
  const paths = await exePaths(live.map((r) => r.pid));
  return Promise.all(
    records.map(async (r) => {
      const exe = paths.get(r.pid);
      const wrapper_version = exe ? (wrapperVersionFromPath(exe) ?? "dev") : null;
      const cli_version = r.log_file ? cliVersionFromLog(r.cli, await readHead(r.log_file)) : null;
      return { ...r, wrapper_version, cli_version };
    }),
  );
}
