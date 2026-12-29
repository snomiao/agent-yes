/**
 * Entry the `ay box` PATH shim runs: `<runtime> box-exec.js <cli> [args…]`.
 *
 * A separate entry, not a subcommand of ts/cli.ts, so the boxed
 * CLI's own flags (`claude --version`, `-h`) never reach agent-yes's fast
 * paths, and the native front door's rules for `ts/cli.ts` stay untouched.
 */
import { dropTheirs } from "../ownEnv.ts";
import { execBoxed, pruneAfter } from "./run.ts";

// This runs outside the box, and bun has read the .env files of the directory again.
dropTheirs();

const [cli, ...args] = process.argv.slice(2);
// Started detached by a hand-back with --prune-on-exit (see pruneAfterOwner in run.ts).
if (cli === "--prune-after") {
  await pruneAfter(args[0]!, Number(args[1])).catch(() => undefined);
  process.exit(0);
}
if (!cli) {
  process.stderr.write("usage: box-exec <cli> [args…] (run by the ay box shim)\n");
  process.exit(2);
}
try {
  process.exit(await execBoxed(cli, args));
} catch (e) {
  // "cannot start:" is a fatal pattern of the boxed CLIs (rs/default.config.yaml):
  // the runner then ends the run instead of restarting a box that cannot start.
  // It must be read before the exit is seen, or the runner takes it for a crash.
  process.stderr.write(`ay box: cannot start: ${e instanceof Error ? e.message : String(e)}\n`);
  await new Promise((r) => setTimeout(r, 1500));
  process.exit(1);
}
