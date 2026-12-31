import { CODEX_BOOLEAN_FLAGS } from "./codexFlags.ts";
import ms from "ms";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { invokedCliName } from "./invokedCli.ts";

/**
 * The yargs instance that reads an agent-yes command line: every option the
 * launcher defines, and nothing parsed yet. `parseCliArgs` parses with it.
 * Exported for what has to know the launcher's own options without running a
 * command line: `agentYesFlagNames`, and the reference implementation of the
 * native front door, which takes its table of known flags from the very
 * instance the launcher parses with.
 */
export function buildParser(argv: string[], supportedClis?: readonly string[]) {
  // The agent CLI implied by the invoked binary name (cy/claude-yes → claude),
  // or undefined for the generic ay/agent-yes manager entry.
  const cliName = invokedCliName(argv);

  // Parse args with yargs (same logic as cli.ts:16-73)
  const yargsInstance = yargs(hideBin(argv))
    // Everything after the CLI name is the wrapped CLI's territory — by
    // design, agent-yes never claims flags there (so `ay claude -c` reaches
    // claude). agent-yes's own flags go BEFORE the CLI name.
    .usage("Usage: $0 [agent-yes args] [cli] [agent-cli args] [--] [prompts...]")
    .example(
      "$0 --timeout=30s claude -- solve all todos in my codebase, commit one by one",
      "Run Claude with a 30 seconds idle timeout (will type /exit when timeout), everything after `--` will be treated as the prompt",
    )
    .example(
      'gh-live tail --since=-30m | $0 codex "explain these events"',
      "Pipe text in: it reaches the agent with the prompt in one first message, later lines stream in as messages, and you can still type to the agent (AGENT_YES_STDIN=raw keeps the old raw-bytes behaviour, AGENT_YES_STDIN=off ignores the pipe)",
    )
    .example(
      "$0 claude --stdpush",
      "Run Claude with external stdin input enabled via --append-prompt",
    )
    // TODO: add a --docker option, will tell cli.ts to start docker process with tty and handles all stdio forwarding

    .option("worktree", {
      type: "string",
      description: "Run in a named git worktree under .agent-yes/.worktrees",
    })
    .option("stream", {
      type: "boolean",
      default: false,
      description: "Run Claude using the stream JSON protocol (TypeScript runtime)",
    })
    .option("robust", {
      type: "boolean",
      default: true,
      description: "re-spawn Claude with --continue if it crashes, only works for claude yet",
      alias: "r",
    })
    .option("attach", {
      type: "boolean",
      default: false,
      description:
        "Run the agent in the foreground even when stdout is not a TTY (disables fork-by-default; also AGENT_YES_ATTACH=1).",
      alias: "foreground",
    })
    .option("detach", {
      type: "boolean",
      default: false,
      description:
        "Start the agent in the background and return immediately (prints its pid and how to drive it) — e.g. when spawning over ssh. Rust runtime only.",
    })
    .option("logFile", {
      type: "string",
      description: "Rendered log file to write to.",
    })
    .option("prompt", {
      type: "string",
      description: "Prompt to send to Claude (also can be passed after --)",
      alias: "p",
    })
    .option("verbose", {
      type: "boolean",
      description: "Enable verbose logging, will emit ./agent-yes.log",
      default: false,
    })
    .option("use-skills", {
      type: "boolean",
      description:
        "Prepend SKILL.md header from current directory to the prompt (helpful for non-Claude agents)",
      default: false,
    })
    .option("swarm-hint", {
      type: "boolean",
      description:
        "Inject peer discovery hint into agent system prompt when other agents are running (use --no-swarm-hint to opt out)",
      default: true,
    })
    .option("timeout", {
      type: "string",
      description: 'Exit after a period of inactivity, e.g., "5s" or "1m"',
      alias: ["t", "idle-timeout"],
    })
    .option("exit-on-idle", {
      type: "string",
      deprecated: "use --timeout instead",
      alias: "e", // keep for backward compatibility, will be removed in future major versions
    })
    .option("idle", {
      type: "string",
      description: 'short idle time, will perform idle action when reached, e.g., "5s" or "1m"',
      alias: "i", // keep for backward compatibility, will be removed in future major versions
    })
    .option("idle-action", {
      type: "string",
      description:
        'Idle action to perform when idle time is reached, e.g., "/exit" or "check TODO.md"',
      alias: "ia",
    })
    .option("queue", {
      type: "boolean",
      description:
        "Queue Agent Commands when spawning multiple agents in the same directory/repo, can be disabled with --no-queue",
      default: false,
    })
    .option("install", {
      type: "boolean",
      description: "Automatically Install/Update the CLI if not found or outdated",
      default: false,
    })
    .option("continue", {
      type: "boolean",
      description:
        "Resume previous session in current cwd if any, note: will exit if no previous session found",
      default: false,
      alias: "c",
    })
    .option("append-prompt", {
      type: "string",
      description: "Send a prompt to the active agent's stdin in current directory",
    })
    .option("stdpush", {
      type: "boolean",
      description:
        "Enable external input stream to push additional data to stdin (default: true; pass --no-stdpush to disable). Required for `ay send` to deliver messages to this agent.",
      default: true,
      alias: ["ipc", "fifo"], // backward compatibility
    })
    .option("profile", {
      type: "string",
      requiresArg: true,
      description: "Select a Claude or agy profile name, or a registered Codex alias or email",
    })
    .option("auto", {
      type: "string",
      description:
        "Control auto-yes mode: 'yes' to auto-approve prompts (default), 'no' to start in manual mode. Press Ctrl+Y during the session to toggle at any time.",
      choices: ["yes", "no"] as const,
      default: "yes",
    })
    .option("yes", {
      type: "boolean",
      description:
        "Pass the CLI's 'yolo' flag (claude: --dangerously-skip-permissions; codex: --dangerously-bypass-approvals-and-sandbox)",
      default: false,
      alias: "y",
    })
    .option("tray", {
      type: "boolean",
      description: "Show a system tray icon with running agent count (macOS/Windows only)",
      default: false,
    })
    .option("rust", {
      type: "boolean",
      description: "Use the Rust implementation (enabled by default, use --no-rust for TypeScript)",
      default: true,
    })
    .option("swarm", {
      type: "string",
      description: `Enable swarm mode for multi-agent P2P networking (requires --rust).
        Formats:
          --swarm my-project       Topic name (LAN auto-discovery)
          --swarm ABC-123          Room code (6-char, easy to share)
          --swarm "ay://..."       Swarm URL (for internet)
          --swarm "/ip4/..."       Raw multiaddr (direct connect)`,
    })
    .option("experimental-swarm", {
      type: "boolean",
      description: "Deprecated: use --swarm instead",
      default: false,
      hidden: true,
    })
    .option("swarm-topic", {
      type: "string",
      description: "Deprecated: use --swarm <topic> instead",
      default: "agent-yes-swarm",
      hidden: true,
    })
    .option("swarm-listen", {
      type: "string",
      description: "Deprecated: use ay:// URL with listen param",
      hidden: true,
    })
    .option("swarm-bootstrap", {
      type: "array",
      description: "Deprecated: use --swarm ay://...?peer=... instead",
      default: [] as string[],
      hidden: true,
    })
    .positional("cli", {
      describe: "The AI CLI to run, e.g., claude, codex, copilot, cursor",
      type: "string",
      choices: supportedClis as string[] | undefined,
      demandOption: false,
      default: cliName,
    })
    .help()
    .version(false) // Disable yargs default version handling
    .option("version", {
      type: "boolean",
      description: "Show version number",
      alias: "v",
    })
    .parserConfiguration({
      "unknown-options-as-args": true,
      "halt-at-non-option": true,
      // Keep positional tokens verbatim: `1.0` must not become `1`, or its position
      // in raw argv (the prompt boundary) can no longer be found.
      "parse-positional-numbers": false,
    });
  return yargsInstance;
}

