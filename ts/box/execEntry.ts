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
import { execBoxed } from "./run.ts";

// This runs outside the box. The shim of an older version starts bun in the
// directory, and then bun has read the .env files there again.
dropTheirs();

const [cli, ...args] = process.argv.slice(process.argv[2] === "run" ? 3 : 2);
if (!cli) {
  process.stderr.write("usage: box-exec run <cli> [args…] (run by the ay box shim)\n");
  process.exit(2);
}
try {
  process.exit(await execBoxed(cli, args));
} catch (e) {
  process.stderr.write(`ay box: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
