import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GlobalPidRecord } from "./globalPidIndex.ts";

const marker = ".ay-sender";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

// Nested agents get siblings so their socket paths do not grow with depth.
function baseDir(root: string) {
  return /^ay[a-zA-Z0-9]{6,8}$/.test(path.basename(root)) && existsSync(path.join(root, marker))
    ? path.dirname(root)
    : root;
}

/** Wrap a synchronous PTY spawn. Only the child receives the new TMPDIR.
 * A marker is a bearer capability within the local account, not isolation
 * against other processes with permission to read that account's files. */
export function spawnWithSender<T extends { pid: number; onExit(cb: () => void): unknown }>(
  env: Record<string, string>,
  spawn: (childEnv: Record<string, string>) => T,
  root = tmpdir(),
) {
  if (process.platform === "win32") return { child: spawn(env), senderTokenHash: null };
  let dir: string;
  const base = baseDir(root);
  try {
    dir = mkdtempSync(path.join(base, "ay"));
  } catch {
    // Never pass the parent's marker to a new agent on setup failure.
    return { child: spawn({ ...env, TMPDIR: base }), senderTokenHash: null };
  }
  const file = path.join(dir, marker);
  let closed = false;
  function dispose() {
    if (closed) return;
    closed = true;
    process.off("exit", dispose);
    try {
      unlinkSync(file);
    } catch {}
    // Other temporary files may still belong to running descendants.
    try {
      rmdirSync(dir);
    } catch {}
  }
  process.once("exit", dispose);
  try {
    const child = spawn({ ...env, TMPDIR: dir });
    child.onExit(dispose);
    try {
      const token = randomBytes(32).toString("hex");
      writeFileSync(file, JSON.stringify({ wrapper_pid: process.pid, pid: child.pid, token }), {
        flag: "wx",
        mode: 0o600,
      });
      return { child, senderTokenHash: digest(token) };
    } catch {
      return { child, senderTokenHash: null };
    }
  } catch (error) {
    dispose();
    throw error;
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Only consult global registrations. Never accept a verifier from a checkout. */
export function capabilitySender(records: GlobalPidRecord[], dir = process.env.TMPDIR) {
  if (!dir || !path.isAbsolute(dir) || !process.getuid) return null;
  try {
    const parent = lstatSync(path.resolve(dir));
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700)
      return null;
    const fd = openSync(
      path.join(dir, marker),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== parent.uid ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size > 256
      )
        return null;
      const { pid, wrapper_pid, token } = JSON.parse(readFileSync(fd, "utf8"));
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        !Number.isSafeInteger(wrapper_pid) ||
        wrapper_pid <= 0 ||
        typeof token !== "string" ||
        !/^[0-9a-f]{64}$/.test(token)
      )
        return null;
      const record = records.find((r) => r.pid === pid && r.wrapper_pid === wrapper_pid);
      if (!record || record.status === "exited" || record.sender_token_hash !== digest(token))
        return null;
      return alive(wrapper_pid) && (pid === wrapper_pid || alive(pid)) ? record : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
