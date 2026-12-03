// CI-only bounded read adapter. Production callers always use the 15s limit.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function transientReadError(message) {
  const status = /HTTP(?:\/\S+)?[\s:]+(403|429|5[0-9][0-9])\b/i.exec(message)?.[1];
  return (
    status !== undefined &&
    (status !== "403" || /rate[ -]?limit exceeded|secondary rate[ -]?limit/i.test(message))
  );
}
export function readGh(args, { timeoutMs = 15_000 } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000)
    throw new Error("Invalid read deadline");
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = spawnSync("gh", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error)
      throw new Error(
        result.error.code === "ETIMEDOUT"
          ? "GitHub read timed out"
          : "GitHub read could not complete",
      );
    if (result.status === 0) return result.stdout;
    const message = result.stderr || result.stdout || "GitHub read failed";
    if (!transientReadError(message) || attempt === 5) throw new Error(message);
    console.error(`Transient GitHub read error; retry ${attempt}/5 in 30s`);
    if (spawnSync("sleep", ["30"]).status !== 0) throw new Error("Read retry delay failed");
  }
  throw new Error("GitHub read retry limit reached");
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(readGh(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
