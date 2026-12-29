/**
 * The reference implementation of the native front door's decision
 * (docs/front-door.md), in TypeScript, tied to the launcher's own code.
 *
 * `decide` answers, for the npm command `ay`, a command line and what the
 * probes found, one of three outcomes: the version line, a native start with
 * the runner's argument vector, or a hand-back to `dist/agent-yes.js` with a
 * reason code. It follows the rules of docs/front-door.md one for one, in the
 * same order, with the same codes. The Rust front door (`rs/src/front_door.rs`)
 * must reproduce every decision of tests/fixtures/front-door/decisions.jsonl,
 * which `ts/frontDoor/corpus.ts` writes from this file.
 *
 * Three ties keep it honest:
 * - wherever the launcher has a function for a rule, `decide` calls it
 *   (`isSubcommand`, `isBareManagerInvocation`, `detectCwdPassthrough`,
 *   `shouldForkNested`, `buildRustArgs`), and its tables come from the
 *   launcher (`default.config.yaml`, `agentYesFlagNames`);
 * - `oracle` runs the launcher's own steps in the order of ts/cli.ts, and
 *   `unsound` checks every native decision and every version answer against it;
 * - tests/fixtures/front-door/sources.txt pins the files whose logic is
 *   re-implemented here instead of called.
 *
 * Nothing here ships: `ts/frontDoor/**` is outside the coverage gate and its
 * files are not in the package (the `files` list names `ts/*.ts` only).
 */
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { buildRustArgs } from "../buildRustArgs.ts";
import { detectCwdPassthrough } from "../cwdPassthroughHint.ts";
import { shouldForkNested, stripDetachFlag } from "../forkNested.ts";
import { invokedCliName } from "../invokedCli.ts";
import { agentYesFlagNames, parseCliArgs } from "../parseCliArgs.ts";
import { planClaudeStream } from "../stream/launch.ts";
import { isBareManagerInvocation, isSubcommand, isUnknownManagerToken } from "../subcommands.ts";

/** The repository's root directory. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Platform = "linux" | "darwin" | "win32";

/** What the probes answered. The comment gives the value of ALL_CLEAR. */
export interface Probes {
  platform: Platform; // "linux"
  killSwitch: boolean; // false
  homeKnown: boolean; // true
  pkg: "ok" | "unreadable" | "name" | "version" | "unmapped" | "git" | "path"; // "ok"
  version: string; // "9.9.9"
  build: "release" | "debug"; // "release"
  cwdGone: boolean; // false
  bunStart: null | "bunfig" | "global-bunfig" | "env" | "config-file"; // null
  envUtf8: boolean; // true   (rule G6)
  envFiles: "none" | "present" | "install-vars"; // "none"
  installLabel: string; // "bun"
  noExec: boolean; // false
  verboseEnv: boolean; // false
  debugEnv: boolean; // false  (DEBUG or DIAGNOSTICS set, not empty)
  trayEnv: boolean; // false  (AGENT_YES_TRAY is "1")
  dyldEnv: boolean; // false  (a DYLD_* variable is set)
  nested: boolean; // false  (AGENT_YES_PID set, not empty)
  attachEnv: boolean; // false  (AGENT_YES_ATTACH is "1")
  stdoutTty: boolean; // true
  spawnGate: "off" | "configured" | "ay-home-empty"; // "off"
  updatedEnv: boolean; // false  (AGENT_YES_UPDATED set, not empty)
  update: "noop" | "check-due" | "install-due"; // "noop"
  homeDir: boolean; // true   (<home_js>/.agent-yes is a directory)
  migrated: boolean; // true   (the marker of 7.10 exists)
  config: null | "legacy-ts" | "unreadable" | "shape" | "schema" | "extra-cli" | "patterns"; // null
  configStreamClis: string[]; // []     (the CLIs whose defaultArgs name --output-format)
  exeDirConfig: boolean; // false
  cwdOccupied: boolean; // false
  /** AGENT_YES_PID unset and a live registered agent is an ancestor of this process (3.8). */
  parentInferable: boolean; // false
  /** The CLI's binary (its config's `binary`, else its name) is on PATH (S6). */
  cliFound: boolean; // true
  /**
   * What kind of file stdout is (fstat): the banner rule SB1. A native start
   * is made only where tests/fixtures/front-door/banner.json has a cell for
   * this system and this kind (BANNER_MEASURED); every other kind, a file or
   * /dev/null included, was not measured.
   */
  stdoutKind: "terminal" | "fifo" | "socket" | "other"; // "terminal"
  /** FORCE_COLOR or NO_COLOR set, or TERM unset or "dumb": winston colours the level by rules not measured. */
  colourEnv: boolean; // false
}

/**
 * The kinds of stdout that tests/fixtures/front-door/banner.json measured,
 * per system ("linux", "darwin"; any architecture): a cell's `platform` is
 * `<system>-<arch>` and its `stdout` the kind its runs found. Cells without
 * `stdout` (written before the kind was recorded) count for nothing. Rule SB1
 * hands back every kind not named here.
 */
export const BANNER_MEASURED: Readonly<Record<string, readonly string[]>> = (() => {
  const file = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "tests", "fixtures", "front-door", "banner.json"), "utf8"),
  ) as { cells: { platform: string; stdout?: string }[] };
  const out: Record<string, string[]> = {};
  for (const cell of file.cells) {
    if (cell.stdout === undefined) continue;
    const system = cell.platform.split("-")[0]!;
    const kinds = (out[system] ??= []);
    if (!kinds.includes(cell.stdout)) kinds.push(cell.stdout);
  }
  for (const kinds of Object.values(out)) kinds.sort();
  return out;
})();

