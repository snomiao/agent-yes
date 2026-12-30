/**
 * `ay box` fork mode, host side: private clones, run records, hand-back.
 *
 * Trust boundary. The clone is written by the box, so after a run its .git is
 * untrusted: its config can name commands (core.fsmonitor, filters, hooks…)
 * that the host's git would run. So once a run has started, the host never
 * runs git INSIDE the clone. Everything that needs git in the clone (the "wip"
 * commit of leftovers, status checks) runs in a short helper container with no
 * network and no capabilities. The host only *fetches* from the clone into the
 * real repo — `git fetch` runs upload-pack on the clone, which git documents
 * as safe for untrusted repositories (no hooks, no config-defined commands).
 * Before a run starts, the host does set up the clone it just made itself.
 */
import { execFile } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { constants as fsConstants } from "node:fs";
import type { ContainerBackend, MountSpec, RunSpec } from "./backend.ts";
import { helperEntrypointScript } from "./entrypoint.ts";
import {
  boxBranch,
  type BoxRunFlags,
  boxRunId,
  branchDirName,
  cloneLocation,
  type DirtySummary,
  dirtyWarning,
  folderCopyLocation,
  isDirty,
  parsePorcelainZ,
  refuseCopyReason,
} from "./forkPlan.ts";
import { pidAlive, runLabels, shq, stateVolumeName } from "./plan.ts";
import { STATE_ROOT } from "./clis.ts";
import { type BoxMode, boxStateDir } from "./prefs.ts";
import { inBoxClone, NOT_IN_A_CLONE } from "../gitLook.ts";
import { ownEnv } from "../ownEnv.ts";

/** One `ay box` launch. Stored at `$AGENT_YES_HOME/box/records/<id>.json`. */
export interface BoxRecord {
  id: string;
  cli: string;
  mode: BoxMode;
  /** repo: private clone of a git repo; folder: copy of a non-repo folder; direct: --rw/--ro. */
  kind: "repo" | "folder" | "direct";
  createdAt: string;
  /** The launching ay process (it becomes the runner, so it lives as long as the run). */
  ownerPid: number;
  /** Every runner it had: `ay restart` gives it another one. */
  runners?: number[];
  /** The `ay restart` that ends its runner and starts the next one, and when that is over at the latest. */
  restarter?: { pid: number; until: number };
  /** Where the user launched (`--rw`/`--ro`: the folder mounted at /work). */
  launchCwd: string;
  /** Launch cwd relative to the repo root; the agent starts at /work/<rel>. */
  rel: string;
  /** Key for the per-repo state volume and package cache (git common dir, or the folder). */
  stateKey: string;
  /** repo: the checkout launched from, and its git common dir (where the branch lands). */
  repoRoot?: string;
  commonDir?: string;
  /** Host object stores the clone borrows (mounted read-only at the same path). */
  objectDirs?: string[];
  /** The private clone / copy mounted at /work. */
  clone?: string;
  /** When that directory was made, by which `isClone` knows it again. */
  made?: string;
  branch?: string;
  /** `--branch`: a user-named branch (never force-moved, never deleted by drop). */
  userBranch?: boolean;
  /** Where the work actually landed at the last hand-back (the branch, or `ay/box/<id>` when it moved). */
  landed?: string;
  /** Host HEAD at start, and the commit the box started from (HEAD or the carried-changes commit). */
  head?: string;
  base?: string;
  /** What was left out because the working copy was dirty (counts). */
  leftOut?: { staged: number; unstaged: number; untracked: number };
  /** Remove the clone once its work is handed back. */
  pruneOnExit?: boolean;
  /** It is, and no CLI has started in the clone since. */
  prunable?: boolean;
  /** CLI session ids seen in this run's resume hints. */
  sessions: string[];
  fetched?: { at: string; tip: string };
  /** folder kind: the hand-back patch. */
  patch?: string;
  pruned?: boolean;
}

export { RUN_ENV } from "./outside.ts";

export function recordsDir(): string {
  return path.join(boxStateDir(), "records");
}

export function recordPath(id: string): string {
  if (!/^[\w.-]+$/.test(id)) throw new Error(`bad box run id ${JSON.stringify(id)}`);
  return path.join(recordsDir(), `${id}.json`);
}

/** Whether it has what the run of an agent is found by. */
const isRecord = (r: any): r is BoxRecord =>
  [r?.clone ?? r?.launchCwd, r?.createdAt].every((v) => typeof v === "string") &&
  Array.isArray(r.sessions);

export function readRecord(id: string): BoxRecord | null {
  try {
    const r = JSON.parse(readFileSync(recordPath(id), "utf8"));
    return isRecord(r) ? r : null;
  } catch {
    return null;
  }
}

