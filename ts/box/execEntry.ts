/**
 * Entry the `ay box` PATH shim runs: `<runtime> box-exec.js <cli> [args…]`.
 *
 * A separate entry, not a subcommand of ts/cli.ts, so the boxed
 * CLI's own flags (`claude --version`, `-h`) never reach agent-yes's fast
 * paths, and the native front door's rules for `ts/cli.ts` stay untouched.
 */
import { dropTheirs } from "../ownEnv.ts";
import { execBoxed } from "./run.ts";

// This runs outside the box, and bun has read the .env files of the directory again.
dropTheirs();

const [cli, ...args] = process.argv.slice(2);
if (!cli) {
  process.stderr.write("usage: box-exec <cli> [args…] (run by the ay box shim)\n");
  process.exit(2);
}
try {
  process.exit(await execBoxed(cli, args));
} catch (e) {
  process.stderr.write(`ay box: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
