// rustify updates template v9. Copy this file into the package as
// `updates.mjs`, next to package.json, and list it in package.json "files".
// Its Rust half is templates/updates/update_check.rs. The standard it
// implements is rustify's docs/updates.md: levels U1 (tell the user), U3 (an
// `upgrade` command) and U4 (install in the background).
//
// Plain JavaScript with no dependencies, so node 18+ and bun both run it:
// from the package's own JavaScript (import it), and from its native binary,
// which starts `node updates.mjs check …` (or bun) in the background when a
// check is due. The native binary never talks to the network itself.
//
// What the user gets:
// - At most one notice per check (a day by default). It goes to stderr, only
//   when stderr is a terminal, never in CI, after the command's own output:
//     slack-hub 2.4.0 is available (this is 2.3.0). Update: npm install -g slack-hub@latest
// - Nothing at all for a copy that is not a global install (a project's
//   dependency, npx, bunx, a checkout): there the project's lockfile decides.
// - `<tool> upgrade` installs the latest version with the package manager
//   that installed this copy; `--check` only reports; `--to <version>` picks one.
// - At level "auto", the background check also installs the update. The new
//   version runs from the next start.
//
// v9 (from v8): a variable that the user's npm configuration names only to sign
// in with (a registry token), and that a .env file beside the start assigns
// too, no longer stops updates. The check and the install go on without it; a
// failed install says which one was left out, and which file sets it.
//
// v8 (from v7): a setting that can start an install or steer it does not count
// when a .env file of the directory this starts in assigns its name, on every
// system and in every function alike. <TOOL>_UPDATES=auto is one of them now.
// - An `auto` set aside leaves the level the user has set, else the tool's
//   default; `onStart` and `watch` say so once. Any other setting stops updates
//   there, and `upgrade` says why.
// - A file's `off` or `notify` counts, but never over a lower level of the
//   user's; `markEnv` tells the next process of that level too.
// - A comment in such a file names nothing.
//
// v7 (from v6):
// - An install gets the variables that the user's own npm configuration names
//   as ${NAME} (a registry token, say), with the values the user started this
//   with (`npmNames`). A check that installs nothing does not get them.
// - Under npx, bunx or a package script, a project's .npmrc stops updates only
//   when a setting it names was handed on and could matter (`handedOn`).
// - The user's NODE_USE_SYSTEM_CA and NIX_SSL_CERT_FILE count, as the other
//   certificate settings do.
// - `childEnv` spells PATH that way on Windows, where it is often `Path`.
//
// v6 (from v5): the directory a command runs in never decides where an update
// comes from, which program installs it, or where it is written.
// - `updateEnv` tells the user's own variables from those a .env file of that
//   directory put into process.env. The registry, proxy, certificate, home,
//   cache and package manager settings come from the user's alone. Where the
//   two cannot be told apart no check runs, and `upgrade` says why (exit 1).
// - The registry is asked from a process that has none of the file's values.
// - A relative directory in PATH, and a project's node_modules/.bin, are not
//   searched for the runtime or the package manager.
// - The state directory is an absolute path, or there is no check.
// - A process the program starts for itself (a daemon, a supervisor) inherits
//   a file's values as ordinary variables. `markEnv` names them in the
//   variable UPDATES_ENV, which that process reads. Importing this file marks
//   process.env; Bun.spawn does not pass that on by itself, so it needs
//   `env: markEnv()`.
// - npm (npx, npm run) hands the settings of a project's .npmrc on as
//   variables, and those do not count either (narrowed in v7).
//
// v5 (from v4): `onStart` returns `{ finish }`, the JavaScript twin of the
// Rust half's `Updates::finish()`. A long-running process, such as a server
// that ends by a signal (which skips exit hooks), calls `finish()` right after
// its startup output to show the notice then; it is shown once, and not again
// at exit. Code that ignores the return value behaves as in v4.
//
// v2 (from v1): `upgrade --help` prints usage instead of upgrading, and
// `upgrade` rejects options it does not know; a notice is worked out when it
// is printed, so one made stale during the run (`<tool> upgrade`, a finished
// background install) is not shown; `watch` follows the shared schedule,
// starts the check detached (it never installs inside the long-running
// process) and tells "installed, runs from the next start" by the version
// the process runs; level auto skips a version that is already on disk.
//
// v4 (from v3): on Windows the copy id comes from the long path
// (fs.realpathSync.native, as Rust's canonicalize gives it), so a path with an
// 8.3 short name (C:\Users\RUNNER~1\…) no longer splits one copy's state in two.
//
// v3 (from v2, rustify issue #98):
// - Each copy keeps its own state (update-check-<copyId>.txt), so a project's
//   copy no longer silences the global copy or shows it the wrong command.
// - The background check, and every install, start in the state directory with
//   only the variables they need (`childEnv`): a project's .env, which bun
//   loads from the working directory, and keys or tokens never reach them.
// - `upgrade` waits for a background install that holds the install lock,
//   rather than installing beside it.
// - No checks under sudo (SUDO_USER set): root would write into the user's cache.
// - A failed spawn of the background check can no longer end the command.
// - `isUpgrade(args)` reads `upgrade` as the JavaScript sees it, `--` dropped.
//
// The level comes from <TOOL>_UPDATES=off|notify|auto (`auto` from the user
// alone), else the tool's default. Updates are off when <TOOL>_NO_UPDATE_NOTIFIER or
// NO_UPDATE_NOTIFIER is set, in CI, when NODE_ENV is "test", and under sudo.
//
// State lives in <cache>/<tool>/update-check-<copyId>.txt as key=value lines,
// so the Rust half reads it with no JSON parser:
//   attempted, checked   when a check last started / last succeeded (ms)
//   latest               the registry's `latest` version
//   deprecated           the deprecation message of `deprecatedVersion`
//   command              how this copy is updated; empty when it is not a global install
//   installed, failed    what the last background install did (level "auto")
//   notified             the `checked` whose notice was shown
//   toldAuto             set once the user was told that their `auto` does not count

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE = "rustify updates template v9";
export const DAY = 24 * 60 * 60 * 1000;

const set = (v) => typeof v === "string" && v !== "";

