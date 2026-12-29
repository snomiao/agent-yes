/**
 * `ay` as a native command, as the JavaScript has to know it.
 *
 * In the packed native package the npm command `ay` is not a script any more:
 * rustify's launcher makes it the Rust binary. That file can lie in two places
 * (rustify launcher v5):
 *
 *   <package>/rustify/ay
 *       Linux and macOS under bun and npm: a hard link to the platform
 *       package's binary. The packer puts a `package.json` beside it, and the
 *       package's own `package.json` lies one directory above.
 *   <cache>/agent-yes/bin/<version>/commands-<hash>/ay[.exe]
 *       pnpm, and Windows. The launcher writes the file `package-root` beside
 *       it: the path of the package's directory.
 *
 * Code that hands the `ay` on PATH to bun as a script, or that starts a file
 * as the agent runner, asks here first: bun cannot run a native file, and a
 * file at a command's place is never the runner. For every path of a package
 * without a launcher, `ayScript` returns its argument and `isCommandPlace` is
 * false.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { ownWhich } from "./ownEnv.ts";

/** How the launcher names a commands directory: `commands-<hash>`. */
const COMMANDS_PREFIX = "commands-";
/** The record of a commands directory: the package's directory, as UTF-8 text. */
const RECORD = "package-root";

type Which = (command: string) => string | null;

/** The directory `file` really lies in: links resolved, where they resolve. */
function placeOf(file: string): string {
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // Not there, or not to be read: its place is where the path says.
  }
  return path.dirname(real);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The package's JavaScript entry under `root`, when it is there. */
function entryUnder(root: string): string | undefined {
  const entry = path.join(root, "dist", "agent-yes.js");
  return existsSync(entry) ? entry : undefined;
}

/**
 * The directory a record names: its text without one line end after it, when
 * that is an absolute path. Read as the launcher's own helper reads it: text
 * that is not UTF-8 is no record.
 */
function recordedRoot(record: string): string | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(record));
  } catch {
    return undefined;
  }
  const root = text.replace(/\r?\n$/, "");
  return path.isAbsolute(root) ? root : undefined;
}

/**
 * Whether `file` lies at a command's place: never to be started as the
 * runner, never to be handed to bun as a script. It asks for no package: a
 * place whose package is gone is a command's place too.
 */
export function isCommandPlace(file: string): boolean {
  const dir = placeOf(file);
  return isFile(path.join(dir, "package.json")) || path.basename(dir).startsWith(COMMANDS_PREFIX);
}

/**
 * The JavaScript entry behind a path of `ay` when that path is a native
 * command of an installed package; otherwise the path itself.
 */
export function ayScript(file: string): string {
  const dir = placeOf(file);
  const above = path.dirname(dir);
  // <package>/rustify/ay: the packer's marker beside it, the package above.
  if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(above, "package.json"))) {
    const entry = entryUnder(above);
    if (entry) return entry;
  }
  // <…>/commands-<hash>/ay: the record beside it names the package.
  if (path.basename(dir).startsWith(COMMANDS_PREFIX)) {
    const root = recordedRoot(path.join(dir, RECORD));
    const entry = root && entryUnder(root);
    if (entry) return entry;
  }
  return file;
}

/**
 * `ayScript` of the `ay` on PATH, or of `fallback` when none is there;
 * undefined when there is neither. Not one that a project put on PATH: a
 * daemon is started with it. (`which` is the lookup, replaceable in tests.)
 */
export function ayScriptOnPath(fallback?: string, which: Which = ownWhich): string | undefined {
  const file = which("ay") ?? fallback;
  return file === undefined ? undefined : ayScript(file);
}

/** The `ay` that runs now, to run once more. */
export function selfCommand(script = process.argv[1], execPath = process.execPath): string[] {
  return script && /\.(c|m)?[jt]s$/.test(script) ? [execPath, script] : [script || "ay"];
}

/** How an agent is started again: with the `agent-yes` on PATH (as above), or with this one. */
export function agentYesCommand(
  which: Which = ownWhich,
  script = process.argv[1] ?? "",
  execPath = process.execPath,
): string[] {
  const onPath = which("agent-yes");
  if (onPath) return [onPath];
  // Not `cy` and the like, which start one agent and no other.
  const beside = path.join(placeOf(script), "agent-yes.js");
  return [execPath, existsSync(beside) ? beside : path.resolve(script)];
}

/**
 * How to start `file`, a path that `ayScript` or `ayScriptOnPath` gave: a
 * Windows program (`.exe`, `.cmd`, `.bat`) by itself, anything else (the
 * JavaScript entry, a `#!/usr/bin/env bun` script) through the runtime that
 * runs this process. The same choice as `serveLauncher` in ts/serve.ts.
 */
export function ayLauncher(
  file: string,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): string[] {
  return platform === "win32" && /\.(exe|cmd|bat)$/i.test(file) ? [file] : [execPath, file];
}
