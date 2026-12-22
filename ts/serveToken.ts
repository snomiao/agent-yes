// Cross-runtime token publication, mirrored in rs/src/serve/token.rs: every
// loader (TypeScript or Rust, in any process) ends up with the one token on
// disk.
//
// A publisher writes and syncs a private temp file, then makes it the final
// name with `link`. Where that fails it creates the final name exclusively
// instead (createFinal). Both are create-if-absent, so no publisher, on either
// path, ever replaces a token another one has published.
import { randomBytes } from "node:crypto";
import { link as hardLink, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

// How long a loader waits on a token file that exists but is still empty: the
// exclusive-create fallback (or an older writer) shows one between its create
// and its write. A file still empty after this was left by a writer that died.
const WAIT_MS = 2_000;
const POLL_MS = 20;
// A publication temp file older than this whose writer is gone was left by a
// crash before its cleanup. After a successful link it is a second name for the
// live token, so it must not outlive a rotation that deletes the token.
const STALE_TEMPORARY_MS = 60_000;

/**
 * What a liveness probe established about a pid. Only "gone" counts as dead: a
 * publisher we cannot inspect may still be mid-publish.
 */
type PidState = "alive" | "gone" | "unknown";

type FileHandle = Awaited<ReturnType<typeof open>>;

/** The filesystem and process steps tests replace to force failures and interleavings. */
interface Ops {
  link: (from: string, to: string) => Promise<void>;
  write: (handle: FileHandle, token: string) => Promise<void>;
  sync: (handle: FileHandle) => Promise<void>;
  pidState: (pid: number) => PidState;
}

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

/**
 * Signal 0 only checks that the pid exists. ESRCH is the one answer that says
 * it is gone; EPERM (alive, someone else's; on Windows also an access-denied
 * OpenProcess) and anything else leave it unknown.
 */
function probePid(pid: number): PidState {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return errnoCode(error) === "ESRCH" ? "gone" : "unknown";
  }
}

const REAL: Ops = {
  link: hardLink,
  write: (handle, token) => handle.writeFile(token),
  sync: (handle) => handle.sync(),
  pidState: probePid,
};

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

/** Open `file` for writing only if it does not exist yet, owner-only. null: it exists. */
async function createExclusive(file: string): Promise<FileHandle | null> {
  try {
    return await open(file, "wx", 0o600);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") return null;
    throw error;
  }
}

/**
 * Write `token` to a fresh private temp file next to `file`, synced. Nothing
 * takes it for the token until it is linked into place, so a failure here
 * publishes nothing. null: its random name collided.
 */
async function writeTemporary(file: string, token: string, ops: Ops): Promise<string | null> {
  const temporary = `${file}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  const handle = await createExclusive(temporary);
  if (!handle) return null;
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

/**
 * The fallback for ANY `link` error other than EEXIST: mainly no hard links
 * (FAT/exFAT, many SMB and FUSE mounts), but also EIO, EDQUOT or a Windows
 * sharing violation from an antivirus scan. Create the final name exclusively
 * and write the token into it. Like `link` it is create-if-absent, so mixed
 * link and fallback publishers converge on whichever created the file first.
 *
 * Known, accepted limit: during the write of these ~40 bytes, a reader could
 * see a partial token (an empty file is waited for). That can happen only when
 * this fallback runs, so mostly on filesystems without hard links, and it is no
 * worse than before atomic publication. Once the token is visible it may have been read, so a failed
 * sync keeps it (durability, not correctness); only a failed write removes the
 * file, which would otherwise hold a broken token.
 */
async function createFinal(file: string, token: string, ops: Ops): Promise<boolean> {
  const handle = await createExclusive(file);
  if (!handle) return false;
  let written = false;
  try {
    await ops.write(handle, token);
    written = true;
    await ops.sync(handle).catch(() => {});
  } finally {
    try {
      await handle.close();
    } finally {
      if (!written) await unlink(file).catch(() => {});
    }
  }
  return true;
}

/** Publish a fresh token at `file` unless a rival got there first (null). */
async function publish(file: string, ops: Ops): Promise<string | null> {
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomBytes(20).toString("hex");
  const temporary = await writeTemporary(file, token, ops);
  if (!temporary) return null; // go around again
  try {
    try {
      await ops.link(temporary, file);
      return token;
    } catch (error) {
      if (errnoCode(error) === "EEXIST") return null;
    }
    return (await createFinal(file, token, ops)) ? token : null;
  } finally {
    await unlink(temporary).catch(() => {});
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
 * Remove publication temp files (`<name>.<pid>.<hex>.tmp`) whose writer is
 * confirmed gone and that are older than STALE_TEMPORARY_MS. A writer that may
 * be alive keeps its file however old (it may be paused mid-publish), and so
 * does one whose pid cannot be read.
 */
async function sweepStaleTemporaries(file: string, ops: Ops): Promise<void> {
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
        const match = /^([0-9]+)\.([0-9a-f]{24})$/i.exec(name.slice(prefix.length, -4));
        if (!match) return;
        const pid = Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid > 0xffffffff) return;
        if (ops.pidState(pid) !== "gone") return;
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
  await sweepStaleTemporaries(file, ops);
  // Every retry below goes through this deadline: a path that reads as missing
  // yet cannot be created (a dangling symlink) must not spin.
  const deadline = Date.now() + waitMs;
  for (;;) {
    let onDisk = await readTrimmed(file);
    if (onDisk === null) {
      const published = await publish(file, ops);
      if (published) return published;
      onDisk = await readTrimmed(file); // a rival published first
    }
    if (onDisk) return onDisk;
    // Empty: its writer has not written yet. Missing again: a path that
    // cannot be created, such as a dangling symlink.
    if (Date.now() >= deadline) {
      const why = onDisk === null ? "reads as missing but cannot be created" : "is empty";
      throw new Error(`Serve token file ${file} ${why}; delete it and restart \`ay serve\``);
    }
    await sleep(POLL_MS);
  }
}
