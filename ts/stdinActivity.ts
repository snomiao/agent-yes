import { mkdir, readFile, writeFile } from "fs/promises";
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

/** Stamp the delivered-input marker (unix-ms). Best-effort. */
export async function touchInputActivity(pid: number, now = Date.now()): Promise<void> {
  try {
    const file = inputActivityFile(pid);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, String(now));
  } catch {
    // best-effort
  }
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