export function writeRecord(r: BoxRecord): void {
  mkdirSync(recordsDir(), { recursive: true, mode: 0o700 });
  const file = recordPath(r.id);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function updateRecord(id: string, patch: (r: BoxRecord) => void): BoxRecord | null {
  const r = readRecord(id);
  if (!r) return null;
  patch(r);
  writeRecord(r);
  return r;
}

/** The process that a run goes on with: its runner, or the `ay restart` between two of them. */
export function holderOf(r: BoxRecord): number | undefined {
  const { pid, until } = r.restarter ?? { pid: 0, until: 0 };
  return [r.ownerPid, until > Date.now() ? pid : 0].find(pidAlive);
}

export function listRecords(): BoxRecord[] {
  let names: string[] = [];
  try {
    names = readdirSync(recordsDir()).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readRecord(n.slice(0, -5)))
    .filter((r): r is BoxRecord => !!r)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Whether something else is where its clone was: that was removed, and left the place free. */
const isReplaced = (r: BoxRecord) => !!r.pruned && !!r.clone && existsSync(r.clone);

/**
 * The run whose clone is `dir` (how `--branch` finds its clone again). Several of one
 * branch can have had theirs there: it is the one that made what is there now.
 */
export function findRecordByClone(dir: string): BoxRecord | null {
  const d = path.resolve(dir);
  const hits = listRecords().filter(
    (r) => r.clone && path.resolve(r.clone) === d && !isReplaced(r),
  );
  const latest = (answer?: boolean) => hits.findLast((r) => isClone(r) === answer);
  return latest(true) ?? latest(undefined) ?? latest(false) ?? null;
}

/** The latest run whose resume hint named this session id. */
export function findRecordBySession(sessionId: string): BoxRecord | null {
  const hits = listRecords().filter((r) => r.sessions.includes(sessionId));
  return hits[hits.length - 1] ?? null;
}

/** `dir` as it is called, and where that leads. */
function names(dir: string): string[] {
  const name = path.resolve(dir);
  try {
    return [name, realpathSync(name)];
  } catch {
    return [name];
  }
}

/** Whether `dir` is `place` or in it, as they are called. */
const isAt = (dir: string, place: string) => (dir + path.sep).startsWith(place + path.sep);

/**
 * The run that a registered agent is, or was: in its clone, or in the folder
 * itself (--rw, --ro) under a runner that started the shim. By such a runner also
 * if something else is where its clone was. The directory counts as it was called when
 * the agent started, too: from in there it can have put a link to elsewhere in its place.
 */
export function findRecordByAgent(agent: {
  pid: number;
  wrapper_pid?: number | null;
  cwd: string;
}): BoxRecord | null {
  const own = names(agent.cwd);
  const isIn = (place: string) => names(place).some((at) => own.some((dir) => isAt(dir, at)));
  const runner = agent.wrapper_pid ?? agent.pid;
  const isRunner = (r: BoxRecord) => [r.ownerPid, ...(r.runners ?? [])].includes(runner);
  const hits = listRecords().filter((r) =>
    r.clone
      ? isIn(r.clone) && (isRunner(r) || !isReplaced(r))
      : names(r.launchCwd).some((at) => own.includes(at)) && isRunner(r),
  );
  return hits.findLast(isRunner) ?? hits[hits.length - 1] ?? null;
}

/** The command that goes on with a run in its box: its session, if the box knows it. */
export function resumeCommand(r: BoxRecord): string {
  const session = r.sessions[r.sessions.length - 1];
  if (session) return `ay box ${r.cli} ${r.cli === "codex" ? "resume" : "--resume"} ${session}`;
  const flags = r.mode === "fork" ? `--branch ${shq(r.branch!)}` : `--${r.mode}`;
  return `cd ${shq(r.launchCwd)} && ay box ${flags} ${r.cli}`;
}

/** Why no new run is made from a clone, and how the one that it belongs to goes on. */
export function notFromClone(cwd: string): string {
  const run = findRecordByAgent({ pid: process.pid, cwd });
  return `${cwd} is ${NOT_IN_A_CLONE}${run ? `\n  its own run goes on with: ${resumeCommand(run)}` : ""}`;
}

// --- git on the host ---------------------------------------------------------

/** git must resolve the given dir, not an inherited GIT_DIR (e.g. inside a hook). */
function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = ownEnv();
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

/** Flags for commits ay makes itself: no signing prompt, no user hooks, a fixed identity. */
const OWN_COMMIT = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "user.name=ay box",
  "-c",
  "user.email=ay-box@localhost",
];

export function git(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd: opts.cwd,
        env: gitEnv(opts.env),
        encoding: "utf8",
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 256 << 20,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `git ${args
                .filter((a) => !a.startsWith("-c") && !a.includes("="))
                .slice(0, 3)
                .join(" ")}: ${String(stderr).trim() || err.message}`,
            ),
          );
        else resolve(String(stdout));
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

const gitOk = (args: string[], cwd?: string) =>
  git(args, { cwd }).then(
    () => true,
    () => false,
  );

export interface RepoInfo {
  root: string;
  commonDir: string;
  rel: string;
}

/** The repo around `cwd`, or null when it is not inside a git work tree. */
export async function repoInfo(cwd: string): Promise<RepoInfo | null> {
  const inside = await git(["rev-parse", "--is-inside-work-tree"], { cwd }).catch(() => "");
  if (inside.trim() !== "true") return null;
  const root = realpathSync((await git(["rev-parse", "--show-toplevel"], { cwd })).trim());
  const commonDir = realpathSync(
    (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd })).trim(),
  );
  const rel = path.relative(root, realpathSync(cwd));
  return { root, commonDir, rel: rel.startsWith("..") ? "" : rel };
}

export async function dirtySummary(root: string): Promise<DirtySummary> {
  return parsePorcelainZ(
    await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root }),
  );
}

/** The object store and every store it borrows from (objects/info/alternates, recursively). */
export function objectStores(objectsDir: string, seen = new Set<string>()): string[] {
  let dir: string;
  try {
    dir = realpathSync(objectsDir);
  } catch {
    return [];
  }
  if (seen.has(dir)) return [];
  seen.add(dir);
  const out = [dir];
  try {
    for (const line of readFileSync(path.join(dir, "info", "alternates"), "utf8").split("\n")) {
      const l = line.trim();
      if (!l || l.startsWith("#")) continue;
      out.push(...objectStores(path.resolve(dir, l), seen));
    }
  } catch {
    /* no alternates */
  }
  return out;
}

/** Fetch from a (box-written) clone into the host repo: upload-pack only, never the clone's hooks. */
function fetchInto(commonDir: string, clone: string, refspec: string): Promise<string> {
  return git([
    "--git-dir",
    commonDir,
    "fetch",
    "-q",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    clone,
    refspec,
  ]);
}

const branchExists = (commonDir: string, branch: string) =>
  gitOk(["--git-dir", commonDir, "rev-parse", "--verify", "-q", `refs/heads/${branch}`]);

