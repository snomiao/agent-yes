// Cross-runtime token publication, mirrored in rs/src/serve/token.rs: every
// loader (TypeScript or Rust, in any process) ends up with the one token on
// disk. Where the filesystem has hard links the final name is never seen empty
// or partially written.
import { randomBytes } from "node:crypto";
import { link as hardLink, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

// How long a loader waits on a token file that exists but is still empty.
// Hard-link publication never shows one; the exclusive-create fallback (and an
// older or hand-rolled writer) does, between its create and its write. A file
// still empty after this was left by a writer that died.
const EMPTY_WAIT_MS = 2_000;
const EMPTY_POLL_MS = 20;
// A publication temp file this old was left by a writer that died before its
// cleanup. After a successful link it is a second name for the live token, so
// it must not outlive a rotation that deletes `.serve-token`.
const STALE_TEMPORARY_MS = 60_000;

type LinkFn = (from: string, to: string) => Promise<void>;

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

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
 * Create `file` exclusively (0600) holding `token`, synced. false: it already
 * exists. A failed write removes the file again, so nobody waits on an empty
 * file that will never be filled.
 */
async function createExclusive(file: string, token: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return false;
    throw error;
  }
  try {
    try {
      await handle.writeFile(token);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlink(file).catch(() => {});
    throw error;
  }
  return true;
}

/** Publish a fresh token at `file` unless a rival got there first (null). */
async function publish(file: string, link: LinkFn): Promise<string | null> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  const token = randomBytes(20).toString("hex");
  if (!(await createExclusive(temporary, token))) return null; // name collision: go around again
  try {
    // Unlike rename, link never replaces a destination created by a rival.
    // Unlike opening the final name with wx, it never exposes an empty file.
    await link(temporary, file);
    return token;
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return null;
    // No hard links on this filesystem (FAT/exFAT, many SMB and FUSE mounts:
    // ENOTSUP, EPERM, ENOSYS, EXDEV). Fall back to an exclusive create of the
    // final name; the moment it is still empty is what the bounded re-read in
    // loadOrCreateServeToken covers.
    return (await createExclusive(file, token)) ? token : null;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

/**
 * Remove publication temp files (`<name>.<pid>.<hex>.tmp`) older than
 * STALE_TEMPORARY_MS. A live writer's temp file is milliseconds old.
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
  const now = Date.now();
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"))
      .map(async (name) => {
        const temporary = path.join(dir, name);
        try {
          if (now - (await lstat(temporary)).mtimeMs >= STALE_TEMPORARY_MS) await unlink(temporary);
        } catch {
          // Its writer or another sweeper removed it first.
        }
      }),
  );
}

/** Publish a complete owner-only file without replacing another creator's token. */
export async function loadOrCreateServeToken(
  file: string,
  { emptyWaitMs = EMPTY_WAIT_MS, link = hardLink }: { emptyWaitMs?: number; link?: LinkFn } = {},
): Promise<string> {
  await sweepStaleTemporaries(file);
  // Every retry below goes through this deadline: a path that reads as missing
  // yet cannot be created (a dangling symlink) must not spin.
  const deadline = Date.now() + emptyWaitMs;
  for (;;) {
    const onDisk = await readTrimmed(file);
    if (onDisk) return onDisk;
    if (onDisk === null) {
      const published = await publish(file, link);
      if (published) return published;
      // A rival published first; its file is normally complete.
      const winner = await readTrimmed(file);
      if (winner) return winner;
    }
    // Exists but empty: its creator has not written the token yet.
    if (Date.now() >= deadline)
      throw new Error(`Serve token file ${file} is empty; delete it and restart \`ay serve\``);
    await new Promise((resolve) => setTimeout(resolve, EMPTY_POLL_MS));
  }
}
