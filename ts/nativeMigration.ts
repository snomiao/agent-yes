/**
 * What the JavaScript does, in the packed native package, for a command `ay`
 * that is the Rust binary and no longer a script (ts/ayScript.ts).
 *
 * Two steps. ts/cli.ts runs both between the update check and the banner, and
 * only where `nativeRoot()` finds the package: a package without a
 * `rustify/package.json`, which is every release so far, never gets here.
 *
 * - `relinkAfterUpdate`: every install and every update puts rustify's
 *   launcher back at the command's place, and the launcher is a
 *   `#!/usr/bin/env bun` script. The restart after a self-update is a process
 *   that has bun, so it runs the launcher once, and the command is the binary
 *   again before the user's next `ay`.
 * - `migrateOnce`: once per home directory, say what was set up while `ay`
 *   was a script and stopped working when it became a native file. bun reads
 *   a native file it is given as JavaScript and ends with an error, so
 *   whatever stored `bun <path of ay>` no longer runs.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isCommandPlace } from "./ayScript.ts";
import { ownEnv } from "./ownEnv.ts";
import { compareVersions, getInstalledPackage, getInstalledPackageRoot } from "./versionChecker.ts";

/** The file in `~/.agent-yes` that says `migrateOnce` has run for this home directory. */
export const MIGRATION_MARKER = "native-migration-1";

/** How `ay schedule` names what it registers (SCHED_PREFIX in ts/schedule.ts). */
const SCHEDULE_PREFIX = "agent-yes-cron-";

/** As long as the warning about an occupied directory stays up (ts/cwdConflictWarn.ts). */
const NOTICE_HOLD_MS = 2500;

/** The installed package's directory when it is the packed native package, else null. */
export function nativeRoot(): string | null {
  const root = getInstalledPackageRoot();
  return root !== null && existsSync(path.join(root, "rustify", "package.json")) ? root : null;
}

