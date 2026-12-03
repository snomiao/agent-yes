// Cross-runtime token publication, mirrored in rs/src/serve/token.rs: every
// loader (TypeScript or Rust, in any process) ends up with the one token on
// disk, and no reader ever sees a partial one.
//
// A publisher writes and syncs a private temp file, then makes it the final
// name with `link`, which never replaces a rival's file. Where the filesystem
// has no hard links it renames the temp file into place instead, under a lock
// (see publishUnderLock).
import { randomBytes } from "node:crypto";
import {
  link as hardLink,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

// How long a loader waits on a token file that exists but is still empty (only
// an older or hand-rolled writer shows one, between its create and its write),
// and on another publisher's lock. A file still empty after this was left by a
// writer that died.
const WAIT_MS = 2_000;
const POLL_MS = 20;
// A publication temp file older than this whose writer is dead was left by a
// crash before its cleanup. After a successful link it is a second name for the
// live token, so it must not outlive a rotation that deletes the token.
const STALE_TEMPORARY_MS = 60_000;
// A publisher holds the lock for milliseconds. One this old is abandoned even
// if its owner pid looks alive (the pid may have been reused).
const STALE_LOCK_MS = 30_000;

type FileHandle = Awaited<ReturnType<typeof open>>;

/** The filesystem steps tests replace to force failures and interleavings. */
interface Ops {
  link: (from: string, to: string) => Promise<void>;
  write: (handle: FileHandle, token: string) => Promise<void>;
  sync: (handle: FileHandle) => Promise<void>;
}

const REAL: Ops = {
  link: hardLink,
  write: (handle, token) => handle.writeFile(token),
  sync: (handle) => handle.sync(),
};

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The trimmed contents ("" while the file is empty), or null when it is missing. */
async function readTrimmed(file: string): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** A read must never mint a credential or accept an empty one. */
export async function readServeToken(file: string): Promise<string | null> {
  return (await readTrimmed(file)) || null;
}

/**
 * Conservative liveness: a pid we may not signal (EPERM) or cannot parse counts
 * as alive, so nothing of a possibly live publisher is removed.
 */
function pidMayBeAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

async function ageMs(file: string): Promise<number | null> {
  try {
    return Date.now() - (await lstat(file)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Write `token` to a fresh private temp file next to `file`, synced. Nothing
 * takes it for the token until it is linked or renamed into place, so a short
 * or failed write is never seen. null: its random name collided.
 */
async function writeTemporary(file: string, token: string, ops: Ops): Promise<string | null> {
  const temporary = `${file}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return null;
    throw error;
  }
  try {
    try {
      await ops.write(handle, token);
      await ops.sync(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return temporary;
}

/** Publish a fresh token at `file` unless a rival got there first (null). */
async function publish(file: string, ops: Ops, waitMs: number): Promise<string | null> {
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomBytes(20).toString("hex");
  const temporary = await writeTemporary(file, token, ops);
  if (!temporary) return null; // go around again
  try {
    try {
      // Atomic create-if-absent, shared with Rust.
      await ops.link(temporary, file);
      return token;
    } catch (error) {
      if (errnoCode(error) === "EEXIST") return null;
      // No hard links here (FAT/exFAT, many SMB and FUSE mounts: ENOTSUP,
      // EPERM, ENOSYS, EXDEV).
    }
    return await publishUnderLock(file, temporary, token, waitMs);
  } finally {
    await unlink(temporary).catch(() => {}); // already gone after a rename
  }
}

async function lockIsStale(lock: string): Promise<boolean> {
  const owner = Number(
    (await readFile(path.join(lock, "owner"), "utf8").catch(() => "")).trim() || NaN,
  );
  if (!Number.isNaN(owner) && !pidMayBeAlive(owner)) return true;
  // No owner yet (its holder died between mkdir and writing it), or a pid
  // that was reused.
  const age = await ageMs(lock);
  return age !== null && age >= STALE_LOCK_MS;
}

async function removeLock(lock: string): Promise<boolean> {
  await unlink(path.join(lock, "owner")).catch(() => {});
  return rmdir(lock).then(
    () => true,
    () => false,
  );
}

/**
 * The no-hard-link path. Publishers serialize on an atomic `mkdir` of
 * `<token>.lock` (atomic on FAT and SMB too) and, holding it, rename their
 * complete, synced temp file over the still-absent final name. Readers take no
 * lock: a rename is all-or-nothing, so they see no token or a whole one.
 *
 * The rename would replace a file that appeared without the lock, so this
 * relies on every publisher on one filesystem taking this same path, which
 * holds for this code: where links fail, they fail for all of it. An older ay
 * writing the file directly during a concurrent first mint is not covered, and
 * neither are two contenders breaking the same stale lock at once (that needs
 * a crash mid-publish too).
 */
async function publishUnderLock(
  file: string,
  temporary: string,
  token: string,
  waitMs: number,
): Promise<string | null> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
    }
    if (await readServeToken(file)) return null; // the holder published
    if ((await lockIsStale(lock)) && (await removeLock(lock))) continue;
    if (Date.now() >= deadline)
      throw Object.assign(
        new Error(
          `Serve token lock ${lock} is still held; if nothing else is starting, delete it and restart \`ay serve\``,
        ),
        { code: "ETIMEDOUT" },
      );
    await sleep(POLL_MS);
  }
  await writeFile(path.join(lock, "owner"), String(process.pid)).catch(() => {});
  try {
    // A holder before us published (or an older writer is mid-write).
    if ((await readTrimmed(file)) !== null) return null;
    await rename(temporary, file);
    return token;
  } finally {
    await removeLock(lock);
  }
}

/**
 * Remove publication temp files (`<name>.<pid>.<hex>.tmp`) whose writer is dead
 * and that are older than STALE_TEMPORARY_MS. A live writer's file is kept
 * however old (it may be paused mid-publish), and so is one whose pid cannot be
 * read.
 */
async function sweepStaleTemporaries(file: string): Promise<void> {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // no state dir yet
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"))
      .map(async (name) => {
        const pid = Number(name.slice(prefix.length).split(".")[0] || NaN);
        if (pidMayBeAlive(pid)) return;
        const temporary = path.join(dir, name);
        const age = await ageMs(temporary);
        if (age !== null && age >= STALE_TEMPORARY_MS) await unlink(temporary).catch(() => {});
      }),
  );
}

/** Publish a complete owner-only file without replacing another creator's token. */
export async function loadOrCreateServeToken(
  file: string,
  { waitMs = WAIT_MS, ...overrides }: { waitMs?: number } & Partial<Ops> = {},
): Promise<string> {
  const ops: Ops = { ...REAL, ...overrides };
  await sweepStaleTemporaries(file);
  // Every retry below goes through this deadline: a path that reads as missing
  // yet cannot be created (a dangling symlink) must not spin.
  const deadline = Date.now() + waitMs;
  for (;;) {
    const onDisk = await readTrimmed(file);
    if (onDisk) return onDisk;
    if (onDisk === null) {
      const published = await publish(file, ops, waitMs);
      if (published) return published;
      // A rival published first.
      const winner = await readTrimmed(file);
      if (winner) return winner;
    }
    // Exists but empty: its writer has not written the token yet.
    if (Date.now() >= deadline)
      throw new Error(`Serve token file ${file} is empty; delete it and restart \`ay serve\``);
    await sleep(POLL_MS);
  }
}