/** When a directory was made, in ns; undefined where the file system does not know. */
function madeAt(dir: string): string | undefined {
  try {
    const { birthtimeNs, ctimeNs } = statSync(dir, { bigint: true });
    // It is 0 then, or the time of the last change.
    return birthtimeNs > 0n && birthtimeNs < ctimeNs ? `${birthtimeNs}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Goes to `dir`, or to where the user was, for a run. If that was in its clone, the agent
 * can have taken it away, or made it lead out of there: then to the clone itself.
 */
export function enterRun(r: BoxRecord, dir = path.join(r.clone ?? r.launchCwd, r.rel)): void {
  const clone = r.clone ? names(r.clone) : [];
  if (!clone.some((at) => isAt(dir, at))) return process.chdir(dir);
  const root = clone[clone.length - 1]!;
  try {
    process.chdir(dir);
  } catch {}
  if (!isAt(process.cwd(), root)) process.chdir(root);
}

/**
 * Whether what is at the place of a run's clone (or copy) is that; undefined if
 * nobody can say. Its agent could change everything in there, but not when it was
 * made, or only to an earlier time (macOS).
 */
export function isClone(r: BoxRecord): boolean | undefined {
  const made = madeAt(r.clone!);
  if (made && made === r.made) return true;
  if (made && r.made && BigInt(made) > BigInt(r.made)) return false;
  // As older versions knew it. (No pipe is read.)
  const exclude = path.join(r.clone!, ".git", "info", "exclude");
  try {
    if (statSync(exclude).isFile() && readFileSync(exclude, "utf8").includes(OUR_EXCLUDES))
      return true;
  } catch {}
  return undefined;
}

/**
 * Whether a clone can be made at `dir`. A runner that went on when its clone was
 * removed has made the directory again, for its log and with nothing else: that goes.
 */
export async function makeFree(dir: string): Promise<boolean> {
  try {
    if (readdirSync(dir).join() !== ".agent-yes") return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
  const { assertWorktreeIdle } = await import("../managedWorktree.ts");
  const isIdle = await assertWorktreeIdle(dir).then(
    () => true,
    () => false,
  );
  if (isIdle) rmSync(dir, { recursive: true, force: true });
  return isIdle;
}

const OUR_EXCLUDES = "\n# ay box\n";

function excludeInClone(clone: string, patterns: string[]): void {
  const f = path.join(clone, ".git", "info", "exclude");
  mkdirSync(path.dirname(f), { recursive: true });
  appendFileSync(f, `${OUR_EXCLUDES}${patterns.join("\n")}\n`);
}

/** Copy one path (file, symlink or dir) from `src` to `dst`, preserving symlinks. */
function copyPath(src: string, dst: string): void {
  mkdirSync(path.dirname(dst), { recursive: true });
  cpSync(src, dst, {
    recursive: true,
    verbatimSymlinks: true,
    force: true,
    mode: fsConstants.COPYFILE_FICLONE,
  });
}

export interface ForkStart {
  record: BoxRecord;
  /** Text for the terminal: warnings and the start banner. */
  notes: string[];
  warned: boolean;
}

/** Make a private clone of the repo around `cwd` at HEAD (rules 1–2, 4). */
export async function createRepoFork(o: {
  cwd: string;
  repo: RepoInfo;
  cli: string;
  flags: BoxRunFlags;
  color: boolean;
  now?: Date;
  /** Re-create a pruned clone of an existing run instead of starting a new one. */
  resume?: BoxRecord;
}): Promise<ForkStart> {
  const { repo, flags } = o;
  const notes: string[] = [];
  let warned = false;
  const head = (
    await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"], { cwd: repo.root }).catch(() => "")
  ).trim();
  if (!head)
    throw new Error(
      "this repository has no commits yet — commit something first, or run with --rw",
    );
  const dirty = o.resume ? null : await dirtySummary(repo.root);
  if (dirty && isDirty(dirty) && !flags.includeDirty && !flags.skipDirtyWarning) {
    notes.push(dirtyWarning(dirty, o.color));
    warned = true;
  }

  const stateDir = boxStateDir();
  const userBranch = o.resume ? !!o.resume.userBranch : !!flags.branch;
  let id: string;
  let branch: string;
  if (o.resume) {
    id = o.resume.id;
    branch = o.resume.branch!;
  } else {
    const taken = new Set(
      (
        await git([
          "--git-dir",
          repo.commonDir,
          "for-each-ref",
          "--format=%(refname)",
          "refs/heads/ay/box/",
          "refs/ay-box/",
        ])
      )
        .split("\n")
        .filter(Boolean),
    );
    id = boxRunId(
      o.now ?? new Date(),
      (c) =>
        taken.has(`refs/heads/${boxBranch(c)}`) ||
        taken.has(`refs/ay-box/${c}`) ||
        existsSync(recordPath(c)),
    );
    branch = flags.branch ?? boxBranch(id);
  }
  const dir =
    o.resume?.clone ??
    cloneLocation({
      checkoutRoot: repo.root,
      commonDir: repo.commonDir,
      branch,
      boxStateDir: stateDir,
    }).dir;
  if (userBranch) await git(["check-ref-format", "--branch", branch]);
  // An existing branch: start from its tip and keep committing there. A new one: from HEAD.
  const existing = (
    await git([
      "--git-dir",
      repo.commonDir,
      "rev-parse",
      "--verify",
      "-q",
      `refs/heads/${branch}^{commit}`,
    ]).catch(() => "")
  ).trim();
  if (o.resume && !existing) throw new Error(`branch ${branch} of run ${id} is gone`);
  const startAt = existing || head;

  if (!(await makeFree(dir)))
    throw new Error(
      `${dir} already exists and is not a box clone of ${branch} — pick another --branch, or remove it`,
    );

  mkdirSync(path.dirname(dir), { recursive: true });
  // --shared: the clone borrows the host's object store through
  // objects/info/alternates (no copy, no hardlinks the box could write through);
  // the store is mounted read-only in the box. Cloning the common dir works for
  // linked worktrees too. The clone has its own .git; the host's is never mounted.
  await git(["clone", "-q", "--shared", "--no-checkout", "--origin", "host", repo.commonDir, dir]);
  try {
    // LFS: check out pointer files; the box cannot reach the host's LFS store.
    await git(["checkout", "-q", "-b", branch, startAt], {
      cwd: dir,
      env: { GIT_LFS_SKIP_SMUDGE: "1" },
    });
    for (const k of ["user.name", "user.email"]) {
      const v = (await git(["config", "--get", k], { cwd: repo.root }).catch(() => "")).trim();
      if (v) await git(["config", k, v], { cwd: dir });
    }
    const origin = (
      await git(["remote", "get-url", "origin"], { cwd: repo.root }).catch(() => "")
    ).trim();
    if (origin) await git(["remote", "add", "origin", origin], { cwd: dir });
    const excludes = [".agent-yes/"];

    let base = startAt;
    if (!o.resume && flags.includeDirty && dirty && isDirty(dirty)) {
      // `stash create` makes a commit object without touching the stash list or the checkout.
      const stash = (await git(["stash", "create"], { cwd: repo.root })).trim();
      if (stash) {
        await git(["stash", "apply", "--index", stash], { cwd: dir }).catch(() =>
          git(["stash", "apply", stash], { cwd: dir }),
        );
      }
      const untracked = (
        await git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: repo.root })
      )
        .split("\0")
        .filter(Boolean);
      for (const f of untracked) copyPath(path.join(repo.root, f), path.join(dir, f));
      await git(["add", "-A"], { cwd: dir });
      await git(
        [
          ...OWN_COMMIT,
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "ay box: carried uncommitted changes",
        ],
        {
          cwd: dir,
        },
      );
      base = (await git(["rev-parse", "HEAD"], { cwd: dir })).trim();
      notes.push(
        `ay box: carried ${dirty.staged.length} staged, ${dirty.unstaged.length} unstaged and ${dirty.untracked.length} untracked change(s) into the box (commit ${base.slice(0, 7)})\n`,
      );
    }
    for (const inc of flags.include) {
      // Relative to where you launched; else relative to the repo root (e.g. .env.local from a subdir).
      const fromCwd = path.resolve(o.cwd, inc);
      const src =
        existsSync(fromCwd) || path.isAbsolute(inc) ? fromCwd : path.resolve(repo.root, inc);
      const relInc = path.relative(repo.root, src);
      if (!relInc || relInc.startsWith("..") || path.isAbsolute(relInc))
        throw new Error(`--include ${inc}: must be inside the repo`);
      if (!existsSync(src)) throw new Error(`--include ${inc}: not found`);
      copyPath(src, path.join(dir, relInc));
      excludes.push(`/${relInc.split(path.sep).join("/")}`);
    }
    excludeInClone(dir, excludes);

    const objectDirs = objectStores(path.join(repo.commonDir, "objects"));
    objectDirs.push(...(await cloneSubmodules(repo.root, dir)));
    for (const d of objectDirs)
      if (/[,:\n]/.test(d))
        throw new Error(`cannot mount object store with ',' or ':' in its path: ${d}`);
    // The launch subdir may be untracked or ignored, so absent from HEAD.
    mkdirSync(path.join(dir, repo.rel), { recursive: true });

    // A hidden ref per run keeps the start commit reachable on the host (host gc
    // never prunes what the clone borrows); a new branch is created now from HEAD.
    await fetchInto(repo.commonDir, dir, `+refs/heads/${branch}:refs/ay-box/${id}`);
    if (!existing) await git(["--git-dir", repo.commonDir, "branch", branch, startAt]);

    const record: BoxRecord = o.resume
      ? { ...o.resume, objectDirs, made: madeAt(dir), ownerPid: process.pid, pruned: false }
      : {
          id,
          cli: o.cli,
          mode: "fork",
          kind: "repo",
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
          launchCwd: o.cwd,
          rel: repo.rel,
          stateKey: repo.commonDir,
          repoRoot: repo.root,
          commonDir: repo.commonDir,
          objectDirs,
          clone: dir,
          made: madeAt(dir),
          branch,
          userBranch,
          head,
          base,
          ...(dirty && isDirty(dirty) && !flags.includeDirty
            ? {
                leftOut: {
                  staged: dirty.staged.length,
                  unstaged: dirty.unstaged.length,
                  untracked: dirty.untracked.length,
                },
              }
            : {}),
          sessions: [],
        };
    writeRecord(record);
    notes.push(
      [
        `ay box: fork — the agent works in a private clone; your checkout is not touched.`,
        `  run     ${id}`,
        `  clone   ${dir} (from ${existing ? `branch ${branch} at ${startAt.slice(0, 7)}` : `HEAD ${head.slice(0, 7)}`})`,
        `  branch  ${branch} — fetched into your repo when the run ends`,
        "",
      ].join("\n"),
    );
    return { record, notes, warned };
  } catch (e) {
    // A half-made clone is ours alone (no run started): remove it.
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Initialized submodules: clone each from the host's checkout of it (--shared,
 * same rules as the top level) at the commit the superproject records.
 * Returns their object stores (to mount read-only).
 */
async function cloneSubmodules(hostRoot: string, clone: string): Promise<string[]> {
  if (!existsSync(path.join(clone, ".gitmodules"))) return [];
  const status = await git(["submodule", "status"], { cwd: hostRoot }).catch(() => "");
  const stores: string[] = [];
  for (const line of status.split("\n")) {
    const m = /^([ +U-])([0-9a-f]+) (\S+)/.exec(line);
    if (!m || m[1] === "-") continue; // not initialized on the host: left empty
    const sub = m[3]!;
    const hostSub = path.join(hostRoot, sub);
    const pinned = (await git(["rev-parse", `HEAD:${sub}`], { cwd: clone }).catch(() => "")).trim();
    if (!pinned) continue;
    const subCommon = realpathSync(
      (
        await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: hostSub })
      ).trim(),
    );
    const dst = path.join(clone, sub);
    rmSync(dst, { recursive: true, force: true });
    await git(["clone", "-q", "--shared", "--no-checkout", "--origin", "host", subCommon, dst]);
    await git(["checkout", "-q", "--detach", pinned], {
      cwd: dst,
      env: { GIT_LFS_SKIP_SMUDGE: "1" },
    });
    stores.push(...objectStores(path.join(subCommon, "objects")));
  }
  return stores;
}

const SKIP_COPY = new Set(["node_modules", ".agent-yes"]);

/** Bytes a folder copy would take (skipping node_modules), stopping early past `limit`. */
export function folderSize(dir: string, limit: number): number {
  let total = 0;
  const walk = (d: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (total > limit) return;
      if (SKIP_COPY.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += statSync(p).size;
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(dir);
  return total;
}

/** Rule 3: copy a non-repo folder, `git init` + commit IN THE COPY only, run there. */
export async function createFolderFork(o: {
  cwd: string;
  cli: string;
  limitMb: number;
  branch?: string;
  now?: Date;
}): Promise<ForkStart> {
  const folder = realpathSync(o.cwd);
  const refuse = refuseCopyReason(folder, os.homedir());
  if (refuse)
    throw new Error(
      `not copying ${folder} (${refuse}). cd into a project folder, or use --rw / --ro`,
    );
  const limit = o.limitMb * 1024 * 1024;
  const size = folderSize(folder, limit);
  if (size > limit)
    throw new Error(
      `${folder} is over ${o.limitMb} MiB (not counting node_modules) — too big to copy. ` +
        "Make it a git repo, use --rw / --ro, or raise the limit: ay box config set copyLimitMb <MiB>",
    );
  const stateDir = boxStateDir();
  const id = boxRunId(o.now ?? new Date(), (c) => existsSync(recordPath(c)));
  const branch = o.branch ?? boxBranch(id);
  const dir = folderCopyLocation(folder, branchDirName(branch), stateDir);
  if (!(await makeFree(dir)))
    throw new Error(
      `${dir} already exists and is not a box copy of ${branch} — pick another --branch`,
    );
  mkdirSync(path.dirname(dir), { recursive: true });
  try {
    // Copy-on-write clones where the file system has them (APFS, btrfs, xfs).
    cpSync(folder, dir, {
      recursive: true,
      verbatimSymlinks: true,
      mode: fsConstants.COPYFILE_FICLONE,
      filter: (src) => !SKIP_COPY.has(path.basename(src)) || src === folder,
    });
    await git(["init", "-q"], { cwd: dir });
    await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: dir });
    excludeInClone(dir, [".agent-yes/", "node_modules/"]);
    await git(["add", "-A"], { cwd: dir });
    await git(
      [
        ...OWN_COMMIT,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        `ay box: copy of ${path.basename(folder)}`,
      ],
      {
        cwd: dir,
      },
    );
    const base = (await git(["rev-parse", "HEAD"], { cwd: dir })).trim();
    const record: BoxRecord = {
      id,
      cli: o.cli,
      mode: "fork",
      kind: "folder",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      launchCwd: folder,
      rel: "",
      stateKey: folder,
      objectDirs: [],
      clone: dir,
      made: madeAt(dir),
      branch,
      userBranch: !!o.branch,
      base,
      sessions: [],
    };
    writeRecord(record);
    return {
      record,
      warned: false,
      notes: [
        [
          `ay box: fork — ${folder} is not a git repo; the agent works in a copy (your folder is not touched).`,
          `  run     ${id}`,
          `  copy    ${dir}`,
          `  result  a patch you can apply with \`ay box apply ${id}\` when the run ends`,
          "",
        ].join("\n"),
      ],
    };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** A record for --rw / --ro runs (so resume finds the same folder). */
