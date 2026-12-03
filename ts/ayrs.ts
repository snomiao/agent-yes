/**
 * `ayrs`, the npm package's command for the Rust serve daemon, while the
 * command is not the native binary itself (see ts/nativeLauncher.cjs): its
 * first run, a release without npm platform packages, `--omit=optional`, a
 * pnpm or yarn shim, or `AGENT_YES_NO_NATIVE_LINK=1`.
 *
 * Runs this version's ayrs (from the platform package, a dev build, or the
 * release download, fetched now when missing) with this process's stdio and
 * exits with its exit code. The terminal delivers Ctrl+C to the child as
 * well, so this process ignores it and waits for the child to finish.
 */
import { spawn } from "node:child_process";
import { ensureAyrsBinary } from "./rustBinary.ts";

const ayrs = await ensureAyrsBinary();
if (!ayrs) {
  console.error(
    "ayrs: this version's Rust serve daemon was not found and could not be downloaded.",
  );
  process.exit(1);
}
const child = spawn(ayrs, process.argv.slice(2), { stdio: "inherit" });
const on = (signal: NodeJS.Signals, listener: () => void) => {
  try {
    process.on(signal, listener);
  } catch {
    /* not a signal this platform has */
  }
};
on("SIGINT", () => {});
on("SIGQUIT", () => {});
on("SIGTERM", () => child.kill("SIGTERM"));
on("SIGHUP", () => child.kill("SIGHUP"));
child.on("error", (err) => {
  console.error(`ayrs: cannot start ${ayrs}: ${err.message}`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  if (code !== null) process.exit(code);
  // Die of the same signal, so the shell sees what the child died of.
  process.removeAllListeners(signal!);
  process.kill(process.pid, signal!);
});
