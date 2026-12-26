// rustify updates template v9: types for updates.mjs. Copy beside it as
// `updates.d.mts` when the package's TypeScript imports updates.mjs.

export type Level = "off" | "notify" | "auto";
export type State = Record<string, string>;
export type GlobalInstall = { manager: "bun" | "npm" | "pnpm"; root: string };
type Env = Record<string, string | undefined>;
type Writable = { write(text: string): unknown };

export const TEMPLATE: string;
export const DAY: number;

export function envName(tool: string): string;
export function inCI(env?: Env): boolean;
/** The level this run works at. <TOOL>_UPDATES=auto does not count when a .env file of the starting directory assigns that name. */
export function level(
  tool: string,
  fallback?: Level,
  env?: Env,
  options?: { own?: Record<string, string> | null; loaded?: Env; dir?: string | null },
): Level;
/** Whether a command line (without the program) is `upgrade`, as the JavaScript reads it (a leading `--` dropped). */
export function isUpgrade(args: string[]): boolean;
/** Whether the variable `name` reaches the background check and the package manager, whatever the user's npm configuration names. */
export function passes(name: string): boolean;
/** Whether the variable `name` can decide where an update comes from, what installs it, or where it goes. */
export function steers(name: string): boolean;
/** PATH without relative entries and a project's node_modules/.bin. */
export function ownPath(value: string, platform?: string): string;
/**
 * `env` with only the user's own values for what steers an update and for what their npm
 * configuration names. When one that steers is also assigned by a .env file of the starting
 * directory, `blocked` says so: check and install nothing. One that is only named to sign in
 * with is left out instead: `leftOut` names it and the file, for the message of an install that fails.
 */
export function updateEnv(
  env?: Env,
  options?: { own?: Record<string, string> | null; loaded?: Env; dir?: string | null },
): { env: Env; blocked: string | null; leftOut: string | null };
/**
 * Marks in `env` (process.env) which variables are not the user's own, and returns it: the
 * environment to start the program's own processes with. Needed for Bun.spawn, and after the
 * program loaded a settings file; for node:child_process importing updates.mjs is enough.
 */
export function markEnv(
  env?: Env,
  options?: { own?: Record<string, string> | null; loaded?: Env; dir?: string | null },
): Env;
/**
 * `env` with only the variables that pass, and `ownPath` for PATH (which is `PATH` on Windows too).
 * Unless `install` is false, also those the user's own npm configuration names as ${NAME}.
 */
export function childEnv(env?: Env, options?: { install?: boolean; platform?: string }): Record<string, string>;

/** A short id for the copy at `root` (FNV-1a of its real path), the same as update_check.rs's `copy_id`. */
export function copyId(root: string, platform?: string): string;
/** <cache>/<tool>/update-check-<copyId>.txt, or update-check.txt without `root`. Throws when there is no home directory. */
export function stateFile(tool: string, env?: Env, platform?: string, root?: string | null): string;
export function readState(file: string): State;
/** Returns whether the state was written. */
export function writeState(file: string, state: State): boolean;
export function due(state: State, now?: number, interval?: number): boolean;

export function parseVersion(v: string): { core: string[]; pre: string[] } | null;
export function compareVersions(a: string, b: string): number;

export function findGlobalInstall(root: string | null | undefined, env?: Env, platform?: string): GlobalInstall | null;
export function installLabel(root: string | null | undefined, env?: Env, platform?: string): string;
export function installCommand(manager: GlobalInstall["manager"], spec: string): string;
export function canUpdate(install: GlobalInstall, platform?: string): boolean;
export function packageRoot(from: string | URL, name: string): string | null;
export function versionAt(root: string): string | null;
export function installedCopy(root: string | null | undefined): boolean;

export function check(options: {
  pkg: string;
  tool: string;
  current: string;
  root: string | null;
  auto?: boolean;
  env?: Env;
  now?: number;
  timeout?: number;
  fetchImpl?: typeof fetch;
  /** What the process that started this one left out (`updateEnv`). */
  leftOut?: string | null;
}): Promise<State>;
export function noticeFor(options: { tool: string; current: string; state: State }): string | null;
export function spawnCheck(options: {
  runtime: string;
  script: string;
  pkg: string;
  tool: string;
  current: string;
  root: string;
  auto?: boolean;
  env?: Env;
}): void;

/**
 * Call once at start: starts a background check when one is due, prints the notice at exit.
 * A process that may never exit normally (a server ended by a signal) calls `finish()` right
 * after its startup output instead: the notice is shown then, once, and not again at exit.
 */
export function onStart(options: {
  pkg: string;
  tool: string;
  from: string | URL;
  level?: Level;
  interval?: number;
  env?: Env;
}): { finish(): void };

/**
 * For long-running processes: every `every` ms (an hour) starts the check detached when one is
 * due by `interval`, and hands each new notice to `onNotice`. Returns stop().
 */
export function watch(options: {
  pkg: string;
  tool: string;
  from: string | URL;
  level?: Level;
  interval?: number;
  every?: number;
  onNotice: (text: string) => void;
  env?: Env;
}): () => void;

/** `<tool> upgrade [--check] [--to <version>]`; resolves to the exit code. */
export function upgrade(options: {
  pkg: string;
  tool: string;
  current: string;
  root: string | null;
  args?: string[];
  env?: Env;
  out?: Writable;
  err?: Writable;
  fetchImpl?: typeof fetch;
  /** How long to wait for a background install that holds the install lock (ms; 5 minutes). */
  lockWait?: number;
  /** What the process that started this one left out (`updateEnv`). */
  leftOut?: string | null;
}): Promise<number>;