export function createDirectRecord(o: {
  cwd: string;
  cli: string;
  mode: BoxMode;
  stateKey: string;
  now?: Date;
}): BoxRecord {
  const id = boxRunId(o.now ?? new Date(), (c) => existsSync(recordPath(c)));
  const r: BoxRecord = {
    id,
    cli: o.cli,
    mode: o.mode,
    kind: "direct",
    createdAt: new Date().toISOString(),
    ownerPid: process.pid,
    launchCwd: o.cwd,
    rel: "",
    stateKey: o.stateKey,
    sessions: [],
  };
  writeRecord(r);
  return r;
}

// --- hand-back ---------------------------------------------------------------

/** Mounts a run (or helper) of this record needs: the clone at /work + borrowed stores read-only. */
export function forkMounts(r: BoxRecord): MountSpec[] {
  return [
    { src: r.clone!, dst: "/work", readOnly: false },
    ...(r.objectDirs ?? []).map((d) => ({ src: d, dst: d, readOnly: true })),
  ];
}

/**
 * git config for every git the box runs on /work: on macOS the bind mount's
 * owner can differ from the box user, which git would call "dubious ownership".
 * Passed as GIT_CONFIG_* env (command-line scope, where safe.directory counts).
 */
export const BOX_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
};

/** Run a script inside the box image on the clone: no network, no caps, box user. */
async function helperRun(
  backend: ContainerBackend,
  image: string,
  r: BoxRecord,
  script: string,
  args: string[],
  opts: { uid?: number; gid?: number; platform?: NodeJS.Platform; state?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    ...BOX_GIT_ENV,
    GIT_AUTHOR_NAME: "ay box",
    GIT_AUTHOR_EMAIL: "ay-box@localhost",
    GIT_COMMITTER_NAME: "ay box",
    GIT_COMMITTER_EMAIL: "ay-box@localhost",
  };
  const platform = opts.platform ?? process.platform;
  const uid = opts.uid ?? process.getuid?.();
  const gid = opts.gid ?? process.getgid?.();
  if (platform === "linux" && uid !== undefined && uid !== 0) {
    env.AY_BOX_UID = String(uid);
    if (gid !== undefined) env.AY_BOX_GID = String(gid);
  }
  const spec: RunSpec = {
    name: `ay-box-helper-${r.id.replace(/[^\w.-]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`,
    image,
    network: "none",
    mounts: forkMounts(r),
    volumes: opts.state ? [{ name: stateVolumeName(r.stateKey), dst: STATE_ROOT }] : [],
    env,
    labels: runLabels(`helper-${r.id}`, process.pid),
    workdir: "/work",
    entrypoint: "bash",
    cmd: ["-c", helperEntrypointScript(), "ay-box-helper", "bash", "-c", script, "ay-box", ...args],
    capAdd: [],
    tty: false,
    interactive: false,
    limits: {},
  };
  return backend.runCapture(spec, 300_000);
}