/** The <TOOL> of the variable names: `slack-hub` gives `SLACK_HUB`. */
export function envName(tool) {
  return tool.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/** Whether this runs in CI, as the CI services say it. */
export function inCI(env = process.env) {
  if (set(env.CI) && env.CI !== "0" && env.CI.toLowerCase() !== "false") return true;
  return ["CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL"].some((k) =>
    set(env[k]),
  );
}

/** Whether updates are off, whatever level is chosen. */
function turnedOff(tool, env) {
  // Under sudo, root would write the state into the user's cache, which the
  // user's own runs then cannot update.
  return inCI(env) || env.NODE_ENV === "test" || ["NO_UPDATE_NOTIFIER", `${envName(tool)}_NO_UPDATE_NOTIFIER`, "SUDO_USER"].some((k) => set(env[k]));
}

/** The level that the value of a <TOOL>_UPDATES variable says, or undefined. */
const levelIn = (value) => ["off", "notify", "auto"].find((l) => l === (value ?? "").trim().toLowerCase());

/**
 * "off", "notify" or "auto": the level this run works at. An `auto` that a file
 * of the current directory may have set does not count (`userLevel`); the
 * options are those of `updateEnv`.
 */
export function level(tool, fallback = "notify", env = process.env, options = {}) {
  if (turnedOff(tool, env)) return "off";
  const name = `${envName(tool)}_UPDATES`;
  const given = env[name];
  // A value that differs from process.env's is the caller's own decision.
  return levelIn(given !== undefined && given === process.env[name] ? userLevel(name, given, provenance(options)) : given) ?? fallback;
}

/** What to tell the user when an `auto` does not count because of a .env file, or null. */
function setAside(tool, env, options = {}) {
  const name = `${envName(tool)}_UPDATES`;
  if (turnedOff(tool, env) || levelIn(env[name]) !== "auto" || env[name] !== process.env[name]) return null;
  const origin = provenance(options);
  const reason = userLevel(name, env[name], origin) === undefined && besideReason(origin.files, name);
  return reason ? `${tool}: ${name}=auto does not count here, because ${reason}. Set it in your shell or the service's definition, and not in a .env file.` : null;
}

/** Says `text`, if there is one, unless this copy has said it before, or cannot remember that it did. */
function tellOnce(file, text, say) {
  const state = text ? readState(file) : {};
  if (!text || state.toldAuto) return;
  if (writeState(file, { ...state, toldAuto: "1" })) say(text);
}

/** Whether a command line (without the program) is `upgrade`, as the JavaScript reads it: bun drops a leading `--`. */
export function isUpgrade(args) {
  const a = args[0] === "--" ? args.slice(1) : args;
  return String(a[0] ?? "").toLowerCase() === "upgrade";
}

// The variables the background check and the package manager get, in two
// kinds. SWITCH_*: whether to check at all, and in which language. STEER_*:
// where an update comes from, what installs it and where it goes (the homes
// and caches, the npm, bun and pnpm settings, proxies and certificates, and
// what a runtime and a version manager's shim need to start). update_check.rs
// has the same lists.
const SWITCH_EXACT = new Set(
  "CI CONTINUOUS_INTEGRATION GITHUB_ACTIONS GITLAB_CI BUILDKITE TF_BUILD JENKINS_URL NODE_ENV NO_UPDATE_NOTIFIER LANG USER LOGNAME".split(" "),
);
const SWITCH_SUFFIX = ["_UPDATES", "_NO_UPDATE_NOTIFIER"];
const STEER_EXACT = new Set(
  (
    "HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA TMPDIR TEMP TMP " +
    "PATH PATHEXT SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PNPM_HOME N_PREFIX " +
    "HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY NODE_EXTRA_CA_CERTS NODE_USE_SYSTEM_CA " +
    "SSL_CERT_FILE SSL_CERT_DIR NIX_SSL_CERT_FILE"
  ).split(" "),
);
const STEER_PREFIX = ["XDG_", "NPM_CONFIG_", "BUN_INSTALL", "BUN_CONFIG_", "COREPACK_", "VOLTA_", "ASDF_", "MISE_", "FNM_", "NVM_", "NODENV_"];

/** Whether the variable `name` can decide where an update comes from, what installs it, or where it goes. */
export function steers(name) {
  const n = name.toUpperCase();
  return STEER_EXACT.has(n) || STEER_PREFIX.some((p) => n.startsWith(p));
}

/** Whether the variable `name` reaches the background check and the package manager, whatever the user's npm configuration names. */
export function passes(name) {
  const n = name.toUpperCase();
  return steers(n) || SWITCH_EXACT.has(n) || n.startsWith("LC_") || SWITCH_SUFFIX.some((s) => n.endsWith(s));
}

/** Whether `p` names one place whatever the current directory (and, on Windows, drive) is. */
function isAbsolute(p, platform = process.platform) {
  return typeof p === "string" && (platform === "win32" ? /^([a-z]:[\\/]|[\\/]{2})/i.test(p) : p.startsWith("/"));
}

/**
 * PATH without what a project can put there: relative (and empty) entries,
 * which are looked up in the current directory, and a node_modules/.bin.
 */
export function ownPath(value, platform = process.platform) {
  const sep = platform === "win32" ? ";" : ":";
  return value
    .split(sep)
    .filter((entry) => {
      const dir = platform === "win32" ? entry.replace(/"/g, "") : entry;
      return isAbsolute(dir, platform) && !/[\\/]node_modules[\\/]+\.bin[\\/]*$/i.test(dir);
    })
    .join(sep);
}

/**
 * `env` without what the background check and the package manager must not
 * get. With `install` (the default), also the variables that the user's own
 * npm configuration names, as the user has them. On Windows the PATH is
 * `PATH` in it, however `env` spells it.
 */
export function childEnv(env = process.env, { install = true, platform = process.platform } = {}) {
  const own = install ? updateEnv(env) : null;
  const names = own && !own.blocked ? npmNames(Object.entries(own.env)) : new Set();
  const child = {};
  for (const [name, given] of Object.entries(env)) {
    const value = names.has(fold(name)) ? own.env[name] : passes(name) ? given : undefined;
    if (value === undefined) continue;
    if (name.toUpperCase() !== "PATH") child[name] = value;
    else if (platform !== "win32") child[name] = ownPath(value, platform);
    else if (name === "PATH" || env.PATH === undefined) child.PATH = ownPath(value, platform);
  }
  return child;
}

// ─── whose variables these are ────────────────────────────────────────────
//
// bun puts the .env files of the current directory into process.env before
// the program starts, and a program may load them itself. That directory can
// be anybody's, so a variable that steers an update counts only when it is
// the user's own. Neither runtime says which are, so the files bun loads are
// read: a name that one of them assigns does not count, even where this
// process seems to have been started with it, for a bun that started this one
// hands a file's values on like any other. What the program itself added since
// this file was loaded does not count either; nor, on Linux, does what the
// process was not started with, as the kernel keeps it.

/** A variable's name as the system compares it. */
function fold(name) {
  return process.platform === "win32" ? name.toUpperCase() : name;
}
/** `env[name]`; for Windows in any case, as process.env has it but a copy of it has not. */
function valueOf(env, name, platform = process.platform) {
  if (env[name] !== undefined || platform !== "win32") return env[name];
  const n = name.toUpperCase();
  return Object.entries(env).find(([k, v]) => v !== undefined && k.toUpperCase() === n)?.[1];
}
const folded = (env) => new Map(Object.entries(env).map(([name, value]) => [fold(name), value]));

const DOTENV = ["", ".development", ".production", ".test"].flatMap((mode) => [`.env${mode}`, `.env${mode}.local`]);

// process.env before the program changed it: import this file before loading
// any other settings file into process.env.
const AT_LOAD = folded(process.env);

// The .env files bun loaded are those of the directory it started in.
const STARTED_IN = (() => {
  try {
    return process.cwd();
  } catch {
    return null;
  }
})();

let startedWith;
/** The environment this process was started with, or null where the system does not show it. */
function startEnv() {
  if (startedWith !== undefined) return startedWith;
  startedWith = null;
  if (process.platform === "linux") {
    try {
      const env = Object.create(null);
      for (const entry of readFileSync("/proc/self/environ", "utf8").split("\0")) {
        const i = entry.indexOf("=");
        if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
      }
      startedWith = env;
    } catch {}
  }
  return startedWith;
}

/**
 * What the .env files in `dir` assign: `{ names: Map(name → file), unread }`.
 * As bun's parser reads them: a name begins a line, after `export` or not, and
 * a `#` ends one. Lines within a quoted value are taken as lines too, so there
 * can be more names than it sets. `unread` says why a file could not be read.
 */
function dotenvNames(dir) {
  const names = new Map();
  let unread = null;
  for (const file of dir === null ? [] : DOTENV) {
    let text;
    try {
      const at = path.join(dir, file);
      const stat = statSync(at);
      if (stat.isDirectory()) continue; // a Python environment
      // A pipe gives its text once, and the runtime has had it.
      if (!stat.isFile()) throw new Error("not a regular file");
      text = readFileSync(at, "latin1");
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") unread ??= `./${file} cannot be read`;
      continue;
    }
    const lines = text.replace(/#[^\r\n]*/g, "");
    for (const [, name] of lines.matchAll(/(?<=^|[\r\n])[\t\v\f \xa0\xef\xbb\xbf]*(?:export\s+)?([\w.-]+)\s*[=:]/g)) if (!names.has(fold(name))) names.set(fold(name), file);
  }
  return { names, unread };
}
// Read once: a file changed later is not the one the runtime loaded.
let startedBeside;
const besideStart = () => (startedBeside ??= dotenvNames(STARTED_IN));

/** Why a variable may be one of those files', or null. A file that names MARK could hide what the others set. */
function besideReason(files, name) {
  if (files.unread) return files.unread;
  const of = files.names.get(fold(name)) ?? files.names.get(fold(MARK));
  return of ? `./${of} sets ${files.names.has(fold(name)) ? name : MARK}` : null;
}

// ${NAME} in the user's npm configuration never stands for one of these: a
// package manager or a shell sets them from the project or the directory it
// runs in, or they are options that run code.
const NPM_NAMES_NEVER = new Set("NODE_OPTIONS BUN_OPTIONS NODE EDITOR INIT_CWD PWD OLDPWD".split(" "));
// Nor for what package managers set for a script. In lower case, except on
// Windows, where case makes no difference: NPM_TOKEN is the user's.
const NPM_SETS = new RegExp("^npm_(?:(?:package|config|lifecycle)_|(?:command|execpath|node_execpath)$)", process.platform === "win32" ? "i" : "");

/** An npm setting's name, by which npm's spellings of its variable are one (`npm_config_save-exact` is SAVE_EXACT); null for any other variable. */
const setting = (name) => (/^npm_config_./i.test(name) ? name.slice(11).replace(/-/g, "_").toUpperCase() : null);
const settingsIn = (vars) => new Map([...vars].filter(([name]) => setting(name)).map(([name, value]) => [setting(name), value]));

/**
 * The variables (as `fold` gives them) that the npm configuration files of
 * the user with the variables `vars` name as ${NAME}: ~/.npmrc, or the file
 * their npm_config_userconfig says, and the one npm_config_globalconfig says.
 * A project's .npmrc is never read for this. Each with whether it steers an
 * install there: all but one that is only named to sign in with does.
 */
function npmNames(vars) {
  const all = new Map([...vars].filter(([, value]) => value !== undefined).map(([name, value]) => [fold(name), value]));
  const settings = settingsIn(all);
  const home = all.get(process.platform === "win32" ? "USERPROFILE" : "HOME");
  const names = new Map();
  for (let file of [settings.get("USERCONFIG") || "~/.npmrc", settings.get("GLOBALCONFIG")]) {
    if (/^~[\\/]/.test(file ?? "") && isAbsolute(home)) file = path.join(home, file.slice(2));
    if (!isAbsolute(file)) continue;
    let text;
    try {
      if (!statSync(file).isFile()) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/[\r\n]+/)) {
      if (/^\s*[;#]/.test(line)) continue;
      const signsIn = /^\s*(?:\/\/|_|(?:username|email)\s*=)/.test(line);
      // As npm reads them (an odd number of backslashes before it: plain
      // text), with npm's ${NAME?} and pnpm's ${NAME-default}.
      for (const [, escapes, body] of line.matchAll(/(?<!\\)(\\*)\$\{([^${}]+)\}/g)) {
        if (escapes.length % 2) continue;
        for (const name of [body, /^([^:?-]+)(?::?-|\?$)/.exec(body)?.[1]]) {
          if (name && !NPM_SETS.test(name) && !NPM_NAMES_NEVER.has(name.toUpperCase())) names.set(fold(name), !signsIn || !!names.get(fold(name)));
        }
      }
    }
  }
  return names;
}

/** Whether `name` is a <TOOL>_UPDATES. */
const isSwitch = (name) => fold(name).endsWith("_UPDATES");
/** Whether this is <TOOL>_UPDATES=auto, which has updates installed unasked. */
const isAuto = (name, value) => isSwitch(name) && levelIn(value) === "auto";

/** Whose the variables are: what the start says (`startedAs`), and what the .env files beside it assign. */
function provenance({ own = startEnv(), loaded = AT_LOAD, dir } = {}) {
  return { ...startedAs(own, loaded), files: dir === undefined ? besideStart() : dotenvNames(dir) };
}

/**
 * The value of a <TOOL>_UPDATES variable that counts, or undefined: the
 * user's `off` or `notify` unless it is lower now, an `auto` only when it is
 * surely the user's, and anything else as it is (it can only do less).
 */
function userLevel(name, value, { known, marks, files }) {
  const mine = known.get(fold(name));
  if (["off", "notify"].includes(levelIn(mine))) return levelIn(value) === "off" ? value : mine;
  if (!isAuto(name, value)) return value;
  return isAuto(name, mine) && marks.get(fold(name)) !== "?" && !besideReason(files, name) ? mine : undefined;
}

// What a process this program starts must know of the variables it inherits:
// `-NAME`, a file's or the program's, and `?NAME`, perhaps the user's, one
// after the other with a space between. For a <TOOL>_UPDATES that was replaced,
// `0NAME` and `1NAME` say that the user's is `off` or `notify`.
// update_check.rs reads and writes the same.
const MARK = "UPDATES_ENV";

/** `{ known, marks }`: the user's variables, and what the process that started this one said of the others. */
function startedAs(own, loaded) {
  const known = own ? folded(own) : loaded === AT_LOAD ? new Map(AT_LOAD) : folded(loaded);
  const marks = new Map();
  for (const word of (known.get(fold(MARK)) ?? "").split(" ")) {
    if (/^[-?01]./.test(word)) marks.set(fold(word.slice(1)), word[0]);
  }
  for (const [name, sign] of marks) {
    if (sign === "-") known.delete(name);
    else if (sign !== "?" && isSwitch(name)) known.set(name, sign === "0" ? "off" : "notify");
  }
  return { known, marks };
}

/**
 * Marks in `env` (and returns it) which of its variables are not the user's,
 * for a process of the program's own that gets it. Values stay as they are.
 * process.env is marked when this file is loaded, which is enough for
 * node:child_process. Bun.spawn does not see that: give it `env: markEnv()`.
 * Call it again after loading a settings file into process.env.
 */
export function markEnv(env = process.env, options = {}) {
  const origin = provenance(options);
  const { known, marks, files } = origin;
  const names = npmNames(known);
  const words = [];
  for (const [name, value] of Object.entries(env)) {
    // What the caller gives itself is its own decision.
    if (value === undefined || value !== process.env[name]) continue;
    const mine = known.get(fold(name));
    const less = isSwitch(name) ? ["off", "notify"].indexOf(levelIn(mine)) : -1;
    if (!steers(name) && !names.has(fold(name)) && !isAuto(name, value) && less < 0) continue;
    let sign = marks.get(fold(name));
    if (less >= 0) sign = userLevel(name, value, origin) === value ? null : String(less);
    else if (mine === undefined) sign ??= "-";
    else if (mine !== value || besideReason(files, name)) sign = "?";
    if (sign && !/\s/.test(name)) words.push(sign + name);
  }
  if (words.length) env[MARK] = words.join(" ");
  else delete env[MARK];
  return env;
}
// Now, so that the files are also read before anything can change them.
try {
  markEnv();
} catch {}

// Settings that say nothing about where a global install comes from, what runs
// in it or where it goes. One that a project's .npmrc names is left out of
// what the check and the install get; any other one handed on stops them.
const NPM_INERT = new Set(
  (
    "ENGINE_STRICT SAVE SAVE_EXACT SAVE_PREFIX SAVE_WORKSPACE_PROTOCOL PACKAGE_LOCK FUND AUDIT AUDIT_LEVEL PROGRESS LOGLEVEL " +
    "COLOR UNICODE HEADING MESSAGE GIT_TAG_VERSION TAG_VERSION_PREFIX UPDATE_NOTIFIER LEGACY_PEER_DEPS STRICT_PEER_DEPS " +
    "AUTO_INSTALL_PEERS STRICT_PEER_DEPENDENCIES PREFER_WORKSPACE_PACKAGES LINK_WORKSPACE_PACKAGES RESOLUTION_MODE NODE_LINKER " +
    "SHAMEFULLY_HOIST HOIST HOIST_PATTERN PUBLIC_HOIST_PATTERN ACCESS PROVENANCE"
  ).split(" "),
);
// What pnpm sets of its own accord for the commands it starts (and bun, inside one of its scripts).
const PNPM_OWN = new Set("USER_AGENT NODE_GYP LOCAL_PREFIX".split(" "));

/**
 * What the package manager that started this process (npx, bunx, a package
 * script) handed on of a project's settings: `{ reason, drop }`. `reason`
 * says why the npm_config_* variables may be a project's, or is null; `drop`
 * holds the settings to leave out. Measured with npm 9.2, 10.9 and 11.19, bun
 * 1.3.14 to 1.4.5 and pnpm 11.7:
 * - npm sets npm_config_* for every setting that is not npm's default, those
 *   of the project's .npmrc among them, except names that begin with `@`, `/`
 *   or `_` (a scope's registry, tokens). It always names itself in
 *   npm_execpath, and the project in npm_config_local_prefix.
 * - An npm, npx or bun that such a command starts in another directory hands
 *   the first project's settings on too, but names only its own project.
 *   What still shows the first one: npm puts its node_modules/.bin in PATH,
 *   and a --prefix that chose it stays in npm_config_prefix. So the .npmrc
 *   beside each of those counts as well.
 * - bun hands on nothing from .npmrc or bunfig.toml. Inside another package
 *   manager's script it leaves that one's npm_execpath as it is.
 * - pnpm 11 hands on nothing either. Older ones may; then there are more
 *   variables than its own.
 */
function handedOn(known) {
  const get = (name) => known.get(fold(name));
  const drop = new Set();
  const because = (reason) => ({ reason, drop });
  const by = get("npm_execpath");
  if (!set(get("npm_command")) && !set(by)) return because(null);
  const agent = /^[\w.-]+\/[\w.-]+/.exec(get("npm_config_user_agent") ?? "")?.[0] ?? "";
  if (agent.startsWith("bun/") && /(^|[\\/])bunx?(\.exe)?$/i.test(by ?? "")) return because(null);
  const handed = settingsIn(known);
  const project = get("npm_config_local_prefix");
  if (!handed.has("GLOBAL_PREFIX") || !isAbsolute(project)) {
    // Not npm.
    for (const name of handed.keys()) if (NPM_INERT.has(name)) drop.add(name);
    if (agent.startsWith("pnpm/") && [...handed.keys()].every((name) => PNPM_OWN.has(name) || drop.has(name))) return because(null);
    return because("a package manager started this and may have handed on a project's settings");
  }
  const home = get(process.platform === "win32" ? "USERPROFILE" : "HOME");
  for (const dir of new Set([project, handed.get("PREFIX"), ...binOwners(get("PATH") ?? "")])) {
    if (!isAbsolute(dir)) continue;
    const file = path.join(dir, ".npmrc");
    const from = `npm ${dir === project ? "started" : "may have started"} this with the settings of ${file}`;
    let text;
    try {
      if (!statSync(file).isFile()) throw new Error("not a regular file");
      text = readFileSync(file, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") continue;
      return because(`${from}, which cannot be read`);
    }
    if (isAbsolute(home) && realpathOr(home) === realpathOr(dir)) continue; // the user's own ~/.npmrc
    for (const line of text.split(/[\r\n]+/)) {
      const key = /^[ \t]*([^=]*)/.exec(line)[1];
      if (/^[;#@/_]/.test(key) || /^[ \t]*$/.test(line)) continue;
      // Anything but a plain name (a quoted one, ${NAME}, a [section]) is npm's to read, not guessed at.
      const plain = /^([\w.-]+)(\[\])?[ \t]*$/.exec(key)?.[1];
      if (!plain) return because(`${from}, and not all of its lines are plain`);
      const name = plain.replace(/-/g, "_").toUpperCase();
      if (NPM_INERT.has(name)) drop.add(name);
      else if (handed.has(name) || ["PREFIX", "USERCONFIG", "GLOBALCONFIG"].includes(name)) return because(`${from}, which sets ${plain}`);
    }
  }
  return because(null);
}

/** The directories whose node_modules/.bin is in the PATH `value`. */
function binOwners(value) {
  return value
    .split(path.delimiter)
    .map((entry) => (process.platform === "win32" ? entry.replace(/"/g, "") : entry))
    .filter((dir) => isAbsolute(dir) && /[\\/]node_modules[\\/]+\.bin[\\/]*$/i.test(dir))
    .map((dir) => path.dirname(path.dirname(dir)));
}

/**
 * `{ env, blocked, leftOut }`: `env` with only the user's own values for what steers
 * an update (`steers`), for a <TOOL>_UPDATES=auto (`userLevel`), and for what
 * the user's npm configuration names.
 * `blocked` is null, or says why that cannot be told; then nothing may be
 * checked or installed. A variable that is only named to sign in with never
 * blocks: it is left out, and `leftOut` (else null) says which and why, for the
 * message of an install that fails. A value that differs from process.env's
 * was given by the caller and stays.
 */
export function updateEnv(env = process.env, options = {}) {
  const kept = { ...env };
  const origin = provenance(options);
  const { known, marks, files } = origin;
  let handed;
  /** Why the variable may be a file's, or null. */
  const doubt = (name) => (/[-?]/.test(marks.get(fold(name)) ?? "") ? `${name} may come from a file of the directory this was first started in` : besideReason(files, name));
  /** Puts the user's own value into `kept`, or none; returns why it cannot be told. */
  const settle = (name) => {
    if (!known.has(fold(name))) {
      delete kept[name];
      return null;
    }
    kept[name] = known.get(fold(name));
    const reason = doubt(name);
    if (reason || !setting(name)) return reason;
    handed ??= handedOn(known);
    if (handed.drop.has(setting(name))) delete kept[name];
    return handed.reason;
  };
  const inherited = Object.entries(env).filter(([name, value]) => value !== undefined && value === process.env[name]);
  for (const [name, value] of inherited) {
    if (isSwitch(name)) {
      kept[name] = userLevel(name, value, origin);
      if (kept[name] === undefined) delete kept[name];
    }
    const blocked = steers(name) ? settle(name) : null;
    if (blocked) return { env: kept, blocked, leftOut: null };
  }
  const left = [];
  // Only now: which files these are follows from the variables above.
  for (const [named, steering] of npmNames(Object.entries(kept))) {
    const name = inherited.find(([name]) => fold(name) === named)?.[0];
    if (steers(named) || (!name && valueOf(env, named) !== undefined)) continue; // settled, or the caller's
    const blocked = name ? settle(name) : null;
    if (blocked && steering) return { env: kept, blocked, leftOut: null };
    const reason = steering ? null : doubt(name ?? named);
    if (!reason) continue;
    if (name) delete kept[name];
    left.push(reason);
  }
  return { env: kept, blocked: null, leftOut: left.join("; ") || null };
}

/** Whether a request made by this very process could follow a setting that is not the user's (bun's fetch reads proxies and certificates from process.env). */
function fetchIsSteered() {
  const { known, marks, files } = provenance();
  return Object.entries(process.env).some(([name, value]) => {
    if (!steers(name) && name.toUpperCase() !== "NODE_TLS_REJECT_UNAUTHORIZED") return false;
    return known.get(fold(name)) !== value || marks.has(fold(name)) || !!besideReason(files, name);
  });
}

// ─── state ────────────────────────────────────────────────────────────────

/** The real path as the system gives it: on Windows with 8.3 short names expanded, as Rust's canonicalize has it. */
function realpathNativeOr(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathOr(p);
  }
}

/**
 * A short name for the copy at `root`, the same in update_check.rs: FNV-1a
 * (32 bits, hex) of its real path, with forward slashes, lower case on Windows.
 */
export function copyId(root, platform = process.platform) {
  let h = 0x811c9dc5;
  const real = platform === "win32" ? realpathNativeOr(root) : realpathOr(root);
  for (const byte of new TextEncoder().encode(normal(real, platform === "win32"))) {
    h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The user's home directory as the system has it, when no variable gives one. */
function systemHome() {
  try {
    const home = userInfo().homedir;
    if (isAbsolute(home)) return home;
  } catch {}
  throw new Error("no home directory: HOME is not an absolute path");
}

/**
 * <cache>/<tool>/update-check-<copyId>.txt (update-check.txt without `root`):
 * %LOCALAPPDATA% on Windows, else $XDG_CACHE_HOME or ~/.cache. A relative
 * path in one of them is passed over: it would name a place in whatever
 * directory the command runs in. Throws when there is no home directory.
 */
export function stateFile(tool, env = process.env, platform = process.platform, root = null) {
  const at = (name) => {
    const value = valueOf(env, name, platform);
    return isAbsolute(value, platform) ? value : null;
  };
  const base =
    platform === "win32"
      ? at("LOCALAPPDATA") ?? path.join(at("USERPROFILE") ?? systemHome(), "AppData", "Local")
      : at("XDG_CACHE_HOME") ?? path.join(at("HOME") ?? systemHome(), ".cache");
  return path.join(base, tool, root ? `update-check-${copyId(root, platform)}.txt` : "update-check.txt");
}

export function readState(file) {
  const state = {};
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return state;
  }
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) state[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return state;
}

/** Written to a temporary file and renamed over the old one, so a reader never sees half of it. Returns whether it was written. */
export function writeState(file, state) {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const text = Object.entries(state)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, " ")}`)
      .join("\n");
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${text}\n`);
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** Whether a check is due: none yet, the last one began `interval` ago or more, or the clock went back. */
export function due(state, now = Date.now(), interval = DAY) {
  const last = Number(state.attempted || state.checked || 0);
  return !(last > 0 && now >= last && now - last < interval);
}

// ─── versions (as agent-yes compares them) ────────────────────────────────

/** `1.2.3`, `v1.2.3`, `1.2.3-beta.4`, `1.2.3+build`; null for anything else. */
export function parseVersion(v) {
  const m = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v).trim());
  if (!m) return null;
  return { core: m[1].split("."), pre: m[2] ? m[2].split(".") : [] };
}

function compareDigits(a, b) {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return x.length > y.length ? 1 : -1;
  return x === y ? 0 : x > y ? 1 : -1;
}

/**
 * 1 when `a` is newer than `b`, -1 when older, and 0 when they are equal OR
 * either cannot be read: an unreadable version must never be the reason to
 * install another one.
 */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const c = compareDigits(x.core[i] ?? "0", y.core[i] ?? "0");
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
      const c = compareDigits(p, q);
      if (c) return c;
    } else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p > q ? 1 : -1;
  }
  return 0;
}

// ─── where this copy is installed (agent-yes ts/globalInstaller.ts) ───────
//
// Decided by WHERE the package is, never by what runs it: a launcher started
// by bun may belong to an npm install. Layouts, measured with bun 1.4, npm 9,
// pnpm 10.34 and 11.7:
//   bun   <BUN_INSTALL>/install/global/node_modules/<name> (or <BUN_INSTALL_GLOBAL_DIR>/node_modules/<name>)
//   npm   <prefix>/lib/node_modules/<name>, commands in <prefix>/bin;
//         on Windows <prefix>\node_modules\<name>, with <command>.cmd in <prefix>
//   pnpm  11: <PNPM_HOME>/store/v11/links/…/node_modules/<name>, a shim in <PNPM_HOME>/bin;
//         10: <PNPM_HOME>/global/5/.pnpm/<name>@<version>…/node_modules/<name>, a shim in <PNPM_HOME>
// Anything else (npx, bunx, pnpm dlx, a project's dependency, yarn, an
// unknown layout) is not a global install this file updates: installing
// globally would only add a second copy beside the one that runs.

function realpathOr(p, fallback = p) {
  try {
    return realpathSync(p);
  } catch {
    return fallback;
  }
}

/** Forward slashes; on Windows also lower case, as Windows compares paths. */
function normal(p, win) {
  const s = p.replace(/\\/g, "/");
  return win ? s.toLowerCase() : s;
}

function commandNames(root) {
  try {
    const bin = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))?.bin;
    if (typeof bin === "string") return [path.basename(root)];
    if (bin && typeof bin === "object") return Object.keys(bin);
  } catch {}
  return [];
}

/** The files a pnpm command shim starts: its `# cmd-shim-target=` line, and the paths of its sh or .cmd form. */
function shimTargets(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const dir = path.dirname(file);
  const targets = new Set();
  const declared = /^# cmd-shim-target=(.+)$/m.exec(text)?.[1]?.trim();
  if (declared) targets.add(declared);
  for (const m of text.matchAll(/"\$basedir\/([^"]+)"/g)) targets.add(path.resolve(dir, m[1]));
  for (const m of text.matchAll(/"%(?:~dp0|dp0%)\\([^"]+)"/g)) {
    targets.add(path.resolve(dir, m[1].replace(/\\/g, path.sep)));
  }
  return [...targets];
}