export const ALL_CLEAR: Probes = Object.freeze({
  platform: "linux",
  killSwitch: false,
  homeKnown: true,
  pkg: "ok",
  version: "9.9.9",
  build: "release",
  cwdGone: false,
  bunStart: null,
  envUtf8: true,
  envFiles: "none",
  installLabel: "bun",
  noExec: false,
  verboseEnv: false,
  debugEnv: false,
  trayEnv: false,
  dyldEnv: false,
  nested: false,
  attachEnv: false,
  stdoutTty: true,
  spawnGate: "off",
  updatedEnv: false,
  update: "noop",
  homeDir: true,
  migrated: true,
  config: null,
  configStreamClis: [] as string[],
  exeDirConfig: false,
  cwdOccupied: false,
  parentInferable: false,
  cliFound: true,
  stdoutKind: "terminal",
  colourEnv: false,
}) as Probes;

export type Decision =
  | { outcome: "answer"; stdout: string }
  | { outcome: "native"; runnerArgs: string[] }
  | { outcome: "handback"; reason: string };

/** A PRE form of table T5: the option id, the token, and how its value is written. */
export interface PreForm {
  id: string;
  token: string;
  /** "separate": `--x V`; "joined": `--x=V`; "none": a flag without a value. */
  value: "separate" | "joined" | "none";
}

// ---------------------------------------------------------------------------
// The tables
// ---------------------------------------------------------------------------

/** T3: the `clis:` keys of default.config.yaml, in file order. */
function cliNames(): string[] {
  const doc = parseYaml(readFileSync(path.join(REPO_ROOT, "default.config.yaml"), "utf8")) as {
    clis?: Record<string, unknown>;
  };
  return Object.keys(doc.clis ?? {});
}

