import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ownEnv } from "./ownEnv.ts";

export interface GitInfo {
  branch: string | null;
  dirty: boolean;
  changed: number; // real file changes (excludes submodule pin-bumps & internal dirt)
  pins: number; // submodule gitlinks pointing at new commit(s) — pin-bump/drift
  subDirty: number; // submodule has internal changes but its recorded pin is unchanged
  ahead: number;
  behind: number;
}

/**
 * Parse `git status --porcelain=v2 --branch`. v2 (not v1) so the submodule field
 * lets us split real file changes from submodule pin-drift, which would otherwise
 * inflate `changed`: in a superproject with many submodules the constant gitlink
 * drift buries the real edits.
 */
export function parseGitStatus(out: string): GitInfo {
  // porcelain=v2 --branch: "# branch.*" headers then one line per changed entry.
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  let changed = 0; // real file changes
  let pins = 0; // submodule pin-bumps (gitlink → new commit)
  let subDirty = 0; // submodule internal dirt, recorded pin unchanged
  for (const line of out.split("\n")) {
    if (line.length === 0) continue;
    if (line[0] === "#") {
      // "# branch.head <name|(detached)>" and "# branch.ab +A -B" (ab absent
      // when there's no upstream). branch.head carries the name even on an
      // unborn branch, so no special-casing needed.
      const head = /^# branch\.head (.+)$/.exec(line);
      if (head) {
        branch = head[1] === "(detached)" ? null : head[1]!;
        continue;
      }
      const ab = /^# branch\.ab \+(\d+) -(\d+)/.exec(line);
      if (ab) {
        ahead = Number(ab[1]);
        behind = Number(ab[2]);
      }
      continue;
    }
    // Changed-entry lines. Untracked ("?") and unmerged ("u") are always real
    // work; ignored ("!") never appears (we don't pass --ignored). For ordinary
    // ("1") / renamed ("2") entries the 3rd space-delimited token is the
    // submodule field <sub>: "N..." for a normal path, or "S<c><m><u>" for a
    // submodule where c=C means its gitlink moved to new commit(s) (pin-bump),
    // and m/u flag internal dirty/untracked with the recorded pin unchanged.
    // Paths (which may contain spaces) come after token 2, so counting by token
    // index is robust without -z.
    const type = line[0];
    if (type === "?") {
      changed++;
    } else if (type === "u") {
      changed++;
    } else if (type === "1" || type === "2") {
      const sub = line.split(" ")[2] ?? "N...";
      if (sub[0] === "S") {
        if (sub[1] === "C") pins++;
        else subDirty++;
      } else {
        changed++;
      }
    }
  }
  return { branch, dirty: changed > 0, changed, pins, subDirty, ahead, behind };
}

/** Most `git status` runs at the same time, over all repos. */
export const MAX_GITS = 2;
/** How often repos are checked for a reason to run git, while a client is connected. */
export const TICK_MS = 500;
/** Least time between two runs in a repo that is open or whose git files changed. */
export const SOON_MS = 1_000;
/** The open repo is looked at this often whatever happens, for edits made by hand. */
export const OPEN_MS = 2_000;
/** Least time between two runs in another repo whose agents are active. */
export const ACTIVE_MS = 5_000;
/** Any other repo that is listed. */
export const IDLE_MS = 30_000;
/** An agent the list has not asked about for this long no longer counts. */
const UNLISTED_MS = 15_000;
/** A repo nobody has asked about for this long is forgotten. */
export const FORGET_MS = 10 * 60_000;

/**
 * The small files to look at for a repo: at least one of them changes with every
 * commit, branch switch, reset, stage and fetch, and with a push of this branch.
 * Refs are in the common dir, which a worktree shares with its repo.
 */
const gitFiles = (repo: { gitDir: string; commonDir: string; upstream: string | null }) => [
  ...["HEAD", "index", "logs/HEAD", "FETCH_HEAD"].map((f) => path.join(repo.gitDir, f)),
  path.join(repo.commonDir, "packed-refs"),
  // `origin/main`, or `main` when the upstream is a local branch.
  ...(repo.upstream
    ? ["remotes", "heads"].map((kind) => path.join(repo.commonDir, "refs", kind, repo.upstream!))
    : []),
];

export type RunGit = (args: string[], cwd: string) => Promise<string | null>;

export const runGit: RunGit = (args, cwd) =>
  new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        // Without a lock on the index: this runs behind the user's back, so it must
        // not make their own `git` fail, nor leave a lock behind when killed. It
        // also keeps our runs from touching the files that trigger the next one.
        env: { ...ownEnv(), GIT_OPTIONAL_LOCKS: "0" },
        timeout: 10_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      // An error is: git missing, not a repo, or timed out.
      (err, stdout) => resolve(err ? null : stdout),
    );
  });

