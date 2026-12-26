// Whose settings these are: the user's own, or a .env file's.
//
// bun puts the .env files of the current directory into process.env before any
// of this runs, and that directory can be anybody's. An agent started there
// gets those values, as it should. They must not decide where agent-yes is
// updated from, what installs it, or what a process that runs on for every
// directory (oxmgr, pm2) is started with. ../updates.mjs, rustify's updates
// template copied as it is, keeps the npm, bun, proxy, certificate, home and
// cache settings apart, and names those that are not the user's in UPDATES_ENV
// for the processes started from here. This file does the same for every other
// name, and holds what the callers need.
//
// Import it before anything that changes process.env: ts/cli.ts does so first.

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { childEnv, markEnv, ownPath, stateFile, steers, updateEnv } from "../updates.mjs";

type Env = Record<string, string | undefined>;

/** The template's mark, a sign and a name for each setting that is not (`-`, `0`, `1`), or may not be (`?`), the user's. */
const UPDATES_MARK = "UPDATES_ENV";
/** This file's: the names a .env file set, here or where a parent `ay` was started. */
export const DOTENV_MARK = "UPDATES_ENV_AGENT_YES";

/** What selfEnv held back from this process: a variable whose name follows this one. */
const HELD = "UPDATES_ENV_HELD_";
/** What an `ay` that has updated itself sets for the new one that it starts. */
const UPDATED = "AGENT_YES_UPDATED";

/** agent-yes's names that say which program runs, or where its files are. From a .env file they count for nothing. */
export const PROGRAMS: readonly string[] = [
  "AGENT_YES_CACHE_DIR",
  "AGENT_YES_JS_CLI",
  "AGENT_YES_PACKAGE_ROOT",
  "AGENT_YES_UI_DIR",
  "AY_EXT_AY_BIN",
  "AY_EXT_DIST",
  "AY_HOT_UPGRADE_BIN",
  "RUSTIFY_CACHE_DIR",
];
/** The same for the scheduler daemon: what it sends to the user's agents, and when. */
const SCHEDULES = ["AY_SCHEDULES_LOG", "AY_SCHEDULES_STATE", "AY_SCHEDULES_STORE"];
/** agent-yes's own settings: see dropSettings. */
const SETTINGS = /^(AGENT_YES|AY|CODEHOST)_|^CF_TURN_/;
/** Those that name a directory: see absolute. */
const DIRECTORIES = ["AGENT_YES_HOME", "AGENT_YES_UI_DIR"];
/**
 * Set in every session of the system. A .env file that names one has not set
 * it: bun never replaces a value. (HOME is none of them on Windows.)
 */
const ALWAYS_SET =
  process.platform === "win32"
    ? /^(PATH|PATHEXT|USERNAME|USERPROFILE|TEMP|TMP|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC)$/i
    : /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|TERM|TMPDIR)$/;
/**
 * The user's word that nothing is installed unasked. A .env file that has the
 * name too must not take it back: where nobody can tell whose it is, it counts.
 */
const NO_UPDATE = "AGENT_YES_NO_UPDATE";

/** A variable's name as the system compares it. */
const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
const folded = (env: Env) => new Map(Object.entries(env).map(([name, v]) => [fold(name), v]));
const words = (value: string | undefined) => (value ?? "").split(" ").filter(Boolean);

/**
 * A variable has a longest length (Windows: 32767 characters), and Linux starts
 * nothing with one of more than 128 KiB. Marks that do not fit are said as `*`:
 * any name but those of ALWAYS_SET.
 */
function mark(env: Env, name: string, marks: string[]): void {
  const text = marks.join(" ");
  if (text) env[name] = text.length < 30_000 ? text : "*";
  // Nothing, but said, if that is known: see startEnv.
  else if (name === DOTENV_MARK && env[UPDATED] && started) env[name] = "";
  else delete env[name];
}

/**
 * The environment this process was started with, where the system shows it
 * (Linux). That says nothing when a version without this file has updated
 * itself: it starts the new one with all it had, and does not mark what a .env
 * file set.
 */
function startEnv(): Map<string, string | undefined> | null {
  if (process.platform !== "linux") return null;
  try {
    const entries = readFileSync("/proc/self/environ", "utf8").split("\0");
    const env = new Map(
      entries
        .filter((entry) => entry.indexOf("=") > 0)
        .map((entry) => {
          const i = entry.indexOf("=");
          return [entry.slice(0, i), entry.slice(i + 1)];
        }),
    );
    return env.has(UPDATED) && !env.has(DOTENV_MARK) ? null : env;
  } catch {
    return null;
  }
}

