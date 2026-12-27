import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";

/**
 * Marker for AUTOMATED delivered input (`ay send`, the console composer, stream
 * sends): `activity/<pid>.input`. Deliberately separate from `activity/<pid>.stdin`,
 * which is strictly real human terminal typing — `isUserTyping()` reads only
 * `.stdin`, so automated sends never trip the typing badge or send backoff.
 * Idle clocks use the max of the two.
 */
export function inputActivityFile(pid: number): string {
  return path.resolve(agentYesHome(), "activity", `${pid}.input`);
}

let markers = 0;

/**
 * Stamp a marker with the time. Best-effort. The file is replaced and not
 * rewritten: `ay send` waits while the user types, and one that read an empty
 * file would take it for nobody typing. (touch_stdin_activity in rs/src/fifo.rs.)
 */
export async function writeMarker(file: string, now: number): Promise<void> {
  const next = `${file}.${process.pid}-${markers++}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(next, String(now));
    await rename(next, file);
  } catch {
    // Windows does not replace a file that is being read.
    await unlink(next).catch(() => {});
    await writeFile(file, String(now)).catch(() => {});
  }
}

/** Stamp the delivered-input marker (unix-ms). Best-effort. */
export async function touchInputActivity(pid: number, now = Date.now()): Promise<void> {
  await writeMarker(inputActivityFile(pid), now);
}

/** Epoch-ms of the last delivered automated input, or null. */
export async function lastInputAt(pid: number): Promise<number | null> {
  const raw = await readFile(inputActivityFile(pid), "utf-8").catch(() => null);
  if (raw === null) return null;
  const ms = Number(raw.trim());
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Newest of the human-typed (`.stdin`) and automated (`.input`) timestamps, or null. */
export function newestInputAt(stdinAt: number | null, inputAt: number | null): number | null {
  if (stdinAt === null) return inputAt;
  if (inputAt === null) return stdinAt;
  return Math.max(stdinAt, inputAt);
}
