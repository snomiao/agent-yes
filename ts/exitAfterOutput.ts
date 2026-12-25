import { fstatSync } from "node:fs";

/**
 * Ends the process once the reader of a pipe has all of stdout: `process.exit`
 * drops what the pipe had no room for (it takes 64 KB).
 *
 * Only for a pipe: on a full disk the end of the output never comes.
 */
export async function exitAfterOutput(code: number): Promise<never> {
  let piped = false;
  try {
    const out = fstatSync(1);
    piped = out.isFIFO() || out.isSocket();
  } catch {} // closed
  if (piped)
    await new Promise<void>((done) => {
      process.stdout.on("error", () => done()); // nobody reads it any more
      process.stdout.end(() => done());
    });
  process.exit(code);
}
