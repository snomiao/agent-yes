import { parseCliArgs } from "./parseCliArgs.ts";
import { planClaudeStream } from "./stream/launch.ts";

/** What runs the agent a command line starts. */
export type LaunchRuntime = "rust" | "ts" | "stream";

// Every spelling by which a command line can move a launch off the Rust
// runner begins like this: the options `rust` and `stream` (yargs has no
// abbreviations, and neither option has an alias), negated or not, with a
// value or a dotted key or neither, and claude's `--output-format`. Where no
// argument begins so, the parser could only confirm the default, and a plain
// `ay --version` is spared the 15 ms or so that building the parser costs.
// This only decides whether to ask; what the answer is, the parser says
// (launchRuntime.spec.ts holds the two against each other).
const MAY_DECIDE = /^--(?:(?:no-)?(?:rust|stream)|output-format)/;

/**
 * Which runtime ts/cli.ts picks for the agent a command line starts (`argv` is
 * the whole process.argv): the TypeScript stream runner, the TypeScript loop,
 * or the Rust runner. For `--version`, which says what runs the agents.
 *
 * It is the launch's own decision, taken the launch's own way: parseCliArgs
 * and planClaudeStream, in the order cli.ts asks them. Searching the arguments
 * for `--no-rust` got three things wrong, each of which the parser knows:
 *
 *   --no-rust --rust        the last one counts: Rust
 *   claude --no-rust        after the CLI word a flag is the CLI's: Rust
 *   --stream claude         the stream runner, as for
 *   claude --output-format stream-json
 *
 * Asking is all it does. The parser runs quiet, so a command line that would
 * make a launch warn, print its help or stop says nothing here, and a launch's
 * flags it could not parse count as not given.
 *
 * One input of the launch is left out: `defaultArgs` in a config file, which
 * can add `--output-format stream-json` to every claude launch. Loading the
 * config reads three directories and reports a file it cannot parse, and a
 * version query must print its one line and nothing else.
 *
 * `--stream` names the stream runner whatever the CLI; with another CLI than
 * claude that launch stops with an error.
 */

export function launchRuntime(argv: string[]): LaunchRuntime {
  if (!argv.slice(2).some((arg) => MAY_DECIDE.test(arg))) return "rust";
  return parsedLaunchRuntime(argv);
}

/** launchRuntime without its shortcut: the parser is always asked. */
export function parsedLaunchRuntime(argv: string[]): LaunchRuntime {
  let config: ReturnType<typeof parseCliArgs>;
  try {
    config = parseCliArgs(argv, undefined, { quiet: true });
  } catch {
    // Nothing a launch could be read from: what a launch does unless told.
    return "rust";
  }
  if (config.stream) return "stream";
  if (planClaudeStream(config.cli, config.nativeArgs, config.explicitPrompt)) return "stream";
  return config.useRust ? "rust" : "ts";
}
