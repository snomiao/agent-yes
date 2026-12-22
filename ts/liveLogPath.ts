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
import { constants as fsConstants, existsSync } from "node:fs";
import { open, readdir, readlink, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";

const PROC_FD_RE = /(?:^|[\\/])proc[\\/]\d+[\\/]fd[\\/]\d+$/;

/** Per-record expected original log path for records whose log_file was recovered via /proc fd. */
const liveLogExpected = new WeakMap<object, string>();

export function isProcFdPath(filePath: string | null | undefined): boolean {
  return Boolean(filePath) && PROC_FD_RE.test(filePath!);
}

export function liveLogExpectedPath(record: object | null | undefined): string | undefined {
  return record ? liveLogExpected.get(record) : undefined;
}

export async function resolveLiveLogPath(
  logFile: string | null | undefined,
  pids: Array<number | null | undefined>,
  procRoot = "/proc",
): Promise<string | null> {
  if (!logFile) return null;
  // A recreated pathname must not shadow a live writer still appending to the
  // unlinked inode, so look for a "(deleted)" descriptor even when the path exists.
  const exists = existsSync(logFile);
  const wanted = new Set(exists ? [`${logFile} (deleted)`] : [logFile, `${logFile} (deleted)`]);
  for (const pid of new Set(pids)) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) continue;
    const fdDir = path.join(procRoot, String(pid), "fd");
    const fds = await readdir(fdDir).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await readlink(path.join(fdDir, fd)).catch(() => null);
      if (target && wanted.has(target)) return path.join(fdDir, fd);
    }
  }
  return exists ? logFile : null;
}

/**
 * Open `livePath` for reading and, when it is a `/proc/<pid>/fd/<n>` path,
 * verify AFTER opening that the descriptor still links to `expectedLogPath`
 * (or `${expectedLogPath} (deleted)`) and that `stat(livePath)` matches
 * `fstat()` on `(dev, ino)`. Fails closed (`null`) if `expectedLogPath` is
 * missing, the link target changed, or the inode no longer matches — avoiding
 * any TOCTOU reopen of a reused fd number.
 */
export async function openVerifiedLiveLog(
  livePath: string | null | undefined,
  expectedLogPath?: string | null,
): Promise<FileHandle | null> {
  if (!livePath) return null;
  const procFd = isProcFdPath(livePath);
  if (procFd && !expectedLogPath) return null;
  let fh: FileHandle;
  try {
    // Open non-blockingly for both ordinary paths and /proc/<pid>/fd/<n> so a
    // writerless FIFO (either recorded directly or from a reused fd) can never
    // block open() indefinitely while holding a lock.
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
    fh = await open(livePath, openFlags);
  } catch {
    return null;
  }
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      await fh.close().catch(() => null);
      return null;
    }
    if (!procFd) return fh;
    // Prefer the pinned handle's own /proc/self/fd link: it describes the file
    // actually opened, so a wrapper reusing the fd number mid-verification
    // cannot make the target check and the read disagree. Fall back to the
    // recorded link where /proc/self/fd is unavailable.
    const [selfTarget, pathStat] = await Promise.all([
      readlink(`/proc/self/fd/${fh.fd}`).catch(() => null),
      stat(livePath).catch(() => null),
    ]);
    const linkTarget = selfTarget ?? (await readlink(livePath).catch(() => null));
    const expectedOk =
      linkTarget === expectedLogPath || linkTarget === `${expectedLogPath} (deleted)`;
    const inodeOk = pathStat !== null && pathStat.dev === fdStat.dev && pathStat.ino === fdStat.ino;
    if (!expectedOk || !inodeOk) {
      await fh.close().catch(() => null);
      return null;
    }
    return fh;
  } catch {
    await fh.close().catch(() => null);
    return null;
  }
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
  if (live && live !== record.log_file) {
    const updated = { ...record, log_file: live };
    liveLogExpected.set(updated, record.log_file!);
    return updated;
  }
  return record;
}