/** Every option name of `parser`, canonical names and aliases, without the leading `--`. */
function optionNames(parser: ReturnType<typeof buildParser>): string[] {
  // getOptions is not in yargs' types.
  const options = (
    parser as unknown as {
      getOptions(): { alias?: Record<string, string[]>; key?: Record<string, unknown> };
    }
  ).getOptions();
  return Object.entries(options.alias ?? {})
    .flatMap(([key, aliases]) => [key, ...aliases])
    .concat(Object.keys(options.key ?? {}));
}

/** Names (canonical + aliases, no leading dashes) of options that take a separate value. */
function valueOptionNames(parser: ReturnType<typeof buildParser>): Set<string> {
  const options = (
    parser as unknown as {
      getOptions(): { alias?: Record<string, string[]>; string?: string[] };
    }
  ).getOptions();
  const names = new Set<string>(["cli"]);
  for (const key of options.string ?? []) {
    names.add(key);
    for (const alias of options.alias?.[key] ?? []) names.add(alias);
  }
  return names;
}

function booleanOptionNames(parser: ReturnType<typeof buildParser>): Set<string> {
  const options = (
    parser as unknown as {
      getOptions(): { alias?: Record<string, string[]>; boolean?: string[] };
    }
  ).getOptions();
  const names = new Set<string>();
  for (const key of options.boolean ?? []) {
    names.add(key);
    for (const alias of options.alias?.[key] ?? []) names.add(alias);
  }
  return names;
}