const mtimeOf = (file: string) =>
  stat(file).then(
    (s) => s.mtimeMs,
    () => null,
  );

/** Which version of each file is there; "" for none. */
const versionsOf = async (files: string[]) =>
  new Map(
    await Promise.all(
      files.map(
        async (f) =>
          [
            f,
            await stat(f).then(
              (s) => `${s.mtimeMs}:${s.size}:${s.ino}`,
              () => "",
            ),
          ] as const,
      ),
    ),
  );

/**
 * The repo a directory is in: its root and its real git dir, which for a worktree
 * or submodule is elsewhere (`.git` is then a file that names it). Read from disk,
 * without a git process.
 */
export async function findRepo(
  cwd: string,
): Promise<{ root: string; gitDir: string; commonDir: string } | null> {
  let dir = await realpath(cwd).catch(() => null);
  while (dir) {
    const dotGit = path.join(dir, ".git");
    const s = await stat(dotGit).catch(() => null);
    let gitDir: string | null = s?.isDirectory() ? dotGit : null;
    if (s?.isFile()) {
      const named = /^gitdir: (.+?)\r?\n?$/.exec(await readFile(dotGit, "utf8").catch(() => ""));
      if (named) gitDir = path.resolve(dir, named[1]!);
    }
    if (gitDir && (await mtimeOf(path.join(gitDir, "HEAD"))) !== null) {
      const common = await readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
      return { root: dir, gitDir, commonDir: path.resolve(gitDir, common.trim()) };
    }
    const up = path.dirname(dir);
    dir = up === dir ? null : up;
  }
  return null;
}

export interface ListedAgent {
  pid: number;
  /** The file its output goes to, and when that last grew, if known. */
  log?: string | null;
  outputAt?: number | null;
}

interface Repo {
  root: string;
  gitDir: string;
  commonDir: string;
  /** The current branch's upstream, as the last run named it. */
  upstream: string | null;
  val: GitInfo | null;
  startedAt: number;
  finishedAt: number;
  usedAt: number;
  /** Its git files as they were when the last run started. */
  versions: Map<string, string>;
  /** The git files changed since then. */
  touched: boolean;
  wanted: boolean;
  busy: boolean;
  checking: boolean;
  agents: Map<number, { log: string | null; outputAt: number; usedAt: number }>;
}

/**
 * Git status per repo for a list that is read about once a second.
 *
 * `ask` returns the last snapshot at once (null the first time) and never waits
 * for git. While a client is connected (`connect`), each listed repo is looked at
 * again:
 *
 * - about `SOON_MS` after its git files changed (a commit, a branch switch, a push);
 * - open in a console: about `SOON_MS` after its agents print something, and
 *   every `OPEN_MS` regardless;
 * - other repos: when their agents print something, at most every `ACTIVE_MS`;
 * - otherwise every `IDLE_MS`.
 *
 * At most `MAX_GITS` run at once, the open repo first and one per repo, so a big
 * fleet makes the snapshots later rather than the host slower. With no client
 * connected nothing runs, except the one look a lone `/api/ls` asks for.
 *
 * Deliberately no file watcher. A recursive one reports every write below the
 * repo, build output and dependencies included, although git ignores those; and
 * git replaces HEAD and index by renaming, which a watch on the file itself
 * loses. Looking at a few mtimes costs next to nothing and leaks nothing.
 *
 * Same rules as rs/src/serve/git_refresh.rs.
 */
