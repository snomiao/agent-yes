// How the repository of an agent's directory is doing, for `ay ls`, `ay notifyd`
// and the console. They ask git by themselves, in whatever directory an agent
// has, and a repository's settings name programs that git then runs
// (core.fsmonitor, filters, hooks). So it matters who can have written them:
//
// - git is not run in a clone of `ay box`, whose agent can write all of it. The
//   branch is known from the box's own records, which are not in the clone. The
//   same goes for a work tree that uses the repository of a clone.
// - A repository that a project carries as plain files (a bare one) is none.
//
// rs/src/git_look.rs is the same in Rust.

import { execFile } from "node:child_process";
import { constants, readdirSync, readFileSync, statSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { agentYesHome } from "./agentYesHome.ts";
import { ownEnv } from "./ownEnv.ts";

/** In the shape of /api/ls. null: not looked at. */
export interface GitInfo {
  branch: string | null;
  dirty: boolean | null;
  changed: number | null; // real file changes (excludes submodule pin-bumps & internal dirt)
  pins: number | null; // submodule gitlinks pointing at new commit(s): pin-bump/drift
  subDirty: number | null; // submodule has internal changes but its recorded pin is unchanged
  ahead: number | null;
  behind: number | null;
}

/** Why it is not run in a clone, for who asks about one. */
export const NOT_IN_A_CLONE = "a clone of `ay box`: git is not run in it on the host";

/** What `git <args>` prints in `cwd`; null when it fails, takes too long, or is not run there. */
export async function gitLook(args: string[], cwd: string, timeout = 2000): Promise<string | null> {
  const clones = await boxClones();
  if (clones.length) {
    // Asked about and run in by its real name: a link in `cwd` could lead elsewhere by then.
    const dir = await realpath(cwd).catch(() => null);
    if (dir === null || (await cloneOf(dir, clones))) return null;
    cwd = dir;
  }
  return await new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "safe.bareRepository=explicit", ...args],
      {
        cwd,
        // Without a lock on the index: a git that is killed would leave it behind.
        env: { ...ownEnv(), GIT_OPTIONAL_LOCKS: "0" },
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 64 << 20,
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/** What is known of `dir` if it is in a clone of `ay box`; null if it is not. */
export async function inBoxClone(dir: string): Promise<GitInfo | null> {
  const clones = await boxClones();
  // Under the name it has, too: its agent can have put a link to elsewhere in its place.
  const clone =
    around(path.resolve(dir), clones) ??
    (clones.length ? await cloneOf(await real(dir), clones) : undefined);
  if (!clone) return null;
  const unread = { dirty: null, changed: null, pins: null, subDirty: null };
  return { branch: clone.branch, ...unread, ahead: null, behind: null };
}

const real = (dir: string) => realpath(dir).catch(() => path.resolve(dir));

type Clone = { dir: string; branch: string | null };

const around = (dir: string, clones: Clone[]) =>
  clones.find((clone) => (dir + path.sep).startsWith(clone.dir + path.sep));

/** The clone that `dir`, a real path, is in, or whose repository it is a work tree of. */
async function cloneOf(dir: string, clones: Clone[]): Promise<Clone | undefined> {
  const clone = around(dir, clones);
  if (clone) return clone;
  const repository = await repositoryOf(dir);
  return repository && around(repository, clones) ? { dir, branch: null } : undefined;
}

/** Where the repository is that git finds from `dir` up. */
async function repositoryOf(dir: string): Promise<string | null> {
  for (let at = dir; ; at = path.dirname(at)) {
    const place = path.join(at, ".git");
    const kind = await stat(place).catch(() => null);
    if (kind?.isDirectory()) return await real(place);
    const named = kind?.isFile() ? /^gitdir: (.+)/.exec(await startOf(place)) : null;
    if (named) return await real(path.resolve(at, named[1]!));
    if (at === path.dirname(at)) return null;
  }
}

/** The start of a file. Should it be a pipe by now, or without an end, that takes no longer. */
async function startOf(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => {});
  try {
    const read = await handle?.read(Buffer.alloc(8192), 0, 8192, 0);
    return read ? read.buffer.toString("utf8", 0, read.bytesRead) : "";
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}

let known: { records: string; mtime: number; read: number; clones: Promise<Clone[]> } | null = null;

/** The clones that are still there. The console asks at every poll, for every agent. */
function boxClones(): Promise<Clone[]> {
  const records = path.join(agentYesHome(), "box", "records");
  const mtime = statSync(records, { throwIfNoEntry: false })?.mtimeMs;
  if (mtime === undefined) return Promise.resolve([]);
  const now = Date.now();
  // Every change of a record renames a file in there, but two can come at the
  // same time by its clock. So a new one is not trusted yet, but shared by all
  // who ask in a moment. (An agent cannot have started in its clone so soon.)
  const trusted = known?.mtime === mtime && known.read - mtime > 1000;
  if (known?.records !== records || (!trusted && Math.abs(now - known.read) > 250))
    known = { records, mtime, read: now, clones: readClones(records) };
  return known.clones;
}

async function readClones(records: string): Promise<Clone[]> {
  let names: string[] = [];
  try {
    names = readdirSync(records).filter((name) => name.endsWith(".json"));
  } catch {}
  const runs = names.flatMap((name) => {
    try {
      const run = JSON.parse(readFileSync(path.join(records, name), "utf8"));
      return typeof run.clone === "string" && run.pruned !== true ? [run] : [];
    } catch {
      return [];
    }
  });
  return await Promise.all(
    runs.map(async ({ clone, branch }) => ({
      dir: await real(clone),
      branch: typeof branch === "string" ? branch : null,
    })),
  );
}