/**
 * Commit leftovers as "ay box: wip" (and, for a folder, write the patch); print
 * HEAD and the CLI sessions this run touched (from the mounted state volume),
 * so `ay box <cli> --resume <id>` finds this run even when no hint was printed.
 * $1 = folder base commit or "", $2 = minutes since the run started,
 * $3 = claude's project dir name for the run's workdir.
 */
export const HANDBACK_SCRIPT = [
  "set -euo pipefail",
  'g() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }',
  "g add -A",
  "g diff --cached --quiet || g commit -q -m 'ay box: wip'",
  'if [ -n "${1:-}" ]; then g diff --binary --no-ext-diff --no-textconv "$1" HEAD > .git/ay-box.patch; fi',
  'echo "AYBOX_HEAD=$(g rev-parse HEAD)"',
  `S=${STATE_ROOT}`,
  'if [ -n "${2:-}" ] && [ -d "$S" ]; then',
  '  find "$S/claude/projects/${3:-none}" -maxdepth 1 -name "*.jsonl" -mmin "-$2" 2>/dev/null | sed -n "s#.*/\\([^/]*\\)\\.jsonl\\$#AYBOX_SESSION=\\1#p" || true',
  '  find "$S/codex/sessions" -name "rollout-*.jsonl" -mmin "-$2" 2>/dev/null | sed -n "s#.*-\\([0-9a-f]\\{8\\}-[0-9a-f-]\\{27\\}\\)\\.jsonl\\$#AYBOX_SESSION=\\1#p" || true',
  "fi",
].join("\n");

/** claude's per-project dir name for a cwd inside the box (`/work/src` → `-work-src`). */
export const claudeProjectDir = (workdir: string) => workdir.replace(/[^a-zA-Z0-9]/g, "-");

/** Report HEAD and whether anything is uncommitted (prune check). */
export const STATUS_SCRIPT = [
  "set -euo pipefail",
  'echo "AYBOX_HEAD=$(git rev-parse HEAD)"',
  'if [ -n "$(git status --porcelain --untracked-files=all)" ]; then echo AYBOX_DIRTY=1; else echo AYBOX_DIRTY=0; fi',
].join("\n");

const field = (out: string, k: string) => new RegExp(`^${k}=(\\S+)$`, "m").exec(out)?.[1];

export interface HandBack {
  ok: boolean;
  tip?: string;
  /** `git diff --stat` (repo) or `git apply --stat` (folder) text. */
  stat?: string;
  /** The branch that holds the work (repo runs). */
  landed?: string;
  note?: string;
  error?: string;
  /** There is no clone to bring it back from. */
  gone?: boolean;
}

