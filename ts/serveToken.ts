import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";

/** A read must never mint a credential or accept an empty one. */
export async function readServeToken(file: string): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Publish a complete owner-only file without replacing another creator's token. */
export async function loadOrCreateServeToken(file: string): Promise<string> {
  const existing = await readServeToken(file);
  if (existing) return existing;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  const token = randomBytes(20).toString("hex");
  let created = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(token);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      // Unlike rename, link never replaces a destination created by a rival.
      // Unlike opening the final name with wx, it never exposes an empty file.
      await link(temporary, file);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const winner = await readServeToken(file);
      if (!winner) throw new Error("Serve token file is empty; refusing to replace it");
      return winner;
    }
  } finally {
    if (created) await unlink(temporary).catch(() => {});
  }
}