export function createRepoGitStatus({
  isOpen,
  run = runGit,
  now = Date.now,
}: {
  isOpen: (pid: number) => boolean;
  run?: RunGit;
  now?: () => number;
}) {
  const repos = new Map<string, Repo>();
  // cwd -> its repo, null when it is in none, so that agents in the same repo (or
  // its subdirs) share one snapshot. `undefined` until it is looked up.
  const cwds = new Map<string, { repo?: Repo | null; foundAt: number; usedAt: number }>();
  let clients = 0;
  let running = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let sweptAt = now();

  const sweep = (t: number) => {
    if (t - sweptAt < 60_000) return;
    sweptAt = t;
    for (const map of [repos, cwds])
      for (const [key, e] of map) if (t - e.usedAt >= FORGET_MS) map.delete(key);
  };

  const open = (repo: Repo) => [...repo.agents.keys()].some(isOpen);

  const due = (repo: Repo, t: number): boolean => {
    const since = t - repo.finishedAt;
    if (since >= IDLE_MS) return true;
    if (repo.touched && since >= SOON_MS) return true;
    const active = [...repo.agents.values()].some((a) => a.outputAt > repo.startedAt);
    return open(repo)
      ? since >= OPEN_MS || (active && since >= SOON_MS)
      : active && since >= ACTIVE_MS;
  };

  const want = (repo: Repo) => {
    if (repo.busy || repo.wanted || !due(repo, now())) return;
    repo.wanted = true;
    pump();
  };

  const pump = () => {
    while (running < MAX_GITS) {
      const next = [...repos.values()]
        .filter((r) => r.wanted)
        .map((repo) => ({ repo, rank: open(repo) ? 0 : repo.touched ? 1 : 2 }))
        .sort((a, b) => a.rank - b.rank || a.repo.finishedAt - b.repo.finishedAt)[0]?.repo;
      if (!next) return;
      next.wanted = false;
      next.busy = true;
      running++;
      void refresh(next).finally(() => {
        next.busy = false;
        running--;
        pump();
      });
    }
  };

  const refresh = async (repo: Repo) => {
    repo.startedAt = now();
    repo.touched = false;
    repo.versions = await versionsOf(gitFiles(repo));
    const out = await run(["status", "--porcelain=v2", "--branch"], repo.root);
    if (out != null) {
      repo.val = parseGitStatus(out);
      repo.upstream = /^# branch\.upstream (.+)$/m.exec(out)?.[1] ?? null;
    }
    // A run that failed keeps the last good snapshot and waits its turn like any
    // other, unless the repo is gone (a worktree that was removed).
    else if ((await mtimeOf(path.join(repo.gitDir, "HEAD"))) === null) {
      repos.delete(repo.root);
      for (const [cwd, e] of cwds) if (e.repo === repo) cwds.delete(cwd);
    }
    repo.finishedAt = now();
  };

  const check = async (repo: Repo) => {
    if (repo.checking || repo.busy) return;
    repo.checking = true;
    try {
      const versions = await versionsOf(gitFiles(repo));
      if (repo.busy) return; // a run started meanwhile, and took newer versions
      for (const [file, version] of versions) {
        const before = repo.versions.get(file);
        // A file looked at for the first time (a new upstream) has not changed yet.
        if (before === undefined) repo.versions.set(file, version);
        else if (before !== version) repo.touched = true;
      }
      // The list is what usually says when agents printed something, but in some
      // servers it is slower than the open repo should be.
      if (open(repo))
        for (const a of repo.agents.values())
          if (a.log) a.outputAt = Math.max(a.outputAt, (await mtimeOf(a.log)) ?? 0);
    } finally {
      repo.checking = false;
    }
    if (clients > 0) want(repo);
  };

  const tick = () => {
    const t = now();
    for (const repo of repos.values()) {
      for (const [pid, a] of repo.agents) if (t - a.usedAt >= UNLISTED_MS) repo.agents.delete(pid);
      if (repo.agents.size > 0) void check(repo); // else: not listed any more
    }
  };

  const find = async (cwd: string, entry: { repo?: Repo | null; usedAt: number }) => {
    const found = await findRepo(cwd);
    if (!found) return void (entry.repo = null);
    let repo = repos.get(found.root);
    if (!repo) {
      const never = Number.NEGATIVE_INFINITY;
      repo = {
        ...found,
        val: null,
        startedAt: never,
        finishedAt: never,
        usedAt: entry.usedAt,
        upstream: null,
        versions: new Map(),
        touched: false,
        wanted: false,
        busy: false,
        checking: false,
        agents: new Map(),
      };
      repos.set(found.root, repo);
    }
    entry.repo = repo;
  };

  const note = (repo: Repo, agent: ListedAgent, t: number) => {
    repo.usedAt = t;
    const outputAt = Math.max(repo.agents.get(agent.pid)?.outputAt ?? 0, agent.outputAt ?? 0);
    repo.agents.set(agent.pid, { log: agent.log ?? null, outputAt, usedAt: t });
    want(repo);
  };

  return {
    /** The last known status of the repo a listed agent works in. */
    ask(cwd: string | null | undefined, agent: ListedAgent): GitInfo | null {
      if (!cwd) return null;
      const t = now();
      sweep(t);
      let entry = cwds.get(cwd);
      // A directory outside any repo may become one (`git init`).
      if (!entry || (entry.repo === null && t - entry.foundAt >= IDLE_MS)) {
        entry = { foundAt: t, usedAt: t };
        cwds.set(cwd, entry);
        const looked = entry;
        void find(cwd, looked).then(() => looked.repo && note(looked.repo, agent, t));
      }
      entry.usedAt = t;
      if (!entry.repo) return null;
      note(entry.repo, agent, t);
      return entry.repo.val;
    },

    /** A client watches the list from now until it calls the returned function. */
    connect(): () => void {
      clients++;
      timer ??= setInterval(tick, TICK_MS);
      let gone = false;
      return () => {
        if (gone) return;
        gone = true;
        if (--clients > 0) return;
        clearInterval(timer);
        timer = undefined;
        for (const repo of repos.values()) {
          repo.wanted = false;
          repo.agents.clear();
        }
      };
    },
  };
}