/**
 * Index in `rawArgs` of the first positional word, skipping wrapper options and the
 * values they consume (`--prompt exec exec --json` → the second `exec`). Undefined
 * when no positional is found before `--`.
 */
function findFirstPositional(
  rawArgs: string[],
  valueOptions: ReadonlySet<string>,
  booleanOptions: ReadonlySet<string> = new Set(),
): number | undefined {
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg === "-") return i;
    if (arg.includes("=")) continue;
    const name = arg.replace(/^-+/, "");
    if (valueOptions.has(name)) i++; // its value is not a positional
    // An explicit `--robust false` is the flag's value, not the CLI name.
    else if (booleanOptions.has(name) && (rawArgs[i + 1] === "true" || rawArgs[i + 1] === "false"))
      i++;
  }
  return undefined;
}

const CODEX_SUBCOMMANDS = ["resume", "exec", "app-server"];

/**
 * Where a native Codex subcommand starts in `raw`, after any global options in front of it
 * (`ay codex --model m exec --json …`). Scans from `from`: a flag is skipped together with its
 * value (a separate bare word) unless it is `--flag=value` or a Codex boolean; in the
 * `--cli=codex` form the wrapper's own options (and their values) are skipped too. The first
 * bare word decides: a subcommand word, or nothing (it is the prompt). `--` ends the search.
 */
function locateCodexSubcommand(
  raw: string[],
  from: number,
  wrapper?: { valueOpts: ReadonlySet<string>; boolOpts: ReadonlySet<string> },
): number | undefined {
  for (let i = from; i < raw.length; i++) {
    const arg = raw[i]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg === "-") return CODEX_SUBCOMMANDS.includes(arg) ? i : undefined;
    if (arg.includes("=")) continue;
    const name = arg.replace(/^-+/, "");
    if (wrapper?.valueOpts.has(name)) {
      i++;
      continue;
    }
    if (wrapper?.boolOpts.has(name) || CODEX_BOOLEAN_FLAGS.has(arg)) continue;
    // An unknown flag takes the next bare word as its value.
    const next = raw[i + 1];
    if (next !== undefined && !next.startsWith("-")) i++;
  }
  return undefined;
}

/**
 * The tokens of `raw` before the subcommand that belong to the wrapped CLI: everything
 * from `from`, minus (in the `--cli=codex` form) the wrapper's own options and values.
 */