/** Bring a finished run's work back: commit leftovers in the box, fetch into the host repo. */
export async function handBack(
  backend: ContainerBackend,
  image: string,
  r: BoxRecord,
  opts: { sinceMs?: number } = {},
): Promise<HandBack> {
  if (r.mode !== "fork" || !r.clone) return { ok: true };
  if (!existsSync(r.clone) || isClone(r) === false)
    return { ok: false, gone: true, error: `the clone is gone: ${r.clone}` };
  if (await isOfClone(r)) return { ok: false, error: `${r.commonDir} is ${NOT_IN_A_CLONE}` };
  const dotGit = path.join(r.clone, ".git");
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink())
    return { ok: false, error: `${dotGit} is not a plain directory any more; not touching it` };

  const res = await helperRun(
    backend,
    image,
    r,
    HANDBACK_SCRIPT,
    r.kind === "folder" ? [r.base!] : [],
  );
  const tip = field(res.stdout, "AYBOX_HEAD");
  if (res.code !== 0 || !tip)
    return {
      ok: false,
      error: `wip commit in the box failed: ${res.stderr.trim().split("\n").slice(-2).join(" | ")}`,
    };

  if (r.kind === "folder") {
    const src = path.join(dotGit, "ay-box.patch");
    const pst = lstatSync(src, { throwIfNoEntry: false });
    if (!pst?.isFile()) return { ok: false, error: "the box did not produce a patch" };
    const dst = path.join(recordsDir(), `${r.id}.patch`);
    writeFileSync(dst, readFileSync(src), { mode: 0o600 });
    rmSync(src, { force: true });
    const stat = pst.size
      ? (await git(["apply", "--stat", dst], { cwd: recordsDir() }).catch(() => "")).trimEnd()
      : "";
    updateRecord(r.id, (x) => {
      x.fetched = { at: new Date().toISOString(), tip };
      x.patch = dst;
    });
    return { ok: true, tip, stat };
  }

  // The run's hidden ref always gets the tip. The branch gets it as well —
  // forced for an auto branch (ours), fast-forward only for a --branch one; when
  // that branch moved (or is checked out), the work lands on ay/box/<id> instead.
  await fetchInto(r.commonDir!, r.clone, `+HEAD:refs/ay-box/${r.id}`);
  let landed = r.branch!;
  let note: string | undefined;
  if (!r.userBranch) await fetchInto(r.commonDir!, r.clone, `+HEAD:refs/heads/${landed}`);
  else {
    try {
      await fetchInto(r.commonDir!, r.clone, `HEAD:refs/heads/${landed}`);
    } catch {
      landed = boxBranch(r.id);
      await fetchInto(r.commonDir!, r.clone, `+HEAD:refs/heads/${landed}`);
      note = `${r.branch} moved or is checked out, so it was not touched; the work is on ${landed}`;
    }
  }
  const stat = (
    await git([
      "--git-dir",
      r.commonDir!,
      "diff",
      "--stat",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      r.base!,
      `refs/ay-box/${r.id}`,
    ]).catch(() => "")
  ).trimEnd();
  updateRecord(r.id, (x) => {
    x.fetched = { at: new Date().toISOString(), tip };
    x.landed = landed;
  });
  return { ok: true, tip, stat, note, landed };
}

/** The end-of-run text: what came back and how to merge / apply / drop it. */
export function handBackSummary(
  r: BoxRecord,
  h: HandBack,
  pruned: boolean,
  /** The agent's pid in ay's index (`ay cat --all <pid>`). */
  logPid: number | undefined = r.ownerPid,
): string {
  const lines = [`ay box: run ${r.id} finished`];
  if (!h.ok) {
    lines.push(`  hand-back FAILED: ${h.error}`);
    if (r.clone && !h.gone) lines.push(`  the work stays in ${r.clone}`);
    return `${lines.join("\n")}\n`;
  }
  const changed = h.stat ? h.stat.split("\n").slice(-1)[0]!.trim() : "no changes";
  if (r.kind === "folder") {
    lines.push(`  patch   ${r.patch ?? path.join(recordsDir(), `${r.id}.patch`)} (${changed})`);
    if (h.stat)
      lines.push(
        ...h.stat
          .split("\n")
          .slice(0, -1)
          .map((l) => `   ${l}`),
      );
    lines.push(
      `  apply   ay box apply ${r.id}            (onto ${r.launchCwd})`,
      `  drop    ay box drop ${r.id}`,
    );
  } else {
    const landed = h.landed ?? r.branch;
    lines.push(`  branch  ${landed} (${changed})`);
    if (h.note) lines.push(`  note    ${h.note}`);
    if (h.stat)
      lines.push(
        ...h.stat
          .split("\n")
          .slice(0, -1)
          .map((l) => `   ${l}`),
      );
    lines.push(
      `  merge   git merge ${landed}`,
      `  apply   ay box apply ${r.id}            (changes onto your working copy, uncommitted)`,
      `  drop    ay box drop ${r.id}`,
    );
  }
  if (r.clone)
    lines.push(pruned ? `  clone   removed (--prune-on-exit)` : `  clone   kept at ${r.clone}`);
  if (logPid) lines.push(`  log     ay cat --all ${logPid}`);
  if (r.leftOut)
    lines.push(
      `  note    your uncommitted changes (${r.leftOut.staged} staged, ${r.leftOut.unstaged} unstaged, ${r.leftOut.untracked} untracked) were NOT in the box`,
    );
  return `${lines.join("\n")}\n`;
}

/**
 * The pid ay's index knows this boxed agent by: the Rust runner records itself
 * (the shim's parent), the TypeScript runner records the CLI it spawned (the
 * shim). Pure — unit-tested.
 */
export function indexedAgentPid(
  indexed: ReadonlySet<number>,
  shimPid: number,
  ownerPid: number | undefined,
): number | undefined {
  if (indexed.has(shimPid)) return shimPid;
  return ownerPid;
}

/** Where a pruned run's ay session logs are kept: `<box state>/logs/<id>/`. */
export const runLogsDir = (id: string) => path.join(boxStateDir(), "logs", id);

type PidLog = { pid: number; log_file: string | null };

/**
 * Before a clone is removed, move the ay session logs inside it (the runner
 * writes them to `<cwd>/.agent-yes/`, and a fork run's cwd is the clone) to
 * `runLogsDir(id)`, and point the agents' records there, so `ay cat --all
 * <pid>` still reads a pruned run. Returns how many agents' logs moved.
 */
export async function preserveRunLogs(
  r: BoxRecord,
  index?: {
    read: () => Promise<PidLog[]>;
    update: (pid: number, logFile: string) => Promise<void>;
  },
): Promise<number> {
  if (!r.clone) return 0;
  const idx = index ?? (await globalIndex());
  const inside = (f: string) => f.startsWith(path.resolve(r.clone!) + path.sep);
  const records = (await idx.read()).filter(
    (x): x is { pid: number; log_file: string } => !!x.log_file && inside(path.resolve(x.log_file)),
  );
  if (!records.length) return 0;
  let count = 0;
  const dest = runLogsDir(r.id);
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  const moved = new Map<string, string>(); // source dir → its folder under dest
  for (const rec of records) {
    const src = path.dirname(path.resolve(rec.log_file));
    // The agent can have made a directory on the way there a link to elsewhere.
    if (existsSync(src) && !isAt(names(path.dirname(src)).at(-1)!, names(r.clone).at(-1)!))
      continue;
    let to = moved.get(src);
    if (!to) {
      to = path.join(dest, path.relative(r.clone, src).replace(/[/\\]+/g, "-") || "root");
      if (existsSync(src)) {
        try {
          renameSync(src, to);
        } catch {
          // Another file system, or some are there already. Of a pipe there is no copy.
          const filter = (f: string) => ((s) => s.isDirectory() || s.isFile())(lstatSync(f));
          cpSync(src, to, { recursive: true, filter });
          rmSync(src, { recursive: true, force: true });
        }
      }
      moved.set(src, to);
    }
    await idx.update(rec.pid, path.join(to, path.basename(rec.log_file)));
    count++;
  }
  return count;
}

