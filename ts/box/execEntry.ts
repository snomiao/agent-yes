/**
 * Entry the `ay box` PATH shim runs: `<runtime> box-exec.js run <cli> [args…]`,
 * in the root directory (ts/box/outside.ts). What is mounted, the record of the
 * run says. The shim of an older version leaves out `run` and starts it in the
 * folder of the run; an older version of this file takes `run` for a CLI that it
 * does not know, where it would have mounted the root directory.
 *
 * A separate entry, not a subcommand of ts/cli.ts, so the boxed
 * CLI's own flags (`claude --version`, `-h`) never reach agent-yes's fast
 * paths, and the native front door's rules for `ts/cli.ts` stay untouched.
 */
import { dropTheirs } from "../ownEnv.ts";
import { execBoxed, pruneAfter } from "./run.ts";

// This runs outside the box. The shim of an older version starts bun in the
// directory, and then bun has read the .env files there again.
dropTheirs();

const [cli, ...args] = process.argv.slice(process.argv[2] === "run" ? 3 : 2);
// Started detached by a hand-back with --prune-on-exit (see pruneAfterOwner in run.ts).
if (cli === "--prune-after") {
  await pruneAfter(args[0]!, Number(args[1])).catch(() => undefined);
  process.exit(0);
}
if (!cli) {
  process.stderr.write("usage: box-exec run <cli> [args…] (run by the ay box shim)\n");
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