function codexPrefixArgs(
  raw: string[],
  from: number,
  to: number,
  wrapper?: { valueOpts: ReadonlySet<string>; boolOpts: ReadonlySet<string> },
): string[] {
  const out: string[] = [];
  for (let i = from; i < to; i++) {
    const arg = raw[i]!;
    const name = arg.replace(/^-+/, "");
    if (wrapper && arg.startsWith("-") && !arg.includes("=")) {
      if (wrapper.valueOpts.has(name)) {
        i++;
        continue;
      }
      if (wrapper.boolOpts.has(name)) continue;
    } else if (wrapper && arg.startsWith("-") && arg.includes("=")) {
      // `--cli=codex` / `--yes=false`: a wrapper option written with `=`, value or boolean.
      const key = arg.slice(0, arg.indexOf("=")).replace(/^-+/, "");
      if (wrapper.valueOpts.has(key) || wrapper.boolOpts.has(key)) continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * Index of the `resume` / `review` word nested behind `exec`, past exec's own options
 * (`exec --sandbox workspace-write --json resume --last`), or undefined when the first bare
 * word after them is not one (or `--` comes first). A flag takes the next bare word as its
 * value unless it is `--flag=value` or a Codex boolean.
 */
function locateNestedExecSubcommand(raw: string[], from: number): number | undefined {
  for (let i = from; i < raw.length; i++) {
    const arg = raw[i]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg === "-")
      return arg === "resume" || arg === "review" ? i : undefined;
    if (arg.includes("=") || CODEX_BOOLEAN_FLAGS.has(arg)) continue;
    const next = raw[i + 1];
    if (next !== undefined && !next.startsWith("-")) i++;
  }
  return undefined;
}

type CodexSub = { pos: number; base: number; viaFlag: boolean };

/** Where the native Codex subcommand sits in `raw` for this launch form, if there is one. */
function codexSubLocation(
  raw: string[],
  cliValue: string,
  invoked: string | undefined,
  valueOpts: ReadonlySet<string>,
  boolOpts: ReadonlySet<string>,
): CodexSub | undefined {
  const isCodexName = (v: string) => v === "codex" || v.startsWith("codex-");
  const wrapper = { valueOpts, boolOpts };
  if (invoked) {
    // `codex-yes exec --json …`: the binary already names the CLI, so the subcommand is
    // found from the first argument on, past the wrapper's own options.
    if (!isCodexName(invoked.replace(/-yes$/, ""))) return undefined;
    const pos = locateCodexSubcommand(raw, 0, wrapper);
    return pos === undefined ? undefined : { pos, base: 0, viaFlag: true };
  }
  if (cliValue) {
    if (!isCodexName(cliValue)) return undefined;
    const pos = locateCodexSubcommand(raw, 0, wrapper);
    return pos === undefined ? undefined : { pos, base: 0, viaFlag: true };
  }
  const sel = findFirstPositional(raw, valueOpts, boolOpts);
  if (sel === undefined || !isCodexName(raw[sel]!.replace(/-yes$/, ""))) return undefined;
  const pos = locateCodexSubcommand(raw, sel + 1);
  return pos === undefined ? undefined : { pos, base: sel + 1, viaFlag: false };
}

/**
 * Every option name agent-yes defines, canonical names and aliases, without
 * the leading `--`, each once: `timeout`, `t`, `idle-timeout`, …. They are the
 * same for every command line.
 */
export function agentYesFlagNames(): string[] {
  return [...new Set(optionNames(buildParser(["bun", "agent-yes"])))];
}

/** Keep the CLI word as the boundary when both ay and the child use --profile. */
function profileBoundary(argv: string[], parser: ReturnType<typeof buildParser>) {
  const raw = argv.slice(2);
  const end = raw.indexOf("--");
  const before = raw.slice(0, end < 0 ? raw.length : end);
  if (!before.some((a) => /^--(account|profile)(=|$)/.test(a))) return { argv, profile: undefined };
  const values = valueOptionNames(parser);
  const bools = booleanOptionNames(parser);
  let profile: string | undefined;
  for (let i = 0; i < before.length; i++) {
    const arg = before[i]!;
    if (!arg.startsWith("-") || arg === "-") break;
    const name = arg.split("=", 1)[0]!.replace(/^-+/, "");
    if (name === "cli") {
      // Make the native --profile following an explicit --cli behave exactly
      // like the one following a positional CLI name.
      if (before.slice(i + 1).some((a) => /^--profile(=|$)/.test(a))) {
        const cli = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : raw[i + 1];
        if (!cli) break;
        raw.splice(i, arg.includes("=") ? 1 : 2);
        // An explicit selector can precede wrapper options on restart.
        let at = i;
        while (at < raw.length) {
          const flag = raw[at]!;
          const key = flag.split("=", 1)[0]!.replace(/^-+/, "");
          if (!flag.startsWith("-") || key === "profile" || (!values.has(key) && !bools.has(key)))
            break;
          at += !flag.includes("=") && values.has(key) ? 2 : 1;
        }
        raw.splice(at, 0, cli);
        argv = [...argv.slice(0, 2), ...raw];
      }
      break;
    }
    if (name === "account") throw new Error("Unknown --account. Use --profile before the CLI name");
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const value = arg === "--profile" ? before[++i] : arg.slice("--profile=".length);
      if (profile !== undefined || !value?.trim() || value.startsWith("-"))
        throw new Error("Use a single nonempty --profile selector before the CLI name");
      profile = value;
    } else if (
      !arg.includes("=") &&
      (values.has(name) || (bools.has(name) && /^(true|false)$/.test(before[i + 1] ?? "")))
    )
      i++;
  }
  return { argv, profile };
}

/**
 * Parse CLI arguments the same way cli.ts does
 * This is a test helper that mirrors the parsing logic in cli.ts
 *
 * `quiet` is for a caller that only asks what a command line decides and must
 * leave no trace (the `--version` runtime note, ts/launchRuntime.ts): yargs
 * then prints nothing and never exits, not for `--help` and not for a value it
 * rejects, and the two warnings below stay unsaid. What was parsed comes back
 * all the same.
 */
export function parseCliArgs(
  argv: string[],
  supportedClis?: readonly string[],
  { quiet = false }: { quiet?: boolean } = {},
) {
  // The agent CLI implied by the invoked binary name (cy/claude-yes → claude),
  // or undefined for the generic ay/agent-yes manager entry.
  const cliName = invokedCliName(argv);

  let yargsInstance = buildParser(argv, supportedClis);
  const boundary = profileBoundary(argv, yargsInstance);
  argv = boundary.argv;
  // A positional Codex selector takes ownership of -c. Parse the wrapper
  // prefix only, retaining the original tail for Codex and subcommand lookup.
  const tokens = argv.slice(2);
  const selector = cliName
    ? undefined
    : findFirstPositional(
        tokens,
        valueOptionNames(yargsInstance),
        booleanOptionNames(yargsInstance),
      );
  const stop = tokens.indexOf("--");
  const wrapperArgv =
    selector !== undefined &&
    /^codex(?:-|$)/.test(tokens[selector]!) &&
    tokens
      .slice(selector + 1, stop < 0 ? undefined : stop)
      .some((a) => a === "-c" || a.startsWith("-c="))
      ? argv.slice(0, selector + 3)
      : argv;
  // A callback is what keeps yargs from printing and from exiting.
  const parseWith = (inst: typeof yargsInstance, args: string[]) =>
    quiet ? inst.parseSync(hideBin(args), {}, () => {}) : inst.parseSync(hideBin(args));
  // The boundary search below needs a first look at the whole line, but that look must
  // never print help or exit: `ay codex exec --help` is Codex's `--help`, not ours. It is
  // always the quiet parser; the real (exit-capable) parse then runs on what is the
  // wrapper's own part of the line.
  let parsedArgv = quiet
    ? parseWith(yargsInstance, wrapperArgv)
    : yargsInstance.parseSync(hideBin(wrapperArgv), {}, () => {});

  // Wrapper options live only BEFORE a Codex subcommand (`resume` / `exec` / `app-server`),
  // which may itself follow Codex's global options (`ay codex --model m exec …`): after it,
  // `-p profile` / `-c k=v` are Codex's own flags, never the wrapper's `--prompt` / `--continue`.
  // Re-parse just the prefix up to and including the subcommand.
  {
    const raw = argv.slice(2);
    const early = codexSubLocation(
      raw,
      String(parsedArgv.cli ?? ""),
      invokedCliName(argv),
      valueOptionNames(yargsInstance),
      booleanOptionNames(yargsInstance),
    );
    if (early !== undefined) {
      yargsInstance = buildParser(argv, supportedClis);
      // Re-parse only the wrapper's own part. Behind a positional selector that is the
      // prefix up to and including `codex`: Codex's global options after it (`-p profile`,
      // `-c k=v`) stay out of the wrapper parser, or they would read as `--prompt` / `--continue`.
      const wrapperEnd = early.viaFlag ? early.pos + 1 : early.base;
      parsedArgv = parseWith(yargsInstance, [...argv.slice(0, 2), ...raw.slice(0, wrapperEnd)]);
    } else if (!quiet) {
      // No Codex subcommand boundary: the whole line is the wrapper's. Parse it for real
      // now, so `--help`, `--version` and rejected values behave as they always did.
      yargsInstance = buildParser(argv, supportedClis);
      parsedArgv = parseWith(yargsInstance, wrapperArgv);
    }
  }

  // Every option name agent-yes defines (canonical + aliases), as "--flag"
  // strings — used only for the misplaced-flag warning below. Unlike
  // `yargsConsumed`, this includes no-default options (--timeout, --prompt…)
  // whether or not they were passed.
  const knownAyFlags = new Set<string>(optionNames(yargsInstance).map((k) => `--${k}`));

  // Extract cli args and dash prompt (same logic as cli.ts:76-91)
  const optionalIndex = (e: number) => (0 <= e ? e : undefined);
  const rawArgs = argv.slice(2);
  // `ay --cli codex explain all`: the CLI came from the flag, so the first bare
  // word is already part of the prompt, not the CLI's name. Without this the
  // first word was dropped (`ay codex explain all` and `ay --cli codex explain all`
  // must read the same).
  const cliByFlag = !cliName && typeof (parsedArgv as { cli?: unknown }).cli === "string";
  const afterCliFlag = (() => {
    if (!cliByFlag) return 0;
    const at = rawArgs.findIndex((a) => a === "--cli" || a.startsWith("--cli="));
    if (at < 0) return 0;
    return rawArgs[at]!.includes("=") ? at + 1 : at + 2;
  })();
  const cliArgIndex =
    parsedArgv._[0] === undefined
      ? undefined
      : (findFirstPositional(
          rawArgs,
          valueOptionNames(yargsInstance),
          booleanOptionNames(yargsInstance),
        ) ?? optionalIndex(rawArgs.indexOf(String(parsedArgv._[0]), afterCliFlag)));
  // Where the wrapped CLI's own arguments start: after the CLI name, or at the
  // first bare word when the CLI came from `--cli`.
  const afterCliName = (cliArgIndex ?? 0) + (cliByFlag ? 0 : 1);
  const dashIndex = optionalIndex(rawArgs.indexOf("--"));

  // Reconstruct what yargs consumed vs what it didn't
  const yargsConsumed = new Set<string>();

  // Add consumed flags
  Object.keys(parsedArgv).forEach((key) => {
    if (key !== "_" && key !== "$0" && parsedArgv[key as keyof typeof parsedArgv] !== undefined) {
      yargsConsumed.add(`--${key}`);
      // Add short aliases
      if (key === "prompt") yargsConsumed.add("-p");
      if (key === "robust") yargsConsumed.add("-r");
      if (key === "idle") yargsConsumed.add("-i");
      if (key === "exitOnIdle") yargsConsumed.add("-e");
      if (key === "yes") yargsConsumed.add("-y");
      if (key === "continue") yargsConsumed.add("-c");
    }
  });

  // Collect bare positional words as prompt text (e.g., `cy arg1 arg2` → prompt = "arg1 arg2")
  const positionalPromptWords: string[] = [];

  // `--cli=<cli> resume …` / `--cli=codex exec [resume] …` (how `ay restart`
  // relaunches Codex): these are the wrapped CLI's own subcommands, not the
  // positional CLI selector or prompt text, so keep them native. An escaped
  // `-- resume work` never reaches here: `_` only holds pre-`--` positionals.
  // Where the native subcommand starts in `rawArgs`, past any Codex global options in front.
  const sub = codexSubLocation(
    rawArgs,
    String(parsedArgv.cli ?? ""),
    cliName,
    valueOptionNames(yargsInstance),
    booleanOptionNames(yargsInstance),
  );
  const nativeSubcommandCount = (() => {
    if (sub === undefined) return 0;
    const at = sub.pos;
    const first = rawArgs[at];
    let count: number;
    if (first === "app-server") return 1;
    if (first === "resume") count = 1;
    else if (first === "exec") {
      // `exec resume` / `exec review` are nested native subcommands, also behind exec's own
      // options (`exec --json resume --last`); an escaped `exec -- review` is not (the `--`
      // is not `review`).
      const nested = locateNestedExecSubcommand(rawArgs, at + 1);
      count = nested === undefined ? 1 : nested - at + 1;
    } else return 0;
    // `resume <session-id>`: the id is the first bare word after `resume`'s own options
    // (`resume --model m <id> go`) and belongs to the native subcommand, not to the prompt.
    // With `--last` there is no id: the next bare word is the prompt.
    if (rawArgs[at + count - 1] === "resume") {
      const limit = dashIndex ?? rawArgs.length;
      let sawLast = false;
      for (let i = at + count; i < limit; i++) {
        const arg = rawArgs[i]!;
        if (!arg.startsWith("-") || arg === "-") {
          if (!sawLast) count = i - at + 1;
          break;
        }
        if (arg === "--last") sawLast = true;
        if (arg.includes("=") || CODEX_BOOLEAN_FLAGS.has(arg)) continue;
        const next = rawArgs[i + 1];
        if (next !== undefined && i + 1 < limit && !next.startsWith("-")) i++;
      }
    }
    return count;
  })();
  // The resolved CLI, however it was named: binary (`codex-yes`), `--cli=codex`, or the
  // positional `ay codex …`.
  const resolvedCli = String(
    cliName ||
      parsedArgv.cli ||
      (dashIndex !== 0 ? parsedArgv._[0]?.toString()?.replace?.(/-yes$/, "") : "") ||
      "",
  );
  const isCodexCli = resolvedCli === "codex" || resolvedCli.startsWith("codex-");
  if (isCodexCli) knownAyFlags.delete("--profile");
  const wrapperOpts = {
    valueOpts: valueOptionNames(yargsInstance),
    boolOpts: booleanOptionNames(yargsInstance),
  };
  // Codex global options in front of the subcommand, then the subcommand's own tokens.
  const nativeHead =
    sub !== undefined && nativeSubcommandCount > 0
      ? [
          ...codexPrefixArgs(rawArgs, sub.base, sub.pos, sub.viaFlag ? wrapperOpts : undefined),
          ...rawArgs.slice(sub.pos, sub.pos + nativeSubcommandCount),
        ]
      : undefined;
  const cliArgsForSpawn = (() => {
    if (sub !== undefined && nativeHead !== undefined) {
      const rest = rawArgs.slice(sub.pos + nativeSubcommandCount, dashIndex ?? undefined);
      const result = [...nativeHead];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg.startsWith("-")) {
          result.push(arg);
          if (!CODEX_BOOLEAN_FLAGS.has(arg) && !arg.includes("=") && i + 1 < rest.length) {
            const nextArg = rest[i + 1];
            if (nextArg && !nextArg.startsWith("-")) {
              result.push(nextArg);
              i++;
            }
          }
        } else {
          positionalPromptWords.push(arg);
        }
      }
      return result;
    }
    if (parsedArgv._[0] !== undefined && !cliName) {
      // Explicit CLI name provided as positional arg — separate flags from bare
      // words. Every flag here is forwarded to the wrapped CLI BY DESIGN (its
      // flags must stay reachable), but a flag that agent-yes also defines is a
      // likely misplacement — `ay claude --timeout=30s` would silently drop the
      // timeout (#349) — so warn on those without changing what's forwarded.
      const allAfterCli = rawArgs.slice(afterCliName, dashIndex ?? undefined);
      const misplaced = allAfterCli.filter((arg) => {
        const [flag] = arg.split("=");
        return (
          (flag?.startsWith("--") &&
            (knownAyFlags.has(flag) ||
              (flag.startsWith("--no-") && knownAyFlags.has(`--${flag.slice(5)}`)))) ||
          false
        );
      });
      if (misplaced.length > 0 && !quiet) {
        const cli = String(parsedArgv._[0]);
        console.warn(
          `\x1b[33m⚠ ${misplaced.join(", ")}: agent-yes flags must come BEFORE the CLI name to apply ` +
            `(e.g. \`ay ${misplaced[0]!.split("=")[0]} ${cli}\`). Placed after \`${cli}\` they are passed to ${cli} instead.\x1b[0m`,
        );
      }
      const result: string[] = [];
      for (let i = 0; i < allAfterCli.length; i++) {
        const arg = allAfterCli[i]!;
        if (i < nativeSubcommandCount) {
          result.push(arg);
        } else if (arg.startsWith("-")) {
          result.push(arg);
          // Consume the next arg as the flag's value if separate (--flag value)
          // Codex booleans (`--json`, `--full-auto`, …) never take a value: the next bare
          // word is the prompt, not that flag's argument.
          const codexBool = isCodexCli && CODEX_BOOLEAN_FLAGS.has(arg);
          if (!codexBool && !arg.includes("=") && i + 1 < allAfterCli.length) {
            const nextArg = allAfterCli[i + 1];
            if (nextArg && !nextArg.startsWith("-")) {
              result.push(nextArg);
              i++;
            }
          }
        } else {
          positionalPromptWords.push(arg);
        }
      }
      return result;
    } else if (cliName) {
      // CLI name from script, filter out what yargs consumed; bare words become prompt
      const result: string[] = [];
      const argsToCheck = rawArgs.slice(0, dashIndex ?? undefined);

      for (let i = 0; i < argsToCheck.length; i++) {
        const arg = argsToCheck[i];
        if (!arg) continue;

        const [flag] = arg.split("=");

        // Check both the flag itself and its --no- negation (yargs stores --no-x as key "x")
        const isConsumed =
          (flag && yargsConsumed.has(flag)) ||
          (flag?.startsWith("--no-") && yargsConsumed.has(`--${flag.slice(5)}`));
        if (isConsumed) {
          // Skip consumed flag and its value if separate
          if (!arg.includes("=") && i + 1 < argsToCheck.length) {
            const nextArg = argsToCheck[i + 1];
            if (nextArg && !nextArg.startsWith("-")) {
              i++; // Skip value
            }
          }
        } else if (arg.startsWith("-")) {
          // Non-consumed flag → pass to target CLI
          result.push(arg);
          // Consume the next arg as the flag's value if separate
          if (!arg.includes("=") && i + 1 < argsToCheck.length) {
            const nextArg = argsToCheck[i + 1];
            if (nextArg && !nextArg.startsWith("-")) {
              result.push(nextArg);
              i++;
            }
          }
        } else {
          // Bare word → treat as prompt text
          positionalPromptWords.push(arg);
        }
      }
      return result;
    }
    return [];
  })();
  const positionalPrompt = positionalPromptWords.join(" ") || undefined;
  const dashPrompt: string | undefined =
    dashIndex === undefined ? undefined : rawArgs.slice(dashIndex + 1).join(" ");

  // Show deprecation warning for --exit-on-idle and -e flags
  if (parsedArgv.exitOnIdle !== undefined && !quiet) {
    console.warn(
      "\x1b[33m⚠ Warning: --exit-on-idle and -e are deprecated. Please use --timeout instead.\x1b[0m",
    );
  }

  // Return the config object that would be passed to cliYes (same logic as cli.ts:99-121)
  return {
    // The first separator belongs to the wrapper. Stream launch planning needs
    // the original native tokens, including flags written after that separator.
    nativeArgs: (() => {
      const args =
        sub !== undefined && nativeHead !== undefined
          ? [...nativeHead, ...rawArgs.slice(sub.pos + nativeSubcommandCount)]
          : parsedArgv._[0] !== undefined && !cliName
            ? rawArgs.slice(afterCliName)
            : [
                ...cliArgsForSpawn,
                ...positionalPromptWords,
                ...(dashIndex === undefined ? [] : rawArgs.slice(dashIndex + 1)),
              ];
      const separator = args.indexOf("--");
      if (parsedArgv._[0] !== undefined && !cliName && separator !== -1) args.splice(separator, 1);
      return args;
    })(),
    profile: boundary.profile,
    worktree: parsedArgv.worktree,
    explicitPrompt: parsedArgv.prompt,
    stream: parsedArgv.stream,
    cwd: process.cwd(),
    env: process.env as Record<string, string>,
    cli: (cliName ||
      parsedArgv.cli ||
      (dashIndex !== 0
        ? parsedArgv._[0]?.toString()?.replace?.(/-yes$/, "")
        : undefined)) as string,
    cliArgs: cliArgsForSpawn,
    // `-y`/--yes: the actual flag is per-CLI (see each CLI's `yesArgs` in
    // default.config.yaml). agentYes() appends it once the CLI is resolved.
    skipPermissions: parsedArgv.yes,
    prompt:
      [parsedArgv.prompt, positionalPrompt, dashPrompt].filter(Boolean).join(" ") || undefined,
    install: parsedArgv.install,
    exitOnIdle: Number(
      (parsedArgv.timeout || parsedArgv.idle || parsedArgv.exitOnIdle)?.replace(/.*/, (e) =>
        String(ms(e as ms.StringValue)),
      ) || 0,
    ),
    queue: parsedArgv.queue,
    robust: parsedArgv.robust,
    attach: parsedArgv.attach,
    detach: parsedArgv.detach,
    logFile: parsedArgv.logFile,
    verbose: parsedArgv.verbose,
    resume: parsedArgv.continue, // Note: intentional use resume here to avoid preserved keyword (continue)
    useSkills: parsedArgv.useSkills,
    swarmHint: parsedArgv.swarmHint,
    appendPrompt: parsedArgv.appendPrompt,
    useStdinAppend: Boolean(parsedArgv.stdpush), // --ipc and --fifo are yargs aliases of --stdpush; reading the canonical key ensures --no-stdpush wins over alias defaults
    showVersion: parsedArgv.version,
    autoYes: parsedArgv.auto !== "no", // auto-yes enabled by default, disabled with --auto=no
    idleAction: parsedArgv.idleAction as string | undefined,
    tray: parsedArgv.tray,
    useRust: parsedArgv.rust,
    // New unified --swarm flag (takes precedence over deprecated flags)
    swarm: parsedArgv.swarm ?? (parsedArgv.experimentalSwarm ? parsedArgv.swarmTopic : undefined),
    // Deprecated flags (kept for backwards compatibility)
    experimentalSwarm: parsedArgv.experimentalSwarm,
    swarmTopic: parsedArgv.swarmTopic,
    swarmListen: parsedArgv.swarmListen,
    swarmBootstrap: parsedArgv.swarmBootstrap as string[],
  };
}
