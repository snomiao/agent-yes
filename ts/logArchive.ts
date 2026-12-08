import {
  closeSync,
  mkdirSync,
  openSync,
  writeFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  unlinkSync,
} from "node:fs";
import { open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { lock } from "proper-lockfile";

/** UTC millisecond stem, reserved by a permanent metadata file across runtimes. */
export function createSessionLogBase(dir: string, pid: number, startedAt = Date.now()): string {
  mkdirSync(dir, { recursive: true });
  for (let offset = 0; offset < 10_000; offset++) {
    const stamp = new Date(startedAt + offset).toISOString().replace(/[-:]/g, "").replace("T", ".");
    const base = path.join(dir, stamp);
    let fd: number;
    try {
      fd = openSync(`${base}.session.json`, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    if ([".raw.log", ".raw.log.gz", ".log"].some((suffix) => existsSync(base + suffix))) {
      closeSync(fd);
      unlinkSync(`${base}.session.json`);
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, pid, started_at: startedAt }));
    } finally {
      closeSync(fd);
    }
    return base;
  }
  throw new Error("Could not reserve a unique session timestamp");
}

export async function logOwner(file: string): Promise<number | null> {
  const stem = path
    .basename(file)
    .replace(/\.(?:raw\.log(?:\.gz)?|lines\.log|debug\.log|log)$/, "");
  if (/^\d+$/.test(stem)) return Number(stem);
  if (!/^\d{8}\.\d{6}\.\d{3}Z$/.test(stem)) return null;
  try {
    const record = JSON.parse(
      await readFile(path.join(path.dirname(file), `${stem}.session.json`), "utf8"),
    );
    return Number.isSafeInteger(record.pid) && record.pid > 0 ? record.pid : null;
  } catch {
    return null;
  }
}

/** Preserve all replay bytes when a final viewport cannot stand in for history. */
export async function archiveLog(
  raw: string,
  rendered: string,
  preserveRaw: boolean,
): Promise<string> {
  if (!raw.endsWith(".raw.log")) throw new Error("Not a raw session log");
  const target = raw.replace(/\.raw\.log$/, ".log");
  preserveRaw ||= !rendered.trim();
  if (preserveRaw) {
    const tmp = `${raw}.gz.${process.pid}.tmp`;
    await pipeline(createReadStream(raw), createGzip(), createWriteStream(tmp));
    const handle = await open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, `${raw}.gz`);
    rendered =
      "[Final terminal view; complete terminal replay is preserved in the sibling .raw.log.gz file.]\n\n" +
      rendered;
  }
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, rendered);
  const handle = await open(tmp, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
  await unlink(raw);
  return target;
}

/** One workspace, no registry dependency. Missing exit records are not crashes. */
export async function compactWorkspaceLogs(
  cwd: string,
  now = Date.now(),
): Promise<{ files: number; savedBytes: number }> {
  const dir = path.resolve(cwd, ".agent-yes");
  const result = { files: 0, savedBytes: 0 };
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".raw.log")) continue;
    const raw = path.join(dir, entry.name);
    const pid = await logOwner(raw);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lock(raw, { realpath: false, retries: 0 });
      const before = await stat(raw);
      if (now - before.mtimeMs < 300_000) continue;
      const rendered = await archiveLog(raw, "Exit details unavailable (orphaned log).\n", true);
      const { readGlobalPids, updateGlobalPidStatus } = await import("./globalPidIndex.ts");
      const records = await readGlobalPids();
      for (const record of records) {
        if (record.log_file === raw)
          await updateGlobalPidStatus(record.pid, { log_file: rendered });
      }
      result.files++;
      result.savedBytes +=
        before.size - (await stat(`${raw}.gz`)).size - (await stat(rendered)).size;
    } catch {
      /* Best effort: unfinished archives leave the raw file available. */
    } finally {
      await release?.();
    }
  }
  return result;
}
