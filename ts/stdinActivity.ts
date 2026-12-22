import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { agentYesHome } from "./agentYesHome.ts";

/** Path of the meaningful-input marker for an agent: `activity/<pid>.stdin`. */
export function stdinActivityFile(pid: number): string {
  return path.resolve(agentYesHome(), "activity", `${pid}.stdin`);
}

/**
 * Stamp the meaningful-input marker (unix-ms) for an agent. Called when real
 * input is delivered (`ay send`, the console composer, terminal keystrokes) —
 * never for terminal auto-replies — so every idle clock (`ay ls` local and
 * `/api/ls`, TS and Rust) agrees that a quiet agent was just fed input.
 * Best-effort: a failed write only means a stale hint.
 */
export async function touchStdinActivity(pid: number, now = Date.now()): Promise<void> {
  try {
    const file = stdinActivityFile(pid);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, String(now));
  } catch {
    // best-effort
  }
}