/** A flag name as table T6 holds it: hyphens removed, ASCII lower case. */
export function normalizeFlagName(name: string): string {
  return name.replace(/-/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** T6: the launcher's option names and aliases (ts/parseCliArgs.ts), normalized, each once. */
function knownFlagNames(): string[] {
  return [...new Set(agentYesFlagNames().map(normalizeFlagName))];
}

/** T5, in the order of docs/front-door.md. */
const PRE: PreForm[] = [
  { id: "timeout", token: "--timeout", value: "separate" },
  { id: "timeout", token: "--timeout=", value: "joined" },
  { id: "timeout", token: "-t", value: "separate" },
  { id: "timeout", token: "--idle-timeout", value: "separate" },
  { id: "timeout", token: "--idle-timeout=", value: "joined" },
  { id: "idle-action", token: "--idle-action", value: "separate" },
  { id: "idle-action", token: "--idle-action=", value: "joined" },
  { id: "robust", token: "--robust", value: "separate" },
  { id: "robust", token: "--robust=", value: "joined" },
  { id: "robust", token: "-r", value: "separate" },
  { id: "continue", token: "--continue", value: "none" },
  { id: "continue", token: "-c", value: "none" },
  { id: "auto", token: "--auto", value: "separate" },
  { id: "auto", token: "--auto=", value: "joined" },
  { id: "install", token: "--install", value: "none" },
  { id: "queue", token: "--queue", value: "none" },
  { id: "use-skills", token: "--use-skills", value: "none" },
  { id: "yes", token: "--yes", value: "none" },
  { id: "yes", token: "-y", value: "none" },
  { id: "stream", token: "--stream", value: "none" },
  { id: "prompt", token: "--prompt", value: "separate" },
  { id: "prompt", token: "--prompt=", value: "joined" },
  { id: "prompt", token: "-p", value: "separate" },
];

/** T4: tokens that act wherever they stand. A token ending in `=` is a prefix. */
const ANYWHERE = ["--version", "-v", "--rust", "--rust=", "--swarm", "--swarm=", "--cli", "--cli="];

/** T7: the modes whose `.env.M` and `.env.M.local` bun loads (and NODE_ENV's value). */
const ENV_FILE_MODES = ["development", "production", "test"];

/** T8: prefixes of variables that steer bun itself (BUN_INSTALL and NODE_ENV excepted). */
const BUN_ENV_PREFIXES = ["BUN_", "NODE_", "MIMALLOC_", "ICU_"];

/** T9: config keys that hold patterns (ts/configShared.ts compiles each with new RegExp). */
const PATTERN_KEYS = [
  "ready",
  "fatal",
  "working",
  "enter",
  "enterExclude",
  "typingRespond",
  "restartWithoutContinueArg",
  "updateAvailable",
  "autoRetry",
  "needsInput",
  "scrolledUp",
  "resumeCommand",
];

export const TABLES: {
  clis: string[];
  knownFlagNames: string[];
  pre: PreForm[];
  anywhere: string[];
  envFileModes: string[];
  bunEnvPrefixes: string[];
  patternKeys: string[];
} = {
  clis: cliNames(),
  knownFlagNames: knownFlagNames(),
  pre: PRE,
  anywhere: ANYWHERE,
  envFileModes: ENV_FILE_MODES,
  bunEnvPrefixes: BUN_ENV_PREFIXES,
  patternKeys: PATTERN_KEYS,
};

// ---------------------------------------------------------------------------
// decide
// ---------------------------------------------------------------------------

/** The argv the JavaScript would see for `ay <args>`: bun, the entry, the arguments. */
export function launcherArgv(args: string[]): string[] {
  return ["bun", "/pkg/dist/agent-yes.js", ...args];
}

/** A string that cannot be written as UTF-8: it holds a lone surrogate (rule G0's stand-in). */
export function isNotUtf8(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/** A1's condition: the expression of ts/cli.ts, copied. */
function versionRequested(args: string[]): boolean {
  return args[0] !== "mod" && (args[0] === "-v" || args.includes("--version"));
}

/** Whether `token` is a token of T4 other than the version tokens. */
function actsAnywhere(token: string): boolean {
  return ANYWHERE.filter((t) => t !== "--version" && t !== "-v").some((t) =>
    t.endsWith("=") ? token.startsWith(t) : token === t,
  );
}

/** A token is *known* (T6) when it names an agent-yes option in any spelling. */
export function isKnownFlag(
  token: string,
  known: readonly string[] = TABLES.knownFlagNames,
): boolean {
  if (!token.startsWith("--") || token.length <= 2) return false;
  let name = token.slice(2);
  const eq = name.indexOf("=");
  if (eq !== -1) name = name.slice(0, eq);
  if (name.startsWith("no-")) name = name.slice(3);
  return known.includes(normalizeFlagName(name));
}

const LINE_END = /[\n\r\u2028\u2029]/;

/** The PRE form `token` is, and its value when written with `=`. */
function preFormOf(token: string): { form: PreForm; joined?: string } | null {
  for (const form of PRE) {
    if (form.value === "joined") {
      if (token.startsWith(form.token)) return { form, joined: token.slice(form.token.length) };
    } else if (token === form.token) {
      return { form };
    }
  }
  return null;
}

/** P1 to P6: the CLI's index when `args` is a plain start, else the reason it is not. */
function grammar(args: string[], clis: readonly string[]): { cli: number } | { reason: string } {
  const dash = args.indexOf("--") === -1 ? args.length : args.indexOf("--");
  const seen = new Set<string>();
  let i = 0;
  for (;;) {
    const token = args[i];
    if (token === undefined) break;
    const pre = preFormOf(token);
    if (!pre) break;
    const { form } = pre;
    let value: string | undefined;
    let take = 1;
    if (form.value === "separate") {
      value = args[i + 1];
      // P1: a separate value must exist and must not start with `-`.
      if (value === undefined || value.startsWith("-")) return { reason: "grammar-pre" };
      take = 2;
    } else if (form.value === "joined") {
      value = pre.joined;
    }
    if (value !== undefined) {
      // P1: the rules of robust and auto.
      if (form.id === "robust" && value !== "true" && value !== "false")
        return { reason: "grammar-pre" };
      if (form.id === "auto" && value !== "yes" && value !== "no") return { reason: "grammar-pre" };
      // P2: a separate value that is a CLI name.
      if (form.value === "separate" && clis.includes(value))
        return { reason: "grammar-pre-value-cli" };
      // P3: a timeout value with a line end.
      if (form.id === "timeout" && LINE_END.test(value)) return { reason: "grammar-timeout-value" };
    }
    // P4: one option id once.
    if (seen.has(form.id)) return { reason: "grammar-duplicate" };
    seen.add(form.id);
    i += take;
  }
  // P5: the CLI name.
  const cli = args[i];
  if (cli === undefined || i >= dash || !clis.includes(cli)) return { reason: "grammar-no-cli" };
  // P6: no known flag between the CLI name and `--`.
  for (let j = i + 1; j < dash; j++) {
    if (isKnownFlag(args[j]!)) return { reason: "grammar-known-flag" };
  }
  return { cli: i };
}

/** G2 to G6, in order; null when all pass. */
function guards(p: Probes): string | null {
  if (!p.homeKnown) return "home-unknown";
  if (p.pkg !== "ok") return `package-${p.pkg}`;
  if (p.cwdGone) return "cwd-gone";
  if (p.bunStart !== null) return `bun-${p.bunStart}`;
  if (!p.envUtf8) return "env-not-utf8";
  return null;
}

/** The native version line (section 5). */
export function versionLine(p: Probes): string {
  return `agent-yes v${p.version} (${p.installLabel}) rust (${p.build})\n`;
}

/** Whether a positional token looks like a static remote spec. */
function looksLikeRemoteToken(token: string): boolean {
  return (
    token.startsWith("http://") ||
    token.startsWith("https://") ||
    token.startsWith("webrtc://") ||
    token.includes("@") ||
    token.includes(":")
  );
}

function firstPositional(rest: string[], valueFlags: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") return rest[i + 1];
    if (valueFlags.includes(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

/**
 * Whether `args` is a subcommand invocation handled natively by the Rust front
 * door. Mirrors `is_native_subcommand` in `rs/src/front_door.rs`.
 */
export function isNativeSubcommand(args: string[]): boolean {
  const cmd = args[0];
  if (cmd === undefined) return false;
  const rest = args.slice(1);
  if (cmd === "usage" || cmd === "reap" || cmd === "whoami" || cmd === "kill" || cmd === "mod")
    return true;
  if (cmd === "ls" || cmd === "list") {
    return !rest.some(
      (a) =>
        a === "-w" ||
        a === "--watch" ||
        a === "--hosts" ||
        a === "--all-remotes" ||
        a === "--all-hosts" ||
        a === "--waitFor" ||
        a === "--wait-for" ||
        a === "--remote" ||
        a === "--versions" ||
        a === "--interval" ||
        a === "--timeout" ||
        a === "--grace" ||
        a.startsWith("--waitFor=") ||
        a.startsWith("--wait-for=") ||
        a.startsWith("--remote=") ||
        a.startsWith("--interval=") ||
        a.startsWith("--timeout=") ||
        a.startsWith("--grace=") ||
        (!a.startsWith("-") && looksLikeRemoteToken(a)),
    );
  }
  if (cmd === "ps") {
    return !rest.some((a) => a === "--procs" || a === "--remote" || a.startsWith("--remote="));
  }
  if (cmd === "status") {
    return !rest.some(
      (a) =>
        a === "-w" ||
        a === "--watch" ||
        a === "--wait" ||
        a === "--wait-idle" ||
        a === "--timeout" ||
        a === "--interval" ||
        a === "--remote" ||
        a.startsWith("--timeout=") ||
        a.startsWith("--interval=") ||
        a.startsWith("--remote=") ||
        (!a.startsWith("-") && looksLikeRemoteToken(a)),
    );
  }
  if (cmd === "cat" || cmd === "read" || cmd === "tail" || cmd === "head") {
    return !rest.some(
      (a) =>
        a === "-f" ||
        a === "--follow" ||
        a === "--until" ||
        a === "--fail-on" ||
        a === "--count" ||
        a === "--regex" ||
        a === "-i" ||
        a === "--ignore-case" ||
        a === "--timeout" ||
        a === "--match-backlog" ||
        a === "-q" ||
        a === "--quiet" ||
        a === "--reconnect-timeout" ||
        a === "--remote" ||
        a.startsWith("--until=") ||
        a.startsWith("--fail-on=") ||
        a.startsWith("--count=") ||
        a.startsWith("--timeout=") ||
        a.startsWith("--reconnect-timeout=") ||
        a.startsWith("--remote=") ||
        (!a.startsWith("-") && looksLikeRemoteToken(a)),
    );
  }
  if (cmd === "result") {
    if (rest[0] === "set") return false;
    return !rest.some(
      (a) =>
        a === "--wait" ||
        a === "--timeout" ||
        a === "--interval" ||
        a === "--remote" ||
        a.startsWith("--timeout=") ||
        a.startsWith("--interval=") ||
        a.startsWith("--remote=") ||
        (!a.startsWith("-") && looksLikeRemoteToken(a)),
    );
  }
  if (cmd === "note") {
    return !rest.some(
      (a) =>
        a === "--remote" ||
        a.startsWith("--remote=") ||
        (!a.startsWith("-") && looksLikeRemoteToken(a)),
    );
  }
  const hasRemote = rest.some((a) => a === "--remote" || a.startsWith("--remote="));
  if (cmd === "stop") {
    const first = firstPositional(rest, ["--method", "--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "exit") {
    const first = firstPositional(rest, ["--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "msgs") {
    const first = firstPositional(rest, ["-n", "--n", "--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "key") {
    const first = firstPositional(rest, ["--pace", "--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "restart") {
    const first = firstPositional(rest, ["--cwd"]);
    return (
      !hasRemote &&
      !rest.includes("--scheduled") &&
      !(first !== undefined && looksLikeRemoteToken(first))
    );
  }
  if (cmd === "submit") {
    const first = firstPositional(rest, ["--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "send") {
    const first = firstPositional(rest, ["--code", "--remark", "--source", "--cwd"]);
    return !hasRemote && !(first !== undefined && looksLikeRemoteToken(first));
  }
  if (cmd === "serve") {
    // Plain `status --show` goes to Rust first: it reveals a native service's
    // explicit room link, and hands back to TypeScript when there is none. `--json`
    // always stays TypeScript's (the full status schema).
    if (rest.length === 2 && rest[0] === "status" && rest[1] === "--show") return true;
    const first = rest[0];
    if (first === "logs" || first === "healthcheck" || first === "start" || first === "stop") {
      return false;
    }
    const hasPort = rest.some((a) => a === "--port" || a.startsWith("--port="));
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (
        a === "--no-rust" ||
        a === "--share" ||
        a === "-d" ||
        a === "--daemon" ||
        a === "--local" ||
        a === "--tls-cert" ||
        a === "--tls-key" ||
        a === "--takeover" ||
        a === "--allow-spawn" ||
        a === "--json" ||
        a === "--show" ||
        a.startsWith("--share=") ||
        a.startsWith("--tls-cert=") ||
        a.startsWith("--tls-key=")
      ) {
        return false;
      }
      if ((a === "--http" || a.startsWith("--http=")) && !hasPort) {
        return false;
      }
      if (a === "--host") {
        const val = rest[i + 1];
        if (!hasPort || (val !== "127.0.0.1" && val !== "localhost" && val !== "::1")) {
          return false;
        }
      } else if (a.startsWith("--host=")) {
        const val = a.slice("--host=".length);
        if (!hasPort || (val !== "127.0.0.1" && val !== "localhost" && val !== "::1")) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * The front door's decision for the npm command `ay` (docs/front-door.md,
 * "The rules, in evaluation order"). Reads nothing but its arguments.
 */
export function decide(command: "ay", args: string[], probes: Probes): Decision {
  void command;
  const back = (reason: string): Decision => ({ outcome: "handback", reason });
  const clis = TABLES.clis;
  const argv = launcherArgv(args);

  // G0, G1
  if (args.some(isNotUtf8)) return back("args-not-utf8");
  if (probes.killSwitch) return back("kill-switch");

  // The pure corpus models an empty catalog. A registered name follows
  // this same path, tested with the actual catalog by rs/tests/command_mod.rs.
  if (args[0] === "mod") return { outcome: "native", runnerArgs: [...args] };

  // A version request: the guards, then A1.
  if (versionRequested(args)) {
    const guard = guards(probes);
    if (guard) return back(guard);
    if (probes.envFiles === "install-vars") return back("env-file-install-vars");
    return { outcome: "answer", stdout: versionLine(probes) };
  }

  // Handed back by shape.
  const managerCommands = !invokedCliName(argv);
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) return back("help");
  if (isBareManagerInvocation(argv, managerCommands)) return back("bare");
  if (isNativeSubcommand(args)) {
    const guard = guards(probes);
    if (guard) return back(guard);
    return { outcome: "native", runnerArgs: [...args] };
  }
  if (isSubcommand(args[0], managerCommands)) return back("subcommand");
  if (args.some(actsAnywhere)) return back("token-anywhere");
  if (detectCwdPassthrough(argv) !== null) return back("cwd-flag");
  if (args.at(-1) === "help") return back("trailing-help");

  // The grammar.
  const shape = grammar(args, clis);
  if ("reason" in shape) return back(shape.reason);
  const cli = args[shape.cli]!;

  // The guards.
  const guard = guards(probes);
  if (guard) return back(guard);

  // State.
  if (probes.platform === "win32") return back("windows");
  if (probes.noExec) return back("no-exec");
  if (probes.verboseEnv) return back("verbose-env");
  if (probes.debugEnv) return back("debug-env");
  if (probes.platform === "darwin" && probes.trayEnv) return back("tray-auto");
  if (probes.platform === "darwin" && probes.dyldEnv) return back("dyld-env");
  if (probes.envFiles !== "none") return back("env-files");
  if (
    shouldForkNested({
      isTTY: probes.stdoutTty,
      ayPid: probes.nested ? "1" : undefined,
      attach: probes.attachEnv,
      detach: false,
      cliArgs: args.slice(shape.cli + 1, args.includes("--") ? args.indexOf("--") : args.length),
      cliFound: probes.cliFound,
    })
  )
    return back("nested-background");
  if (probes.spawnGate === "configured") return back("spawn-gate");
  if (probes.spawnGate === "ay-home-empty") return back("ay-home-empty");
  if (probes.updatedEnv) return back("post-update");
  if (probes.update === "check-due") return back("update-check-due");
  if (probes.update === "install-due") return back("update-install-due");
  if (!probes.homeDir) return back("home-dir-missing");
  if (!probes.migrated) return back("migration-due");
  if (probes.config !== null) return back(`config-${probes.config}`);
  if (probes.exeDirConfig) return back("exe-dir-config");
  if (probes.cwdOccupied) return back("cwd-occupied");
  if (probes.parentInferable) return back("parent-inferable");
  // The banner: only where banner.json measured this kind of stdout on this system.
  if (!(BANNER_MEASURED[probes.platform] ?? []).includes(probes.stdoutKind))
    return back("banner-stdout");
  if (probes.colourEnv) return back("banner-colour");

  // N1
  return { outcome: "native", runnerArgs: buildRustArgs(argv, undefined, clis) };
}

// ---------------------------------------------------------------------------
// The oracle: what the launcher's own code does with a command line
// ---------------------------------------------------------------------------

export interface Oracle {
  /** The version expression of ts/cli.ts. */
  version: boolean;
  help: boolean;
  bare: boolean;
  subcommand: boolean;
  unknownToken: boolean;
  cwdPassthrough: boolean;
  /** What `parseCliArgs(argv)` did: wrote, exited, threw, or returned a config. */
  parse: {
    wrote: string;
    exited: boolean;
    threw: string | null;
    config: ReturnType<typeof parseCliArgs> | null;
  };
  /** `stripDetachFlag(args, detach)` gave `{ ok: true }` with the arguments unchanged. */
  detachUnchanged: boolean;
  /** `planClaudeStream(...)` returned a plan. */
  stream: boolean;
  /** `shouldForkNested(...)` for these probes. */
  fork: boolean;
  /** `buildRustArgs(argv, config.cli, clis)`, when the parse returned. */
  rustArgs: string[] | null;
}

class Exit extends Error {
  constructor(readonly code: unknown) {
    super(`process.exit(${String(code)})`);
  }
}

/** Run `fn` with console, stdout, stderr and process.exit trapped; say what it wrote and did. */
function trapped<T>(fn: () => T): {
  value?: T;
  wrote: string;
  exited: boolean;
  threw: string | null;
} {
  let wrote = "";
  const record = (...parts: unknown[]) => {
    wrote += parts.map(String).join(" ") + "\n";
  };
  const saved = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
    out: process.stdout.write,
    err: process.stderr.write,
    exit: process.exit,
  };
  let exited = false;
  console.log = console.info = console.warn = console.error = console.debug = record;
  const write = ((chunk: unknown) => {
    wrote += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = write;
  process.stderr.write = write;
  process.exit = ((code?: number) => {
    exited = true;
    throw new Exit(code);
  }) as typeof process.exit;
  try {
    return { value: fn(), wrote, exited, threw: null };
  } catch (error) {
    return {
      wrote,
      exited,
      threw: error instanceof Exit ? null : error instanceof Error ? error.message : String(error),
    };
  } finally {
    console.log = saved.log;
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
    console.debug = saved.debug;
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
    process.exit = saved.exit;
  }
}

/** What the launcher's own code does with this command line, step by step as ts/cli.ts. */
export function oracle(command: "ay", args: string[], probes: Probes): Oracle {
  void command;
  const argv = launcherArgv(args);
  const clis = TABLES.clis;
  const managerCommands = !invokedCliName(argv);
  // ts/cli.ts calls parseCliArgs with one argument, without `quiet`.
  const parsed = trapped(() => parseCliArgs(argv));
  const config = parsed.value ?? null;
  const detach = config ? stripDetachFlag(args, Boolean(config.detach)) : null;
  return {
    version: versionRequested(args),
    help: (args[0] === "-h" || args[0] === "--help") && args.length === 1,
    bare: isBareManagerInvocation(argv, managerCommands),
    subcommand: isSubcommand(args[0], managerCommands),
    unknownToken: isUnknownManagerToken(args[0], managerCommands, clis),
    cwdPassthrough: detectCwdPassthrough(argv) !== null,
    parse: { wrote: parsed.wrote, exited: parsed.exited, threw: parsed.threw, config },
    detachUnchanged:
      detach !== null &&
      detach.ok &&
      detach.args.length === args.length &&
      detach.args.every((a, i) => a === args[i]),
    stream: config
      ? planClaudeStream(config.cli, config.nativeArgs, config.explicitPrompt, false) !== null
      : false,
    fork: shouldForkNested({
      isTTY: probes.stdoutTty,
      ayPid: probes.nested ? "1" : undefined,
      attach: probes.attachEnv,
      detach: Boolean(config?.detach),
      cliArgs: config?.cliArgs,
      cliFound: probes.cliFound,
    }),
    rustArgs: config ? buildRustArgs(argv, config.cli, clis) : null,
  };
}

/** The CLI name the grammar found, for a command line it accepted. */
function grammarCli(args: string[]): string | undefined {
  const shape = grammar(args, TABLES.clis);
  return "cli" in shape ? args[shape.cli] : undefined;
}

/**
 * The reasons the launcher would not simply start the runner with these
 * arguments: empty when it would (conditions 1 to 8 of docs/front-door.md,
 * "Every native decision is checked"). `cli` is the CLI name to expect.
 */
export function launcherObjections(o: Oracle, cli: string | undefined): string[] {
  const out: string[] = [];
  if (o.version) out.push("the version expression is true");
  if (o.help || o.bare) out.push("the launcher prints its help");
  if (o.subcommand) out.push("the first argument is a subcommand");
  if (o.unknownToken) out.push("the first argument is an unknown word");
  if (o.cwdPassthrough) out.push("detectCwdPassthrough found --cwd");
  const { parse } = o;
  if (parse.wrote) out.push(`parseCliArgs wrote ${JSON.stringify(parse.wrote)}`);
  if (parse.exited) out.push("parseCliArgs exited");
  if (parse.threw !== null) out.push(`parseCliArgs threw: ${parse.threw}`);
  const c = parse.config;
  if (c) {
    if (c.useRust !== true) out.push("useRust is not true");
    for (const key of ["detach", "attach", "tray", "verbose"] as const)
      if (c[key]) out.push(`${key} is set`);
    if (c.showVersion) out.push("showVersion is set");
    if (c.appendPrompt !== undefined) out.push("appendPrompt is set");
    if (cli !== undefined && c.cli !== cli) out.push(`the parsed CLI is ${c.cli}, not ${cli}`);
  }
  if (!o.detachUnchanged) out.push("stripDetachFlag changes or refuses the arguments");
  if (o.fork) out.push("shouldForkNested is true");
  return out;
}

/** null when `decision` is sound against the oracle, else what is wrong. */
export function unsound(
  command: "ay",
  args: string[],
  probes: Probes,
  decision: Decision,
): string | null {
  if (decision.outcome === "handback") return null;
  const o = oracle(command, args, probes);
  if (decision.outcome === "answer") {
    return o.version ? null : "answered the version line, but the launcher would not";
  }
  if (isNativeSubcommand(args) && !o.version) {
    const same =
      decision.runnerArgs.length === args.length &&
      decision.runnerArgs.every((a, i) => a === args[i]);
    return same
      ? null
      : `${args[0]} runnerArgs ${JSON.stringify(decision.runnerArgs)} differ from ${JSON.stringify(args)}`;
  }
  const cli = grammarCli(args);
  const problems = launcherObjections(o, cli);
  if (o.rustArgs === null) problems.push("no runner arguments");
  else if (
    o.rustArgs.length !== decision.runnerArgs.length ||
    o.rustArgs.some((a, i) => a !== decision.runnerArgs[i])
  )
    problems.push(
      `runnerArgs ${JSON.stringify(decision.runnerArgs)} differ from buildRustArgs ${JSON.stringify(o.rustArgs)}`,
    );
  if (probes.updatedEnv) problems.push("AGENT_YES_UPDATED is set: 7.9 may run");
  if (!probes.migrated) problems.push("the migration marker is missing: 7.10 runs");
  return problems.length ? problems.join("; ") : null;
}

/**
 * For a hand-back by shape: whether the launcher would have simply started the
 * runner (the room left for widening the grammar). Asked with ALL_CLEAR.
 */
export function launcherWouldStart(args: string[]): boolean {
  const o = oracle("ay", args, ALL_CLEAR);
  const cli = o.parse.config?.cli;
  return cli !== undefined && TABLES.clis.includes(cli) && launcherObjections(o, cli).length === 0;
}

// ---------------------------------------------------------------------------
// The predicates behind the probes (sections 3.8, 5.2 and 6 of docs/front-door.md)
// ---------------------------------------------------------------------------

/** compare_versions of section 6. */
export function compareVersionsSpec(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
    return m ? { core: m[1]!.split("."), pre: m[2] ? m[2].split(".") : [] } : null;
  };
  const digits = (x: string, y: string) => {
    const p = x.replace(/^0+(?=\d)/, "");
    const q = y.replace(/^0+(?=\d)/, "");
    if (p.length !== q.length) return p.length > q.length ? 1 : -1;
    return p === q ? 0 : p > q ? 1 : -1;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const c = digits(x.core[i] ?? "0", y.core[i] ?? "0");
    if (c) return c;
  }
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1;
  if (!y.pre.length) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      const c = digits(p, q);
      if (c) return c;
    } else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p > q ? 1 : -1;
  }
  return 0;
}

export interface UpdateInput {
  nowMs: number;
  /** The text of update-check.json, or null when it cannot be read. */
  cache: string | null;
  noUpdate: string | null;
  updated: string | null;
  installed: string;
  /** What find_global_install answers, or null for none. */
  install: "bun" | "npm" | "pnpm" | null;
  writable: boolean;
}

/** update_state of section 6, rules U1 to U10. */
export function updateState(u: UpdateInput): "noop" | "check-due" | "install-due" {
  if (u.noUpdate) return "noop";
  if (u.updated) return "noop";
  if (u.cache === null) return "check-due";
  let cache: unknown;
  try {
    cache = JSON.parse(u.cache);
  } catch {
    return "check-due";
  }
  if (typeof cache !== "object" || cache === null || Array.isArray(cache)) return "check-due";
  const { checkedAt, latestVersion } = cache as Record<string, unknown>;
  if (typeof checkedAt !== "number") return "check-due";
  if (u.nowMs - checkedAt >= 3_600_000) return "check-due";
  if (typeof latestVersion !== "string") return "check-due";
  if (compareVersionsSpec(u.installed, latestVersion) >= 0) return "noop";
  if (u.install === null) return "noop";
  if (!u.writable) return "noop";
  return "install-due";
}

/** jsonc_lite_ok of section 3.8. */
export function jsoncLiteOk(text: string): boolean {
  let s = text.replace(/^\uFEFF/, "");
  let out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 2;
    } else {
      out += c;
      i++;
    }
  }
  s = out;
  out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (c === "," && /^\s*[}\]]/.test(s.slice(i + 1))) {
      i++;
    } else {
      out += c;
      i++;
    }
  }
  try {
    const value = JSON.parse(out);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** The names of table T7 for this NODE_ENV. */
export function envFileNames(nodeEnv: string | undefined): string[] {
  const modes = [...ENV_FILE_MODES];
  if (nodeEnv && !modes.includes(nodeEnv)) modes.push(nodeEnv);
  return [".env", ".env.local", ...modes.flatMap((m) => [`.env.${m}`, `.env.${m}.local`])];
}

/** The envFiles probe: which T7 files are in the cwd, and whether one names the install variables. */
export function envFilesState(
  files: Record<string, string | null>,
  nodeEnv: string | undefined,
): Probes["envFiles"] {
  let state: Probes["envFiles"] = "none";
  for (const name of envFileNames(nodeEnv)) {
    if (!(name in files)) continue;
    state = "present";
    const text = files[name] ?? null;
    if (text === null || text.includes("PNPM_HOME") || text.includes("BUN_INSTALL_GLOBAL_DIR"))
      return "install-vars";
  }
  return state;
}

/** Rule B3 / table T8 over variable names and values. */
export function bunEnvSet(env: Record<string, string>, platform: Platform): boolean {
  return Object.entries(env).some(([name, value]) => {
    const n = platform === "win32" ? name.toUpperCase() : name;
    if (!value) return false;
    if (n === "BUN_INSTALL" || n === "NODE_ENV") return false;
    return BUN_ENV_PREFIXES.some((p) => n.startsWith(p));
  });
}

export interface BunStartInput {
  cwdBunfig: boolean;
  xdgConfigHome: string | null;
  xdgBunfig: boolean;
  homeBunfig: boolean;
  env: Record<string, string>;
  /** Per directory from the cwd upwards: the text of each config file, or null when unreadable. */
  configFiles: Record<string, string | null>[];
}

/** G5, B1 to B4. */
export function bunStartState(b: BunStartInput, platform: Platform): Probes["bunStart"] {
  if (b.cwdBunfig) return "bunfig";
  if ((b.xdgConfigHome && b.xdgBunfig) || b.homeBunfig) return "global-bunfig";
  if (bunEnvSet(b.env, platform)) return "env";
  for (const dir of b.configFiles)
    for (const text of Object.values(dir))
      if (text === null || !jsoncLiteOk(text)) return "config-file";
  return null;
}

/** The spawn-gate probe (3.8): an upper bound of spawnGateEnabled(). */
export function spawnGateState(s: {
  maxAgents: string | undefined;
  minFreeMb: string | undefined;
  ayHome: string | undefined;
  /** The text of <ay_home>/config.json; null when it cannot be read, undefined when absent. */
  config: string | null | undefined;
}): Probes["spawnGate"] {
  if (s.maxAgents?.trim() || s.minFreeMb?.trim()) return "configured";
  if (s.ayHome === "") return "ay-home-empty";
  if (s.config === undefined) return "off";
  let value: unknown;
  try {
    if (s.config === null) return "configured";
    value = JSON.parse(s.config);
  } catch {
    return "configured";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "configured";
  const { maxAgents, minFreeMb } = value as Record<string, unknown>;
  const positive = (v: unknown) => typeof v === "number" && v > 0;
  return positive(maxAgents) || positive(minFreeMb) ? "configured" : "off";
}

/** Node's path.resolve on POSIX, against a given cwd. */
export function resolvePosix(cwd: string, p: string): string {
  return path.posix.resolve(cwd, p);
}

/** The cwd-occupied probe (3.8): an upper bound of warnIfCwdOccupied. */
export function cwdOccupiedState(c: {
  noCwdWarn: string | undefined;
  /** The text of pids.jsonl; undefined when absent, null when unreadable. */
  pids: string | null | undefined;
  alive: (pid: number) => boolean;
  cwd: string;
}): boolean {
  if (c.noCwdWarn === "1") return false;
  if (c.pids === undefined) return false;
  if (c.pids === null) return true;
  const merged = new Map<number, Record<string, unknown>>();
  for (const line of c.pids.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(t);
    } catch {
      continue;
    }
    if (typeof doc !== "object" || doc === null) continue;
    const rec = doc as Record<string, unknown>;
    if (typeof rec.pid !== "number") continue;
    merged.set(rec.pid, { ...merged.get(rec.pid), ...rec });
  }
  for (const rec of merged.values()) {
    if (rec.status === "exited") continue;
    const pid = rec.pid as number;
    const live = Number.isInteger(pid) && pid >= 1 && pid <= 2147483647 ? c.alive(pid) : true;
    if (!live) continue;
    if (typeof rec.cwd !== "string") return true;
    if (resolvePosix(c.cwd, rec.cwd) === resolvePosix(c.cwd, c.cwd)) return true;
  }
  return false;
}

/** One config file as the config probe sees it. */
export interface ConfigFile {
  /** Where it lies: the package's dist directory, the home directory, or the cwd. */
  place: "dist" | "home" | "cwd";
  name: ".agent-yes.config.json" | ".agent-yes.config.yml" | ".agent-yes.config.yaml";
  /** Its text; null when it cannot be read as UTF-8. */
  text: string | null;
}

/** Steps 1 and 2 of the config probe (3.8), and the CLIs of step 3. */
export function configState(c: { legacyTs: boolean; files: ConfigFile[] }): {
  verdict: Probes["config"];
  streamClis: string[];
} {
  if (c.legacyTs) return { verdict: "legacy-ts", streamClis: [] };
  const streamClis = new Set<string>();
  for (const place of ["dist", "home", "cwd"] as const) {
    const names = [".agent-yes.config.json", ".agent-yes.config.yml", ".agent-yes.config.yaml"];
    const file = names
      .map((n) => c.files.find((f) => f.place === place && f.name === n))
      .find(Boolean);
    if (!file) continue;
    if (file.text === null) return { verdict: "unreadable", streamClis: [] };
    let value: unknown;
    try {
      value = file.name.endsWith(".json")
        ? JSON.parse(file.text)
        : (parseYaml(file.text, { uniqueKeys: true }) ?? {});
    } catch {
      return { verdict: "unreadable", streamClis: [] };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return { verdict: "shape", streamClis: [] };
    const top = value as Record<string, unknown>;
    if (place !== "dist") {
      const schema = file.name.endsWith(".json")
        ? "$schema" in top
        : file.text.includes("yaml-language-server:") && file.text.includes("$schema");
      if (!schema) return { verdict: "schema", streamClis: [] };
    }
    const clis = top.clis;
    if (clis === undefined || clis === null) continue;
    if (typeof clis !== "object" || Array.isArray(clis))
      return { verdict: "shape", streamClis: [] };
    for (const [name, entry] of Object.entries(clis as Record<string, unknown>)) {
      if (!TABLES.clis.includes(name)) return { verdict: "extra-cli", streamClis: [] };
      if (typeof entry !== "object" || entry === null || Array.isArray(entry))
        return { verdict: "shape", streamClis: [] };
      const e = entry as Record<string, unknown>;
      if (PATTERN_KEYS.some((k) => k in e)) return { verdict: "patterns", streamClis: [] };
      if (e.defaultArgs !== undefined) {
        if (!Array.isArray(e.defaultArgs) || e.defaultArgs.some((a) => typeof a !== "string"))
          return { verdict: "shape", streamClis: [] };
        if (
          (e.defaultArgs as string[]).some(
            (a) => a === "--output-format" || a.startsWith("--output-format="),
          )
        )
          streamClis.add(name);
      }
    }
  }
  return { verdict: null, streamClis: [...streamClis] };
}

// ---------------------------------------------------------------------------
// The install label (section 5.2), over a real directory tree
// ---------------------------------------------------------------------------

const slash = (x: string) => x.replace(/\\/g, "/");
const realOr = (x: string) => {
  try {
    return realpathSync(x);
  } catch {
    return x;
  }
};

function shimTargetsSpec(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const dir = path.dirname(file);
  const out: string[] = [];
  const declared = /^# cmd-shim-target=(.+)$/m.exec(text)?.[1]?.trim();
  if (declared) out.push(declared);
  for (const m of text.matchAll(/"\$basedir\/([^"]+)"/g)) out.push(path.resolve(dir, m[1]!));
  for (const m of text.matchAll(/"%(?:~dp0|dp0%)\\([^"]+)"/g))
    out.push(path.resolve(dir, m[1]!.replace(/\\/g, "/")));
  return out;
}

function commandsOf(r: string): string[] {
  try {
    const bin = JSON.parse(readFileSync(path.join(r, "package.json"), "utf8"))?.bin;
    if (typeof bin === "string") return [path.basename(r)];
    if (bin && typeof bin === "object") return Object.keys(bin);
  } catch {}
  return [];
}

/** find_global_install of section 5.2, POSIX. */
export function findGlobalInstallSpec(
  r: string,
  env: Record<string, string | undefined>,
): string | null {
  const modules = path.dirname(r);
  if (path.basename(modules) !== "node_modules") return null;
  const inside = (d: string, parent: string) =>
    slash(d).startsWith(`${slash(parent).replace(/\/$/, "")}/`);
  if (slash(modules).split("/").slice(-3).join("/") === "install/global/node_modules") return "bun";
  if (
    env.BUN_INSTALL_GLOBAL_DIR &&
    slash(modules) === slash(path.join(realOr(env.BUN_INSTALL_GLOBAL_DIR), "node_modules"))
  )
    return "bun";
  const commands = commandsOf(r);
  if (env.PNPM_HOME) {
    for (const dir of [path.join(env.PNPM_HOME, "bin"), env.PNPM_HOME])
      for (const name of commands)
        for (const t of shimTargetsSpec(path.join(dir, name)))
          if (inside(realOr(t), r)) return "pnpm";
  }
  if (/\/global\/\d+\/(node_modules\/)?\.pnpm\//.test(slash(r))) return "pnpm";
  if (path.basename(path.dirname(modules)) !== "lib") return null;
  const bin = path.join(path.dirname(path.dirname(modules)), "bin");
  for (const name of commands) {
    let t: string;
    try {
      t = realpathSync(path.join(bin, name));
    } catch {
      continue;
    }
    if (inside(t, r)) return "npm";
  }
  return null;
}

/** label(root) of section 5.2, POSIX. */
export function installLabelSpec(root: string, env: Record<string, string | undefined>): string {
  const r = realOr(root);
  if (!slash(`${r}/dist`).includes("node_modules")) return "source";
  const m = findGlobalInstallSpec(r, env);
  if (m) return m;
  const p = slash(r).toLowerCase();
  if (p.includes("/_npx/")) return "npx";
  if (/\/bunx-[^/]+\/node_modules\//.test(p)) return "bunx";
  if (p.includes("/pnpm/dlx/")) return "pnpm dlx";
  if (/\/store\/v\d+\/links\//.test(p)) return "pnpm";
  if (/\/yarn\/(data\/)?global\/node_modules\//.test(p)) return "yarn";
  return path.basename(path.dirname(r)) === "node_modules" ? "project" : "unknown";
}

// ---------------------------------------------------------------------------
// Small probes
// ---------------------------------------------------------------------------

/** "Exists" for the files of rules B1, B2, S5, S9a, S11 and the legacy config.ts: lstat succeeds. */
export function existsNoFollow(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** S9: <home>/.agent-yes is a directory (links followed). */
export function homeDirState(home: string): boolean {
  try {
    return statSync(path.join(home, ".agent-yes")).isDirectory();
  } catch {
    return false;
  }
}

/** S11: one of the three config names in the directory of the executable. */
export function exeDirConfigState(dir: string): boolean {
  return [".agent-yes.config.json", ".agent-yes.config.yml", ".agent-yes.config.yaml"].some((n) =>
    existsNoFollow(path.join(dir, n)),
  );
}

/** The entries of a directory, sorted: for building and comparing layouts. */
export function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