/** Whether `file` begins with `#!`: a script, not the binary. A file that cannot be read does not. */
function isScript(file: string): boolean {
  try {
    const fd = openSync(file, "r");
    try {
      const head = Buffer.alloc(2);
      return readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** What `relinkAfterUpdate` asks of the process it runs in. */
export interface RelinkHost {
  platform: NodeJS.Platform;
  /** `process.versions.bun`: set when bun runs this. */
  bun: string | undefined;
  execPath: string;
}

/**
 * Linux and macOS: run the launcher once, so that the commands are the binary
 * again. The launcher links every command it can and then starts
 * `ay --version`, which the binary answers into the ignored stdout. Where it
 * cannot link, nothing changes. `cwd: root` keeps bun from reading a
 * bunfig.toml or .env of the user's working directory a second time, and
 * `ownEnv` what it read from there the first time: the user's own variables
 * say where the launcher keeps the commands it links.
 *
 * Nothing is run when the file is the binary already, or is not there. Not on
 * Windows: there the package manager's shim starts the launcher at the next
 * `ay`. Whatever the run does, the start goes on. (`run` and `host` are
 * replaceable in tests.)
 */
export function relinkAfterUpdate(
  root: string,
  run: typeof spawnSync = spawnSync,
  host: RelinkHost = {
    platform: process.platform,
    bun: process.versions.bun,
    execPath: process.execPath,
  },
): void {
  if ((host.platform !== "linux" && host.platform !== "darwin") || !host.bun) return;
  const launcher = path.join(root, "rustify", "ay");
  if (!isScript(launcher)) return;
  try {
    run(host.execPath, [launcher, "--version"], {
      cwd: root,
      env: ownEnv(),
      stdio: "ignore",
      timeout: 15_000,
    });
  } catch {
    // The result does not matter, and neither does a run that could not start.
  }
}

/** A schedule as its process manager keeps it. */
export interface StoredSchedule {
  /** The name it is registered under: `agent-yes-cron-…`. */
  name: string;
  /** Its command, word by word: the program, then its arguments. */
  words: string[];
}

/**
 * The lines of the notice for the schedules that still start `ay` through
 * bun. `ay schedule` used to store `<bun> <path of ay on PATH> <cli> …`, and
 * that path leads to a native file now. A schedule made since stores the
 * JavaScript entry and is not named.
 *
 * Such a schedule can only be named, not repaired: oxmgr has no way to
 * replace the command of an entry. Removing it and registering it again is
 * the only way, and registering starts the job at once.
 */
export function staleScheduleLines(
  schedules: StoredSchedule[],
  atCommandPlace: (file: string) => boolean = isCommandPlace,
): string[] {
  return schedules.flatMap(({ name, words }) => {
    const script = words[1];
    // Only a path counts: after a bare `ay`, the second word is the CLI's name.
    if (!name.startsWith(SCHEDULE_PREFIX) || script === undefined || !path.isAbsolute(script))
      return [];
    if (!atCommandPlace(script)) return [];
    const short = name.slice(SCHEDULE_PREFIX.length);
    return [
      `[agent-yes]   schedule ${name} still starts ay through bun and no longer runs: remove it with "ay schedule remove ${short}" and make it again with "ay schedule" (that runs it once at once)`,
    ];
  });
}

/** What `migrateOnce` reads and writes. Every part is replaceable in a test. */
export interface MigrationDeps {
  /** The home directory: the marker lies in its `.agent-yes`. */
  homedir: () => string;
  /** Whether anything is at this path, a link that leads nowhere included. */
  exists: (file: string) => boolean;
  writeFile: (file: string, text: string) => void;
  /** The schedules `ay schedule` registered, as their process manager keeps them. */
  listSchedules: () => Promise<StoredSchedule[]>;
  atCommandPlace: (file: string) => boolean;
  /** The version the serve daemon of this machine answers with, or null when none answers. */
  daemonVersion: () => Promise<string | null>;
  installedVersion: () => string;
  /** Where the notice goes: stderr. */
  say: (text: string) => void;
  isTTY: () => boolean;
  sleep: (ms: number) => Promise<void>;
}

const realDeps: MigrationDeps = {
  homedir: os.homedir,
  exists: (file) => {
    try {
      lstatSync(file);
      return true;
    } catch {
      return false;
    }
  },
  writeFile: (file, text) => writeFileSync(file, text),
  // Both read files and ask the daemon's own port, nothing else. No process
  // manager is run: an oxmgr command starts the oxmgr daemon when that is not
  // running, and a daemon that did not stop cleanly then starts every entry it
  // holds, the scheduled agents among them.
  listSchedules: async () => (await import("./schedule.ts")).storedSchedules(),
  atCommandPlace: isCommandPlace,
  daemonVersion: async () => (await import("./serve.ts")).runningDaemonVersion(2000),
  installedVersion: () => getInstalledPackage().version,
  say: (text) => {
    process.stderr.write(text);
  },
  isTTY: () => Boolean(process.stdout.isTTY),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** What `read` gives, or `fallback` when it fails: nothing here may stop a start. */
async function attempt<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/**
 * Once per home directory, at the first agent start that the JavaScript of a
 * packed native package handles: say what was set up before `ay` was native
 * and no longer works. `root` is that package's directory, from `nativeRoot`:
 * the caller has made sure that this is such a package.
 *
 * - A schedule that stores `<bun> <path of ay>` (see `staleScheduleLines`).
 * - A serve daemon that still runs an older version: it builds
 *   `bun <path of ay>` for the agents it starts until it is restarted, and
 *   nothing restarts it after an update.
 *
 * The notice goes to stderr, and only when there is a line to say. On a
 * terminal it stays up for a moment: the agent's screen replaces the
 * terminal's next. Then the marker is written, and no later start comes here
 * again. Every failure is swallowed; when the marker cannot be written, the
 * next start tries again.
 */
export async function migrateOnce(root: string, deps: Partial<MigrationDeps> = {}): Promise<void> {
  const d: MigrationDeps = { ...realDeps, ...deps };
  await attempt(async () => {
    const marker = path.join(d.homedir(), ".agent-yes", MIGRATION_MARKER);
    if (d.exists(marker)) return;

    const installed = d.installedVersion();
    const [schedules, running] = await Promise.all([
      attempt(async () => staleScheduleLines(await d.listSchedules(), d.atCommandPlace), []),
      attempt(d.daemonVersion, null),
    ]);
    const lines = [...schedules];
    if (running !== null && compareVersions(running, installed) < 0) {
      lines.push(
        `[agent-yes]   serve daemon v${running} is older than this install (v${installed}): restart it with "ay serve restart"`,
      );
    }

    await attempt(async () => {
      if (lines.length === 0) return;
      d.say(
        `[agent-yes] ay is a native program now. Check what was set up before that:\n${lines.join("\n")}\n`,
      );
      if (d.isTTY()) await d.sleep(NOTICE_HOLD_MS);
    }, undefined);

    d.writeFile(marker, `${installed}\n`);
  }, undefined);
}