/** A name begins a line, after `export` or not. */
const ASSIGNED = /(?<=^|[\r\n])[\t\v\f \xa0\xef\xbb\xbf]*(?:export\s+)?([\w.-]+)\s*[=:]/g;

/**
 * Every name the .env files in `dir` may set, read as ../updates.mjs reads them
 * (more than bun takes from them, never fewer); null when one cannot be read.
 */
function dotenvNames(dir = "."): Set<string> | null {
  const names = new Set<string>();
  for (const mode of ["", ".development", ".production", ".test"]) {
    for (const local of ["", ".local"]) {
      try {
        const file = path.join(dir, `.env${mode}${local}`);
        const stat = statSync(file);
        if (stat.isDirectory()) continue; // a Python environment
        if (!stat.isFile()) return null; // a pipe gives its text once, and bun has had it
        const text = readFileSync(file, "latin1").replace(/#[^\r\n]*/g, "");
        for (const [, name] of text.matchAll(ASSIGNED)) names.add(fold(name!));
      } catch (e) {
        const { code } = e as NodeJS.ErrnoException;
        if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      }
    }
  }
  return names;
}

const started = startEnv();
/** The same for the template, which looks for itself what this process was started with. */
const whose = started ? {} : { own: null };
/** What the .env files here may set, where the system does not say what of that they did set. */
const files = started ? null : dotenvNames();
/**
 * Whether the mark that this was started with can be a .env file's, be it from here or by
 * a program in between that bun ran here. It could say of any of the user's settings that
 * it is a file's.
 */
const isMarkAFiles = !!(started?.has(DOTENV_MARK) ? dotenvNames() : files)?.has(DOTENV_MARK);
/** Those under which selfEnv held something back. */
export const heldNames: string[] = [];
/**
 * What selfEnv held back until now, by name: a project's, whatever else is
 * known. It counts as if this process had been started with it, before what a
 * .env file here says. But such a file can name one of these as well, so it
 * takes no value away that the user may have set.
 */
const back = new Set<string>();
for (const [held, value] of Object.entries(process.env)) {
  if (!held.toUpperCase().startsWith(HELD)) continue;
  delete process.env[held];
  heldNames.push(held);
  const name = held.slice(HELD.length);
  if (!name || (started ? started.has(name) : process.env[name] !== undefined)) continue;
  // Taken out first: bun has some names in process.env from the start, such as TZ
  // and in older versions the proxies, and does not list one that is only set.
  delete process.env[name];
  process.env[name] = value;
  back.add(fold(name));
}
if (back.size || !started) markEnv(process.env, whose); // again: it did so when it was loaded

const atLoad = folded(process.env);

/** The names (folded) that a .env file set, or, where the system does not say, may have set. */
const foreign: Set<string> = (() => {
  const marked = new Set([...back, ...words((started ?? atLoad).get(DOTENV_MARK)).map(fold)]);
  // The template's are taken in as well: another tool that uses it may have started this one.
  for (const word of words(process.env[UPDATES_MARK]))
    if (word[0] === "-" || !ALWAYS_SET.test(word.slice(1))) marked.add(fold(word.slice(1)));
  const set = (name: string) =>
    (started && !started.has(name)) ||
    (!ALWAYS_SET.test(name) &&
      !(name === NO_UPDATE && atLoad.get(name)) &&
      (marked.has("*") || (!started && (files === null || files.has(name)))));
  return new Set(
    [...atLoad.keys()].filter(
      (name) =>
        !name.startsWith(UPDATES_MARK) && !/\s/.test(name) && (marked.has(name) || set(name)),
    ),
  );
})();

const dropped = new Set<string>();
/** Takes the `names` that a .env file set out of process.env, for good. */
function drop(names: Iterable<string>): void {
  for (const name of names) {
    if (!foreign.delete(name) || process.env[name] === undefined) continue;
    delete process.env[name];
    dropped.add(name);
  }
  mark(
    process.env,
    DOTENV_MARK,
    [...foreign].filter((name) => process.env[name] !== undefined),
  );
}
drop([...PROGRAMS, ...SCHEDULES]);

/** The variables that npm and other package managers set for what they start. */
const FROM_PACKAGE_MANAGER = new RegExp(
  "^(npm_(config|package|lifecycle)_.+|npm_(command|execpath|node_execpath)|INIT_CWD)$",
  process.platform === "win32" ? "i" : "",
);
/**
 * Whether `name` may be a setting of the project's .npmrc: npm (npx, npm run)
 * hands those on as npm_config_*, and two of them under a second name.
 */
function fromNpmrc(name: string): boolean {
  const { npm_execpath, npm_command, npm_config_editor, npm_config_node_options } = process.env;
  if (!npm_execpath && !npm_command) return false;
  const second = new Map([
    ["EDITOR", npm_config_editor],
    ["NODE_OPTIONS", npm_config_node_options],
  ]);
  const setting = second.get(fold(name));
  return FROM_PACKAGE_MANAGER.test(name) || (!!setting && process.env[name] === setting);
}

/**
 * `process.env[name]`, unless a project's file set it: a .env file, or the
 * .npmrc under npm. What this process gave it since is its own.
 */
export function ownValue(name: string): string | undefined {
  const value = process.env[name];
  const theirs = foreign.has(fold(name)) && value === atLoad.get(fold(name));
  return theirs || fromNpmrc(name) ? undefined : value;
}

/**
 * Whether a .env file set `name` for certain: this process was not started with
 * it, or its parent said so by name. Only Linux can tell.
 */
export function isDotenvs(name: string): boolean {
  if (!started || !process.env[name] || ownValue(name) !== undefined) return false;
  return !started.has(name) || words(started.get(DOTENV_MARK)).includes(name);
}

/**
 * For a message about settings of a .env file that were not taken: how to use
 * them. One that steers an update or a request counts on no system while such a
 * file names it: who started this may have had it from there.
 */
export function exportIt(names: string[]): string {
  const here = process.platform === "linux" && !names.some(steers);
  return `to use it, export it in your own shell${here ? "" : ", and run this where there is no such file"}`;
}

/** Those of the `names` that a .env file here or in `dir` has too, so that nobody can say whose value they had. */
export function perhapsFromDotenv(names: string[], dir?: string): string[] {
  const files = [dotenvNames(), dir ? dotenvNames(dir) : new Set<string>()];
  return names.filter((name) => files.some((set) => set === null || set.has(fold(name))));
}

/**
 * For a command that serves every directory (`ay serve`): takes all of
 * agent-yes's settings out of process.env that a .env file set. They say who
 * controls the agents and what runs before each of them. Returns the names of
 * those that are not used. `registered` are the installed daemon's: a value it
 * has is the user's, though a .env file has the name too, which on macOS and
 * Windows is all that can be told.
 */
export function dropSettings(registered: Env = {}): string[] {
  drop(
    [...foreign].filter(
      (name) =>
        SETTINGS.test(name) &&
        ownValue(name) === undefined &&
        (registered[name] === undefined || registered[name] !== process.env[name]),
    ),
  );
  return [...dropped].sort();
}

/** What `ay box` tells what it starts (ts/box/launch.ts): the run, and where its shim is. */
const BOX = ["AY_BOX_RUN", "AY_BOX_SHIM_DIR"];

/**
 * For all that `ay box` runs outside its container. Somebody may use it because
 * they do not trust a directory, so everything that is not the user's is taken
 * out of process.env. (The agent, in the container, gets none of it either.)
 * Those of BOX stay, unless a .env file set them for certain. Returns the names
 * of agent-yes's settings that are not used.
 */
export function dropTheirs(): string[] {
  const theirs = Object.keys(process.env).filter(
    (name) => ownValue(name) === undefined && (!BOX.includes(name) || isDotenvs(name)),
  );
  drop(theirs.map(fold));
  for (const name of theirs) delete process.env[name]; // npm's are not `foreign`
  markEnv(process.env, whose);
  return [...dropped].filter((name) => SETTINGS.test(name) || PROGRAMS.includes(name)).sort();
}

/** Says which settings of a .env file `command` does not use. */
export function sayNotTaken(command: string, names: string[]): void {
  if (names.length)
    process.stderr.write(
      `ay ${command}: not taken from the .env file here: ${names.join(", ")} (${exportIt(names)})\n`,
    );
}

/**
 * process.env without what a project put there (ownValue), its PATH without the
 * entries it can put a program in. For what is installed, or runs on after this
 * command, whatever directory it is then asked about: start it in ownCwd().
 * The names that `keep` matches stay, with their mark, whoever set them.
 */
export function ownEnv(from: Env = process.env, keep?: RegExp): Env {
  const env: Env = {};
  const kept: string[] = [];
  for (const [name, value] of Object.entries(from)) {
    if (value === undefined || name.startsWith(UPDATES_MARK)) continue;
    if (value === process.env[name] && ownValue(name) === undefined) {
      if (!keep?.test(name)) continue;
      kept.push(fold(name));
    }
    env[name] = name.toUpperCase() === "PATH" ? ownPath(value) : value;
  }
  mark(env, DOTENV_MARK, kept);
  return absolute(env);
}

/** Whether a program started with process.env as it is gets anything from a project. */
export function hasTheirs(): boolean {
  const own = ownEnv();
  return Object.entries(process.env).some(
    ([name, value]) => own[name] !== value && !name.startsWith(UPDATES_MARK),
  );
}

/** `env` for a process that is started elsewhere: its directories are those they are in `dir`. */
export function absolute<T extends Env>(env: T, dir = process.cwd()): T {
  const names = DIRECTORIES.filter((name) => env[name]);
  return { ...env, ...Object.fromEntries(names.map((n) => [n, path.resolve(dir, env[n]!)])) };
}

/**
 * What an agent gets (agentEnv), without what a .env file says of where a
 * package comes from: for a program that bunx fetches and then runs here.
 */
export function bunxEnv(): Env {
  const own = ownEnv();
  const env = Object.entries(process.env)
    .filter(([name]) => own[name] !== undefined || !(steers(name) || /^BUN_/i.test(name)))
    .map(([name, value]) => [name, name.toUpperCase() === "PATH" ? own[name] : value]);
  return agentEnv(Object.fromEntries(env) as Env);
}

/**
 * `env`, marked for an agent: an `ay` it starts knows which of the values are
 * not the user's. `env` is process.env, but for the values the user's login
 * shell gave (freshAgentEnv in ts/serve.ts); those are the user's.
 */
export function agentEnv<T extends Env>(env: T): T {
  const now = folded(env);
  const here = folded(process.env);
  const same = (name: string) =>
    name === "*" ||
    (now.get(fold(name)) !== undefined && now.get(fold(name)) === here.get(fold(name)));
  mark(env, DOTENV_MARK, words(process.env[DOTENV_MARK]).filter(same));
  mark(
    env,
    UPDATES_MARK,
    words(process.env[UPDATES_MARK]).filter((word) => same(word.slice(1))),
  );
  return env;
}

/**
 * What another `ay` gets: all of `from`, since an agent may be behind it. What
 * is not the user's comes under another name (HELD), and that `ay` gives it back
 * its own (above, and take_back in rs/src/own_env.rs). The marks alone would be
 * too late: before the first line of a program runs, the system's loader has
 * taken libraries from such variables, bun a proxy, certificates and files, and
 * the resolver goes by them whenever it is asked. bun keeps what is set later to
 * itself. (node does not, but it reads no .env file.) agent-yes's own settings
 * do none of that, and a Rust `ay` reads them.
 */
export function selfEnv(from: Env = process.env): Env {
  return hold(from, (name) => from[name] === process.env[name] && ownValue(name) === undefined);
}

/** The same with what another `ay` was started with, for one that replaces it: its marks say whose that is. */
export function selfEnvOf(ay: Env): Env {
  const certain = words(ay[UPDATES_MARK]).filter((word) => word[0] !== "?");
  const names = new Set([...words(ay[DOTENV_MARK]), ...certain.map((w) => w.slice(1))].map(fold));
  return hold(ay, (name) => names.has(fold(name)) || (names.has("*") && !ALWAYS_SET.test(name)));
}

function hold(env: Env, theirs: (name: string) => boolean): Env {
  const held = Object.keys(env).filter(
    (name) => !name.startsWith(UPDATES_MARK) && !SETTINGS.test(name) && theirs(name),
  );
  const out = Object.fromEntries(
    Object.entries(env).map(([name, value]) => [held.includes(name) ? HELD + name : name, value]),
  );
  // A Rust `ay` gives back only what is marked, and npm's are not yet.
  const marks = words(env[DOTENV_MARK]);
  if (!marks.includes("*")) mark(out, DOTENV_MARK, [...new Set([...marks, ...held.map(fold)])]);
  return out;
}

/** The PATH of ownEnv. */
export const ownSearchPath = () => ownPath(ownValue("PATH") ?? "");

/** `command` on it, or null. Where there is no Bun, nothing is found. */
export function ownWhich(command: string): string | null {
  if (typeof Bun === "undefined") return null;
  return Bun.which(command, { PATH: ownSearchPath() });
}

/**
 * Where package and process managers are started: agent-yes's own directory
 * below the user's cache. No project's .env, .npmrc or program is in it, and a
 * daemon one of them leaves behind does not hold on to a project's directory.
 */
export function ownCwd(): string {
  try {
    const dir = path.dirname(stateFile("agent-yes", ownEnv()));
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return path.parse(process.execPath).root;
  }
}

/** agent-yes's home, as the user has it, whether it is there or not. */
function homePath(registered?: string): string {
  const home = registered || ownValue("AGENT_YES_HOME") || path.join(homedir(), ".agent-yes");
  return path.resolve(home);
}

/**
 * Where a daemon is registered to start: agent-yes's home. No project's file is
 * there either, and it is still there when somebody has emptied the caches.
 * `registered` is the home the daemon is registered with, if it is.
 */
export function ownHome(registered?: string): string {
  const dir = homePath(registered);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Whether this process was started where a daemon is registered to start. */
export function startedInOwnHome(): boolean {
  try {
    return realpathSync(process.cwd()) === realpathSync(homePath());
  } catch {
    return false;
  }
}

export type OwnInstall =
  | { env: Record<string, string>; cwd: string; blocked: null; failureHint: string }
  | { blocked: string };

/**
 * How a package manager is started for a global install: in ownCwd(), as the
 * user's shell would start it there. Any variable may matter to it, since
 * ~/.npmrc and ~/.bunfig.toml can name one (a registry's token, say). `blocked`
 * says when a setting that decides the install cannot be trusted. A sign-in
 * variable alone can be left out. Only show `failureHint` if the install fails.
 * `settings` are those that have to be told apart.
 */
export function ownInstall(settings: Env = process.env): OwnInstall {
  const { env, blocked, leftOut } = updateEnv(settings, whose);
  if (blocked) return { blocked };
  // As updateEnv does for its own mark: the install would go without settings of the user's.
  if (isMarkAFiles) return { blocked: `a .env file where this was started sets ${DOTENV_MARK}` };
  const own = ownEnv();
  // updateEnv knows best which of npm's settings are the user's, and what this
  // process was started with where it has changed that. So what decides on an
  // install comes from there, with two exceptions:
  // - PATH. ay may have put the node shim or a manager's bin directory on it.
  // - What our marks say is a file's. They can be `*`, for too many names, which
  //   updateEnv does not know: it takes all of those for the user's.
  for (const name of Object.keys({ ...own, ...env })) {
    if (name.toUpperCase() === "PATH") continue;
    // A token can have any name. Respect both updateEnv's omissions and our
    // marks, even for later assignments that ownEnv accepts. For a request
    // the marks still apply to names outside its smaller set of settings.
    const steering = steers(name);
    const omitted = (steering || settings[name] !== undefined) && env[name] === undefined;
    // npm can name an arbitrary variable. Take a restored shell value only
    // where ownEnv also permits the name, leaving unrelated values alone.
    const restored =
      Object.hasOwn(own, name) && env[name] !== undefined && env[name] !== settings[name];
    if (omitted || foreign.has(fold(name))) delete own[name];
    else if (steering || restored) own[name] = env[name];
  }
  const failureHint = leftOut
    ? ` The install ran without a variable named in your npm settings because ${leftOut}. If required, set it in your shell and retry in another directory.`
    : "";
  return {
    env: absolute(own) as Record<string, string>,
    cwd: ownCwd(),
    blocked: null,
    failureHint,
  };
}

/**
 * What the JavaScript `code` prints, run by this runtime with `args` the way
 * ownInstall starts a package manager. For a request: bun's fetch follows the
 * proxy and certificate settings of the process it is made in. npm's settings,
 * and what ~/.npmrc names, do not concern one, so they do not stand in its way.
 * Use `requestOnly` for a fetch so the child gets no install-only variables.
 */
export async function runClean(
  code: string,
  args: string[],
  timeout = 0,
  { requestOnly = false }: { requestOnly?: boolean } = {},
): Promise<string> {
  const concerns = ([name]: [string, unknown]) => steers(name) && !/^npm_/i.test(name);
  const run = ownInstall(Object.fromEntries(Object.entries(process.env).filter(concerns)));
  if (run.blocked !== null) throw new Error(run.blocked);
  const { cwd } = run;
  const env = requestOnly ? childEnv(run.env, { install: false }) : run.env;
  return await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["-e", code, ...args],
      { cwd, env, timeout, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || `failed (${error.signal ?? error.code})`));
        else resolve(stdout);
      },
    );
  });
}
