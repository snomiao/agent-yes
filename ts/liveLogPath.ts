/**
 * Where to READ a live agent's raw PTY log from.
 *
 * Normally that is the recorded `log_file` (`<cwd>/.agent-yes/<pid>.raw.log`).
 * But the path can be unlinked while the wrapper keeps writing to its open
 * descriptor — a cleanup that removed the `.agent-yes` file of a long-running
 * agent, for example. The bytes are still there, just nameless: on Linux the
 * wrapper's `/proc/<pid>/fd/<n>` links to `<log_file> (deleted)` and opening
 * that link reads the same inode the agent is appending to.
 *
 * Without this, every reader (`ay send`'s draft check and submit confirmation)
 * fails with ENOENT and a message that DID land is reported as not confirmed.
 */
import { existsSync } from "node:fs";
import { readdir, readlink } from "node:fs/promises";
import path from "node:path";

export async function resolveLiveLogPath(
  logFile: string | null | undefined,
  pids: Array<number | null | undefined>,
  procRoot = "/proc",
): Promise<string | null> {
  if (!logFile) return null;
  if (existsSync(logFile)) return logFile;
  const wanted = new Set([logFile, `${logFile} (deleted)`]);
  for (const pid of new Set(pids)) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) continue;
    const fdDir = path.join(procRoot, String(pid), "fd");
    const fds = await readdir(fdDir).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await readlink(path.join(fdDir, fd)).catch(() => null);
      if (target && wanted.has(target)) return path.join(fdDir, fd);
    }
  }
  return null;
}

/**
 * `record` with `log_file` pointing at something readable: the recorded path,
 * or the writer's open descriptor when the path was unlinked. Unchanged for
 * stream sessions (whose receipt path is derived from the original log suffix)
 * or when neither exists (callers then report the evidence as unavailable).
 */
export async function withLiveLogPath<
  T extends { pid: number; wrapper_pid?: number | null; log_file?: string | null; mode?: string },
>(record: T, procRoot = "/proc"): Promise<T> {
  if (record.mode === "stream") return record;
  const live = await resolveLiveLogPath(
    record.log_file,
    [record.wrapper_pid, record.pid],
    procRoot,
  );
  return live && live !== record.log_file ? { ...record, log_file: live } : record;
}