async function globalIndex() {
  const { readGlobalPids, updateGlobalPidStatus } = await import("../globalPidIndex.ts");
  return {
    read: () => readGlobalPids(),
    update: (pid: number, logFile: string) => updateGlobalPidStatus(pid, { log_file: logFile }),
  };
}

/** Delete a directory, also one with read-only directories in it, as Go makes them. */
function removeTree(dir: string): void {
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const open = (at: string) => {
    chmodSync(at, 0o700);
    for (const e of readdirSync(at, { withFileTypes: true }))
      if (e.isDirectory()) open(path.join(at, e.name));
  };
  try {
    remove();
  } catch {
    try {
      open(dir);
    } catch {
      /* the next line says what is wrong */
    }
    remove();
  }
}

/** Where a clone goes to be deleted, and what a clean-up that was killed has left of it is. */
const awayOf = (clone: string) =>
  path.join(path.dirname(clone), `.${path.basename(clone)}.deleted-by-ay-box`);

/** Remove a run's clone (only ever the recorded path, only a real directory). */
export function removeClone(r: BoxRecord): void {
  if (!r.clone) return;
  const parent = path.dirname(r.clone);
  const away = awayOf(r.clone);
  const isThere = () => !!lstatSync(r.clone!, { throwIfNoEntry: false })?.isDirectory();
  if (isThere()) {
    try {
      removeTree(away);
      // No record says of the new place that git must not run there.
      renameSync(path.join(r.clone, ".git"), path.join(r.clone, ".git.deleted"));
      // All at once: in half a clone, a next run would go on.
      renameSync(r.clone, away);
    } catch {
      removeTree(r.clone);
    }
  }
  // A resumed run can have made it again already.
  if (!isThere()) updateRecord(r.id, (x) => (x.pruned = true));
  removeTree(away);
  // Leave the empty `<repo>-<hash>` parent of rule-2 clones tidy.
  if (parent.startsWith(path.join(boxStateDir(), "wt") + path.sep)) {
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true });
    } catch {
      /* fine */
    }
  }
}

/** Save a run's logs and remove its clone, if it can go, by its record, before that and after it. */
export async function takeAway(id: string, canGo: (r: BoxRecord) => boolean): Promise<boolean> {
  const look = () => {
    const r = readRecord(id);
    return r?.clone && !r.pruned && isClone(r) && canGo(r) ? r : null;
  };
  const r = look();
  if (!r) return false;
  await preserveRunLogs(r);
  if (!look()) return false;
  removeClone(r);
  return true;
}

// --- ls / apply / drop / prune -------------------------------------------------

export function recordState(r: BoxRecord): string {
  if (holderOf(r)) return "running";
  if (r.mode !== "fork") return r.mode;
  if (!r.fetched) return "not handed back";
  return r.pruned || !r.clone || !existsSync(r.clone) ? "handed back" : "handed back, clone kept";
}

export function formatList(rs: BoxRecord[]): string {
  if (!rs.length) return "no box runs\n";
  return `${rs
    .map((r) => {
      const where =
        r.kind === "repo"
          ? `${r.branch}  ${r.repoRoot}`
          : r.kind === "folder"
            ? `patch  ${r.launchCwd}`
            : r.launchCwd;
      return `${r.id}  ${r.mode.padEnd(4)}  ${recordState(r).padEnd(24)}  ${where}`;
    })
    .join("\n")}\n`;
}

export function mustRecord(id: string | undefined): BoxRecord {
  if (!id) throw new Error("which run? (see `ay box ls`)");
  const r = readRecord(id);
  if (!r) throw new Error(`no box run ${id} (see \`ay box ls\`)`);
  return r;
}