/** The node_modules directory a package directory sits in (above its @scope, for a scoped one). */
function modulesOf(real) {
  const up = path.dirname(real);
  return path.basename(up).startsWith("@") ? path.dirname(up) : up;
}

/** `{ manager, root }` when the package at `root` is a global install of bun, npm or pnpm; else null. */
export function findGlobalInstall(root, env = process.env, platform = process.platform) {
  if (!root) return null;
  const real = realpathOr(root);
  const modules = modulesOf(real);
  if (path.basename(modules) !== "node_modules") return null;
  const win = platform === "win32";
  const same = (a, b) => normal(a, win) === normal(b, win);
  const inside = (dir, parent) => normal(dir, win).startsWith(`${normal(parent, win).replace(/\/$/, "")}/`);

  if (normal(modules, win).split("/").slice(-3).join("/") === "install/global/node_modules") {
    return { manager: "bun", root: real };
  }
  const bunGlobal = valueOf(env, "BUN_INSTALL_GLOBAL_DIR", platform);
  if (set(bunGlobal) && same(modules, path.join(realpathOr(bunGlobal), "node_modules"))) {
    return { manager: "bun", root: real };
  }

  const commands = commandNames(real);
  const pnpmHome = valueOf(env, "PNPM_HOME", platform);
  if (set(pnpmHome)) {
    for (const dir of [path.join(pnpmHome, "bin"), pnpmHome]) {
      for (const name of commands) {
        if (shimTargets(path.join(dir, name)).some((t) => inside(realpathOr(t), real))) {
          return { manager: "pnpm", root: real };
        }
      }
    }
  }
  if (/\/global\/\d+\/(node_modules\/)?\.pnpm\//.test(normal(real, win))) return { manager: "pnpm", root: real };

  if (win) {
    const prefix = path.dirname(modules);
    const marker = normal(`node_modules/${path.relative(modules, real)}/`, true);
    for (const name of commands) {
      try {
        if (normal(readFileSync(path.join(prefix, `${name}.cmd`), "utf8"), true).includes(marker)) {
          return { manager: "npm", root: real };
        }
      } catch {}
    }
    return null;
  }
  if (path.basename(path.dirname(modules)) !== "lib") return null;
  const bin = path.join(path.dirname(path.dirname(modules)), "bin");
  for (const name of commands) {
    const target = realpathOr(path.join(bin, name), "");
    if (target && inside(target, real)) return { manager: "npm", root: real };
  }
  return null;
}

/** How the copy at `root` was installed, to explain why `upgrade` leaves it alone. */
export function installLabel(root, env = process.env, platform = process.platform) {
  if (!root) return "unknown";
  const global = findGlobalInstall(root, env, platform);
  if (global) return global.manager;
  const p = normal(realpathOr(root), true);
  if (!p.includes("/node_modules/")) return "a checkout";
  if (p.includes("/_npx/")) return "npx";
  if (/\/bunx-[^/]+\/node_modules\//.test(p)) return "bunx";
  if (p.includes("/pnpm/dlx/")) return "pnpm dlx";
  if (/\/store\/v\d+\/links\//.test(p)) return "pnpm";
  if (/\/yarn\/(data\/)?global\/node_modules\//.test(p)) return "yarn";
  return "a project's dependency";
}

/** The command that installs `spec` (name@version) globally with `manager`. */
export function installCommand(manager, spec) {
  return manager === "npm" ? `npm install -g ${spec}` : `${manager} add -g ${spec}`;
}

/** Whether this user can change the install: the directory holding the package, and npm's bin directory. */
export function canUpdate(install, platform = process.platform) {
  const modules = modulesOf(install.root);
  const dirs = [path.dirname(install.root)];
  if (install.manager === "npm" && platform !== "win32") dirs.push(path.join(path.dirname(path.dirname(modules)), "bin"));
  try {
    for (const dir of dirs) accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The directory of the package named `name` that `from` (a file, a file: URL or a directory) is in. */
export function packageRoot(from, name) {
  let dir;
  try {
    const file = String(from).startsWith("file:") ? fileURLToPath(from) : String(from);
    dir = statSync(file).isDirectory() ? file : path.dirname(file);
  } catch {
    return null;
  }
  for (let i = 0; i < 8; i++) {
    try {
      if (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))?.name === name) return dir;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** The version in the package.json at `root`, or null. */
export function versionAt(root) {
  try {
    const v = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))?.version;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/** Whether `root` is an installed copy (inside some node_modules) rather than a checkout. */
export function installedCopy(root) {
  return !!root && normal(realpathOr(root), true).includes("/node_modules/");
}

// ─── the check ────────────────────────────────────────────────────────────

const NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SPEC = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

function registryOf(env) {
  const r = valueOf(env, "npm_config_registry") || env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org/";
  return r.endsWith("/") ? r : `${r}/`;
}

async function getJson(url, timeout, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeout), headers: { accept: "application/json" } });
  if (!res.ok) return null;
  return res.json();
}

/**
 * Asks the registry for `latest` and for whether `current` is deprecated, and
 * records the answer. With `auto`, also installs a newer version into a
 * global install this user can write to. Never throws. Where `updateEnv` is
 * blocked it asks nobody and returns {}. `leftOut`: what the process that
 * started this one left out of its environment (`updateEnv`).
 */
export async function check({
  pkg,
  tool,
  current,
  root,
  auto = false,
  env = process.env,
  now = Date.now(),
  timeout = 5000,
  fetchImpl = globalThis.fetch,
  leftOut = null,
}) {
  const settled = updateEnv(env);
  if (settled.blocked) return {};
  env = settled.env;
  leftOut = settled.leftOut ?? leftOut;
  let file;
  try {
    file = stateFile(tool, env, process.platform, root);
  } catch {
    return {};
  }
  const state = readState(file);
  state.attempted = String(now);
  writeState(file, state);
  if (fetchImpl === globalThis.fetch && root && fetchIsSteered()) {
    await checkInChild({ pkg, tool, current, root, auto, env, timeout, leftOut });
    return readState(file);
  }
  if (!NAME.test(pkg) || typeof fetchImpl !== "function") return state;
  const base = `${registryOf(env)}${pkg.replace("/", "%2f")}/`;
  let latest;
  try {
    latest = (await getJson(`${base}latest`, timeout, fetchImpl))?.version;
  } catch {
    return state;
  }
  if (typeof latest !== "string" || !parseVersion(latest)) return state;
  let deprecated = "";
  try {
    const own = await getJson(`${base}${encodeURIComponent(current)}`, timeout, fetchImpl);
    if (typeof own?.deprecated === "string") deprecated = own.deprecated;
  } catch {}
  const install = findGlobalInstall(root, env);
  Object.assign(state, readState(file), {
    attempted: String(now),
    checked: String(now),
    latest,
    deprecated,
    deprecatedVersion: deprecated ? current : "",
    command: install ? installCommand(install.manager, `${pkg}@latest`) : "",
  });
  const onDisk = versionAt(root) ?? current;
  if (
    auto &&
    install &&
    compareVersions(latest, current) > 0 &&
    compareVersions(latest, onDisk) > 0 &&
    state.installed !== latest &&
    canUpdate(install)
  ) {
    const done = installInBackground(install, `${pkg}@${latest}`, file, env);
    if (done === true) {
      state.installed = latest;
      delete state.failed;
    } else if (done) state.failed = `${now} ${done}${leftOut ? `, ${without(leftOut)}` : ""}`;
  }
  writeState(file, state);
  return state;
}

/** For the message of an install that failed. */
const without = (leftOut) => `without a variable that your npm configuration names, because ${leftOut}`;

const LOCK_STALE = 10 * 60 * 1000;

/** Takes `<file>.install-lock`: its descriptor, or null while another install holds it (a lock older than ten minutes is stale). */
function takeLock(file) {
  const lock = `${file}.install-lock`;
  try {
    if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE) return null;
    unlinkSync(lock);
  } catch {}
  try {
    mkdirSync(path.dirname(lock), { recursive: true });
    return openSync(lock, "wx");
  } catch {
    return null;
  }
}

function dropLock(file, fd) {
  try {
    closeSync(fd);
  } catch {}
  try {
    unlinkSync(`${file}.install-lock`);
  } catch {}
}

/** Runs the package manager from the state directory, with only `childEnv`. */
function runInstall(install, spec, file, env, stdio) {
  const [cmd, ...args] = installCommand(install.manager, spec).split(" ");
  return spawnSync(cmd, args, {
    stdio,
    shell: process.platform === "win32",
    timeout: 5 * 60 * 1000,
    windowsHide: true,
    cwd: path.dirname(file),
    env: childEnv(env),
  });
}

/** true, an error message, or null when another install holds the lock. */
function installInBackground(install, spec, file, env) {
  const fd = takeLock(file);
  if (fd === null) return null;
  try {
    const r = runInstall(install, spec, file, env, "ignore");
    return r.status === 0 ? true : `${installCommand(install.manager, spec).split(" ")[0]} exited with ${r.status ?? r.signal ?? r.error?.message}`;
  } finally {
    dropLock(file, fd);
  }
}

/** The notice for this run, or null. Only for a global install (a `command` to give). */
export function noticeFor({ tool, current, state }) {
  if (!set(state.command)) return null;
  const lines = [];
  if (set(state.deprecated) && state.deprecatedVersion === current) {
    lines.push(`${tool} ${current} is deprecated: ${state.deprecated}`);
  }
  if (set(state.installed) && compareVersions(state.installed, current) > 0) {
    lines.push(`${tool} ${state.installed} is installed; it runs from the next start (this is ${current}).`);
  } else if (set(state.latest) && compareVersions(state.latest, current) > 0) {
    lines.push(`${tool} ${state.latest} is available (this is ${current}). Update: ${state.command}`);
  } else if (lines.length) {
    lines.push(`Update: ${state.command}`);
  }
  if (!lines.length) return null;
  lines.push(`(${envName(tool)}_UPDATES=off turns these notices off.)`);
  return lines.join("\n");
}

/** Starts `updates.mjs check …` in the state directory, with only `childEnv`; for a check that installs nothing, less. `env` is settled already. */
function startCheck({ runtime, script, pkg, tool, current, root, auto, timeout, env, leftOut, detached }) {
  const dir = path.dirname(stateFile(tool, env, process.platform, root));
  mkdirSync(dir, { recursive: true });
  const args = [script, "check", "--package", pkg, "--tool", tool, "--current", current, "--root", root];
  if (auto) args.push("--auto");
  if (auto && leftOut) args.push("--left-out", leftOut);
  if (timeout) args.push("--timeout", String(timeout));
  return spawn(runtime, args, { detached, stdio: "ignore", windowsHide: true, cwd: dir, env: childEnv(env, { install: !!auto }) });
}

/**
 * Starts `updates.mjs check …` with `runtime`, detached: the command does not
 * wait for it. It starts in the state directory, with only `childEnv`; not at
 * all where `updateEnv` is blocked.
 */
export function spawnCheck({ runtime, script, pkg, tool, current, root, auto, env = process.env }) {
  try {
    const settled = updateEnv(env);
    if (settled.blocked) return;
    const child = startCheck({ runtime, script, pkg, tool, current, root, auto, env: settled.env, leftOut: settled.leftOut, detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/** The same, waited for: a check whose request must not be this process's own (`fetchIsSteered`). */
function checkInChild(options) {
  return new Promise((resolve) => {
    try {
      const child = startCheck({ ...options, runtime: process.execPath, script: ownScript(options.root), detached: false });
      child.on("error", resolve);
      child.on("exit", resolve);
    } catch {
      resolve();
    }
  });
}

/** This file, as the package at `root` ships it; itself when it is not there (never the bundle it may be part of). */
function ownScript(root) {
  const shipped = path.join(root, "updates.mjs");
  try {
    if (statSync(shipped).isFile()) return shipped;
  } catch {}
  const self = fileURLToPath(import.meta.url);
  if (path.basename(self) !== "updates.mjs") throw new Error("updates.mjs is not in the package");
  return self;
}

/**
 * For the package's JavaScript: call once at start.
 *   const updates = onStart({ pkg: "slack-hub", tool: "slack-hub", from: import.meta.url, level: "notify" })
 * Starts a background check when one is due, and prints the notice (if any)
 * when the process exits. Does nothing for a checkout or a project's copy,
 * nor where `updateEnv` is blocked.
 *
 * Returns `{ finish }`. A process that may never exit normally (a server that
 * ends by a signal, which skips exit hooks) calls `updates.finish()` right
 * after its startup output: the notice is shown then, once, and not again at
 * exit, as the Rust half's `Updates::finish()` does. Calling it is optional,
 * and a second call does nothing.
 */
export function onStart({ pkg, tool, from, level: fallback = "notify", interval = DAY, env = process.env }) {
  const none = { finish() {} };
  try {
    const lvl = level(tool, fallback, env);
    const aside = setAside(tool, env);
    if (lvl === "off" && !aside) return none;
    const root = packageRoot(from, pkg);
    if (!installedCopy(root)) return none;
    const current = versionAt(root);
    if (!current) return none;
    const settled = updateEnv(env);
    if (settled.blocked) return none;
    env = settled.env;
    const file = stateFile(tool, env, process.platform, root);
    const state = readState(file);
    if (lvl !== "off" && due(state, Date.now(), interval)) {
      writeState(file, { ...state, attempted: String(Date.now()) });
      spawnCheck({ runtime: process.execPath, script: path.join(root, "updates.mjs"), pkg, tool, current, root, auto: lvl === "auto", env });
    }
    if (!process.stderr.isTTY) return none;
    // Worked out when printed, from the state as it is then: the run may have
    // upgraded, or a background install may have finished meanwhile.
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.removeListener("exit", finish);
      try {
        tellOnce(file, aside, (text) => process.stderr.write(`${text}\n`));
        if (lvl === "off") return;
        const now = readState(file);
        if (now.notified === now.checked) return;
        const text = noticeFor({ tool, current, state: now });
        if (!text) return;
        process.stderr.write(`${text}\n`);
        writeState(file, { ...now, notified: now.checked });
      } catch {}
    };
    process.once("exit", finish);
    return { finish };
  } catch {
    return none;
  }
}

/**
 * For long-running processes (level U2). Every `every` (an hour by default)
 * it looks at the shared state: when a check is due by `interval` (the same
 * schedule as every other run of the tool), it starts `updates.mjs check`
 * detached, so the process never waits on the network or on an install, even
 * at level auto. Each new notice goes to `onNotice` (a log line, a status
 * badge), worked out for the version THIS process runs: once the package on
 * disk is newer, it says the new version runs from the next start. Returns a
 * function that stops it.
 *
 * A process the program starts for itself must be started with `markEnv()`.
 */
export function watch({ pkg, tool, from, level: fallback = "notify", interval = DAY, every = 60 * 60 * 1000, onNotice, env = process.env }) {
  const root = packageRoot(from, pkg);
  const running = root && versionAt(root);
  const levelNow = () => level(tool, fallback, env);
  const aside = setAside(tool, env);
  if ((levelNow() === "off" && !aside) || !installedCopy(root) || !running) return () => {};
  const settled = updateEnv(env);
  if (settled.blocked) return () => {};
  let file;
  try {
    file = stateFile(tool, settled.env, process.platform, root);
  } catch {
    return () => {};
  }
  try {
    tellOnce(file, aside, onNotice);
  } catch {}
  let last = "";
  const tick = () => {
    try {
      const lvl = levelNow();
      if (lvl === "off") return;
      const state = readState(file);
      if (due(state, Date.now(), interval)) {
        writeState(file, { ...state, attempted: String(Date.now()) });
        spawnCheck({ runtime: process.execPath, script: path.join(root, "updates.mjs"), pkg, tool, current: running, root, auto: lvl === "auto", env: settled.env });
      }
      const view = { ...state };
      const onDisk = versionAt(root);
      if (onDisk && compareVersions(onDisk, running) > 0 && compareVersions(onDisk, view.installed || "0") > 0) view.installed = onDisk;
      const text = noticeFor({ tool, current: running, state: view });
      if (text && text !== last) {
        last = text;
        onNotice(text);
      }
    } catch {}
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  tick();
  return () => clearInterval(timer);
}

// ─── `<tool> upgrade` ─────────────────────────────────────────────────────

/**
 * `<tool> upgrade [--check] [--to <version>]`. Returns the exit code.
 * The package's JavaScript calls it for its `upgrade` command; the native
 * binary starts `updates.mjs upgrade …`, which calls it.
 */
export async function upgrade({
  pkg,
  tool,
  current,
  root,
  args = [],
  env = process.env,
  out = process.stdout,
  err = process.stderr,
  fetchImpl = globalThis.fetch,
  lockWait = 5 * 60 * 1000,
  leftOut = null,
}) {
  const say = (s) => out.write(`${s}\n`);
  const warn = (s) => err.write(`${s}\n`);
  const usage = `usage: ${tool} upgrade [--check] [--to <version or dist-tag>]\n  Installs the latest ${tool} (or --to that one) with the package manager that installed this copy.\n  --check only says whether there is a newer version.`;
  let to = "latest";
  let checkOnly = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      say(usage);
      return 0;
    } else if (a === "--check") checkOnly = true;
    else if (a === "--to") to = args[++i] ?? "";
    else if (a.startsWith("--to=")) to = a.slice(5);
    else {
      warn(`${tool} upgrade: unknown option ${a}\n${usage}`);
      return 2;
    }
  }
  if (!to || !SPEC.test(to) || !NAME.test(pkg)) {
    warn(`${tool} upgrade: --to takes a version or a dist-tag, e.g. --to 1.2.3`);
    return 2;
  }
  const settled = updateEnv(env);
  if (settled.blocked) {
    warn(`${tool} upgrade: ${settled.blocked}, so a project's file could choose where ${tool} is installed from. Nothing was done. Run it by itself (not through npx, bunx or a package script) from another directory, such as your home directory.`);
    return 1;
  }
  env = settled.env;
  leftOut = settled.leftOut ?? leftOut;
  try {
    stateFile(tool, env, process.platform, root);
  } catch (e) {
    warn(`${tool} upgrade: ${e.message}. Nothing was done.`);
    return 1;
  }
  const state = await check({ pkg, tool, current, root, env, timeout: 15000, fetchImpl });
  const reached = set(state.checked) && state.checked === state.attempted;
  const install = findGlobalInstall(root, env);
  const command = installCommand(install?.manager ?? "npm", `${pkg}@${to}`);
  if (checkOnly) {
    if (!reached) {
      warn(`${tool} upgrade: could not reach the registry; this is ${current}.`);
      return 1;
    }
    const newer = compareVersions(state.latest, current) > 0;
    say(newer ? `${tool} ${state.latest} is available (this is ${current}).` : `${tool} ${current} is the latest version.`);
    if (set(state.deprecated)) say(`${current} is deprecated: ${state.deprecated}`);
    if (newer) say(install ? `Update: ${command}` : `Update it where it was installed (${installLabel(root, env)}).`);
    return 0;
  }
  if (!install) {
    warn(`${tool} upgrade: this copy is ${installLabel(root, env)}, not a global install, so I leave it alone.`);
    warn(`Update it where it was installed; a global install is updated with one of:`);
    for (const m of ["bun", "npm", "pnpm"]) warn(`  ${installCommand(m, `${pkg}@${to}`)}`);
    return 1;
  }
  if (to === "latest" && reached && compareVersions(state.latest, current) <= 0) {
    say(`${tool} ${current} is the latest version.`);
    return 0;
  }
  if (!canUpdate(install)) {
    warn(`${tool} upgrade: ${path.dirname(install.root)} is not writable by you. Run: ${command}`);
    return 1;
  }
  // A background install of this copy holds the lock: wait for it, then see
  // whether it already did the work.
  const file = stateFile(tool, env, process.platform, root);
  let fd = takeLock(file);
  if (fd === null) {
    warn(`${tool} upgrade: an update is being installed in the background; waiting for it…`);
    const until = Date.now() + lockWait;
    while (fd === null && Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(10, lockWait / 50))));
      fd = takeLock(file);
    }
    if (fd === null) {
      warn(`${tool} upgrade: the background install is still running; try again in a few minutes, or run: ${command}`);
      return 1;
    }
  }
  try {
    // A background install can also finish during our registry check, before
    // our first lock attempt. Always recheck the installed version under lock.
    const onDisk = versionAt(root);
    if (to === "latest" && reached && onDisk && compareVersions(onDisk, state.latest) >= 0) {
      say(`${tool} ${onDisk} is installed; it runs from the next start.`);
      return 0;
    }
    warn(`Running: ${command}`);
    const r = runInstall(install, `${pkg}@${to}`, file, env, "inherit");
    if (r.status === 0) {
      // Installed: the notice of this run would only repeat it.
      const now = readState(file);
      writeState(file, { ...now, installed: to === "latest" ? state.latest ?? "" : to, notified: now.checked ?? "" });
    } else if (leftOut) {
      warn(`${tool} upgrade: the install ran ${without(leftOut)}. If it needs that one, set it in your shell and run this from a directory without such a file.`);
    }
    return r.status ?? 1;
  } finally {
    dropLock(file, fd);
  }
}

// ─── `node updates.mjs <check|upgrade> …` ─────────────────────────────────

function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(argv) {
  const [action, ...args] = argv;
  const pkg = option(args, "--package");
  const tool = option(args, "--tool") ?? pkg;
  const current = option(args, "--current");
  const leftOut = option(args, "--left-out");
  const root = option(args, "--root") ?? path.dirname(fileURLToPath(import.meta.url));
  if (!pkg || !tool || !current) {
    process.stderr.write("usage: updates.mjs <check|upgrade> --package <name> --current <version> [--tool <name>] [--root <dir>] …\n");
    return 2;
  }
  if (action === "check") {
    // Started clean, in the state directory: it asks for itself, never through another child.
    const fetchImpl = (...request) => fetch(...request);
    await check({ pkg, tool, current, root, auto: args.includes("--auto"), timeout: Number(option(args, "--timeout")) || undefined, fetchImpl, leftOut });
    return 0;
  }
  if (action === "upgrade") {
    const known = new Set(["--package", "--tool", "--current", "--root", "--left-out"]);
    const rest = args.filter((a, i) => !known.has(a) && !known.has(args[i - 1]));
    return upgrade({ pkg, tool, current, root, args: rest, leftOut });
  }
  process.stderr.write(`updates.mjs: unknown action ${action}\n`);
  return 2;
}

// Run only as `node updates.mjs …`, never when bundled into another file.
const self = fileURLToPath(import.meta.url);
if (path.basename(self) === "updates.mjs" && process.argv[1] && realpathOr(process.argv[1]) === realpathOr(self)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
