import { fstatSync } from "node:fs";

let stopped = false;
/** For the handler of a signal that ends the command: nobody waits for its output any more. */
export function stopOutput(): void {
  stopped = true;
}

/** Not a terminal, which has everything already, nor a file: on a full disk the end never comes. */
function isPiped(): boolean {
  try {
    const out = fstatSync(1);
    return out.isFIFO() || out.isSocket();
  } catch {
    return false; // closed
  }
}

/**
 * Ends the process once the reader of a pipe has all of stdout: `process.exit`
 * drops what the pipe had no room for (it takes 64 KB). Until then a signal ends
 * it at once, like any program that waits for its reader.
 *
 * Load this before the command runs: when that is done, its reader may be gone.
 */
export async function exitAfterOutput(code: number): Promise<never> {
  if (!stopped && isPiped()) {
    // The command's own handlers have nothing to stop any more.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(signal);
    // Nor do they decide the exit code, when nobody reads the rest.
    const { stdout } = process;
    stdout.removeAllListeners("error");
    // stderr may be the same pipe. bun does without this, and a pipe that it opens
    // stays non-blocking for the next command of the shell, which then loses output.
    if (!process.versions.bun) process.stderr.on("error", () => {});
    await new Promise<void>((done) => {
      stdout.on("error", () => done());
      // In bun only the end comes after what is still queued, and it leaves the
      // pipe open. In node it shuts a socket down, also for the next command of the
      // shell that has the same one; there an empty write comes after the others.
      if (process.versions.bun) stdout.end(() => done());
      else stdout.write("", () => done());
    });
  }
  process.exit(code);
}