/** Apply a run's changes (all, or only `paths`) onto the user's working copy, uncommitted. */
export async function applyRun(id: string, paths: string[], cwd = process.cwd()): Promise<string> {
  const r = mustRecord(id);
  if (r.mode !== "fork") throw new Error(`${id} ran with --${r.mode}; nothing to apply`);
  if (!r.fetched)
    throw new Error(`${id} has not been handed back yet (is it still running? \`ay box ls\`)`);
  if (r.kind === "folder") {
    const patch = r.patch!;
    if (!existsSync(patch)) throw new Error(`patch missing: ${patch}`);
    const inc = paths.map(
      (p) => `--include=${path.relative(r.launchCwd, path.resolve(cwd, p)) || "."}`,
    );
    await git(["apply", ...inc, patch], { cwd: r.launchCwd });
    return `applied ${id} onto ${r.launchCwd}\n`;
  }
  const root = r.repoRoot!;
  if (!existsSync(root))
    throw new Error(`the checkout ${root} is gone; use \`git merge ${r.branch}\` elsewhere`);
  if (await isOfClone(r)) throw new Error(`${root} is ${NOT_IN_A_CLONE}`);
  const rels = paths.map((p) => {
    const abs = path.resolve(cwd, p);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${p} is outside ${root}`);
    return rel || ".";
  });
  const diff = await git(
    [
      "diff",
      "--binary",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      r.base!,
      `refs/ay-box/${r.id}`,
      ...(rels.length ? ["--", ...rels] : []),
    ],
    { cwd: root },
  );
  if (!diff.trim())
    return `nothing to apply: ${id} made no changes${rels.length ? " under those paths" : ""}\n`;
  try {
    await git(["apply", "-"], { cwd: root, input: diff });
    return `applied ${id} onto ${root} (uncommitted; review with git diff)\n`;
  } catch {
    await git(["apply", "--3way", "-"], { cwd: root, input: diff });
    return `applied ${id} onto ${root} with a 3-way merge (staged; resolve any conflicts, then review)\n`;
  }
}

/** Whether an older version made the run from the clone of another one, so git must not run there. */
const isOfClone = async (r: BoxRecord) => !!r.commonDir && !!(await inBoxClone(r.commonDir));

/** What `dropRun` would remove, as one line for the confirm. */
export function describeDrop(r: BoxRecord): string {
  const parts: string[] = [];
  if (r.kind === "repo" && r.branch)
    parts.push(r.userBranch ? `your branch ${r.branch} is kept` : `branch ${r.branch}`);
  if (r.clone && !r.pruned && isClone(r) !== false) parts.push(`clone ${r.clone}`);
  if (r.patch) parts.push(`patch ${r.patch}`);
  parts.push("record");
  const unsaved = r.mode === "fork" && !r.fetched ? " — never handed back" : "";
  return `${r.id} (${r.mode}${unsaved}): ${parts.join(", ")}`;
}

/** Forget a run: delete its branch (or patch), its clone and its record. */
export async function dropRun(id: string): Promise<string> {
  const r = mustRecord(id);
  const holder = holderOf(r);
  if (holder) throw new Error(`${id} is still running (pid ${holder})`);
  const done: string[] = [];
  const isFree = !r.clone || (await makeFree(r.clone));
  // Another run can have its clone there since, and the user anything else.
  const isIts = !isFree && !r.pruned && findRecordByClone(r.clone!)?.id === id && isClone(r);
  // Without the record, nothing would keep the host from running git in it.
  if (isIts === undefined)
    throw new Error(
      `ay cannot tell whether ${r.clone} is still the clone of ${id}: delete it, or move it away if it is yours, and then drop the run`,
    );
  if (await isOfClone(r)) done.push(`(kept branch ${r.branch}: ${r.repoRoot} is a clone itself)`);
  else if (r.kind === "repo" && r.commonDir) {
    // A --branch branch is the user's: never deleted here. Ours (ay/box/<id>) are.
    const own = new Set([boxBranch(r.id), ...(r.userBranch ? [] : [r.branch!])]);
    for (const b of own)
      if (await branchExists(r.commonDir, b)) {
        await git(["--git-dir", r.commonDir, "branch", "-D", b]);
        done.push(`branch ${b}`);
      }
    await git(["--git-dir", r.commonDir, "update-ref", "-d", `refs/ay-box/${r.id}`]).catch(
      () => "",
    );
    if (r.userBranch) done.push(`(kept your branch ${r.branch})`);
  }
  if (r.clone) removeTree(awayOf(r.clone));
  if (isIts) {
    removeClone(r);
    done.push(`clone ${r.clone}`);
  } else if (!isFree && !r.pruned)
    done.push(`(kept ${r.clone}: it is not the clone of this run any more)`);
  if (r.patch) rmSync(r.patch, { force: true });
  rmSync(recordPath(id), { force: true });
  done.push("record");
  return `dropped ${id}: ${done.join(", ")}\n`;
}

/** The runs whose owner died before it could hand them back. */
export const abandonedRuns = () =>
  listRecords().filter(
    (r) =>
      r.mode === "fork" &&
      r.clone &&
      !r.fetched &&
      !r.pruned &&
      !holderOf(r) &&
      existsSync(r.clone) &&
      isClone(r),
  );

/**
 * Remove kept clones whose work is already on their branch: owner gone, handed
 * back, and (checked in a helper box) HEAD still the fetched tip with nothing
 * uncommitted. Clones with newer work are kept and reported.
 */
export async function pruneClones(
  backend: ContainerBackend | null,
  image: string | null,
  isBusy: (dir: string) => Promise<boolean>,
): Promise<string[]> {
  const out: string[] = [];
  for (const r of listRecords()) {
    if (r.mode !== "fork" || !r.clone) continue;
    const rest = awayOf(r.clone);
    if (existsSync(rest))
      try {
        removeTree(rest);
        out.push(`the rest of clone ${r.clone}`);
      } catch (e) {
        out.push(`kept ${rest}: ${messageOf(e)}`);
      }
    if (r.pruned || !existsSync(r.clone)) continue;
    if (holderOf(r)) continue;
    if (!r.fetched) {
      out.push(`kept ${r.clone}: never handed back (run \`ay box drop ${r.id}\` to discard)`);
      continue;
    }
    if (await isBusy(r.clone)) {
      out.push(`kept ${r.clone}: an agent works there`);
      continue;
    }
    if (!isClone(r)) {
      out.push(`kept ${r.clone}: not the clone of ${r.id} any more, as far as ay can tell`);
      continue;
    }
    if (!backend || !image) {
      out.push(`kept ${r.clone}: no container engine to check it`);
      continue;
    }
    const s = await helperRun(backend, image, r, STATUS_SCRIPT, []);
    const head = field(s.stdout, "AYBOX_HEAD");
    if (s.code !== 0 || !head) {
      out.push(`kept ${r.clone}: could not check it`);
      continue;
    }
    if (head !== r.fetched.tip || field(s.stdout, "AYBOX_DIRTY") !== "0") {
      out.push(`kept ${r.clone}: changed since hand-back`);
      continue;
    }
    try {
      if (await takeAway(r.id, (now) => !holderOf(now))) out.push(`clone ${r.clone}`);
    } catch (e) {
      out.push(`kept ${r.clone}: ${messageOf(e)}`);
    }
  }
  return out;
}

/**
 * Doctor: the whole fork path on a throwaway repo under `tmp` — host clone with
 * borrowed objects, a write from inside a box (as the box user, no network),
 * the in-box wip commit, and the host fetch. Returns null when it all works.
 */
export async function forkRoundTrip(
  backend: ContainerBackend,
  image: string,
  tmp: string,
): Promise<string | null> {
  const host = path.join(tmp, "host");
  const clone = path.join(tmp, "clone");
  mkdirSync(host, { recursive: true });
  await git(["init", "-q"], { cwd: host });
  writeFileSync(path.join(host, "README.md"), "doctor\n");
  await git(["add", "-A"], { cwd: host });
  await git([...OWN_COMMIT, "commit", "-q", "-m", "doctor"], { cwd: host });
  const head = (await git(["rev-parse", "HEAD"], { cwd: host })).trim();
  const commonDir = realpathSync(path.join(host, ".git"));
  await git(["clone", "-q", "--shared", "--no-checkout", "--origin", "host", commonDir, clone]);
  await git(["checkout", "-q", "-b", "ay/box/doctor", head], { cwd: clone });
  const r: BoxRecord = {
    id: `doctor-${shortId()}`,
    cli: "doctor",
    mode: "fork",
    kind: "repo",
    createdAt: new Date().toISOString(),
    ownerPid: process.pid,
    launchCwd: host,
    rel: "",
    stateKey: commonDir,
    repoRoot: host,
    commonDir,
    objectDirs: objectStores(path.join(commonDir, "objects")),
    clone,
    branch: "ay/box/doctor",
    head,
    base: head,
    sessions: [],
  };
  const w = await helperRun(
    backend,
    image,
    r,
    "echo box > probe.txt && git log -1 --format=%H",
    [],
  );
  if (w.code !== 0)
    return `box could not use the clone: ${w.stderr.trim().split("\n").slice(-2).join(" | ")}`;
  if (!w.stdout.includes(head)) return "box git could not read the borrowed host objects";
  const h = await handBack(backend, image, r);
  if (!h.ok) return h.error ?? "hand-back failed";
  const got = await git([
    "--git-dir",
    commonDir,
    "show",
    "refs/heads/ay/box/doctor:probe.txt",
  ]).catch(() => "");
  if (got.trim() !== "box") return "the fetched branch does not have the box's commit";
  return null;
}

const shortId = () => Math.random().toString(36).slice(2, 8);
