import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_MS,
  createRepoGitStatus,
  findRepo,
  FORGET_MS,
  IDLE_MS,
  MAX_GITS,
  OPEN_MS,
  parseGitStatus,
  runGit,
  type RunGit,
  SOON_MS,
  TICK_MS,
} from "./repoGitStatus.ts";

/** The file reads under way in the code under test. */
const reads = vi.hoisted(() => ({ pending: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const counted =
    (read: (...args: any[]) => Promise<unknown>) =>
    (...args: unknown[]) => {
      reads.pending++;
      return read(...args).finally(() => reads.pending--);
    };
  return {
    ...fs,
    stat: counted(fs.stat),
    readFile: counted(fs.readFile),
    realpath: counted(fs.realpath),
  };
});

let dir = "";
// `.native`, as only that spells out a short Windows name (`RUNNER~1`), like git does.
beforeEach(
  () => void (dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "repo-git-status-")))),
);
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe("createRepoGitStatus", () => {
  // Timers and the clock are fake; the few files it looks at are real.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] }));
  afterEach(() => void vi.useRealTimers());

  /** Let the file reads and git runs that are under way finish. */
  const settle = async () => {
    // Not a fixed time, which a busy host makes too short: until no file read is
    // left, and none follows from the last one.
    for (let quiet = 0; quiet < 5; quiet = reads.pending ? 0 : quiet + 1)
      await new Promise((r) => setImmediate(r));
  };

  /** Something that looks enough like a repo, in `<dir>/<name>`. */
  const fakeRepo = (name: string) => {
    const root = path.join(dir, name);
    mkdirSync(path.join(root, ".git", "logs"), { recursive: true });
    writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    return root;
  };

  function setup(names: string[]) {
    const roots = names.map(fakeRepo);
    const opened = new Set<number>();
    const runs: string[] = [];
    const s = { branch: "main", extra: "", fail: false, gate: null as Promise<void> | null };
    let now = 0;
    let peak = 0;
    const run: RunGit = async (_args, cwd) => {
      runs.push(path.basename(cwd));
      peak = Math.max(peak, ++now);
      await s.gate;
      now--;
      return s.fail ? null : `# branch.head ${s.branch}\n${s.extra}`;
    };
    const git = createRepoGitStatus({ run, isOpen: (pid) => opened.has(pid) });
    const outputAt = new Map<number, number>();
    /** What a list does: ask for every agent. Agent `i + 1` works in repo `i`. */
    const list = () =>
      roots.map((root, i) => git.ask(root, { pid: i + 1, outputAt: outputAt.get(i + 1) }));
    /** Let time pass, with the list read every second as the console's stream does. */
    const pass = async (ms: number, each: () => void = () => {}) => {
      for (let at = TICK_MS; at <= ms; at += TICK_MS) {
        vi.advanceTimersByTime(TICK_MS);
        each();
        if (at % 1000 === 0) list();
        await settle();
      }
    };
    /** Runs since the last call. */
    const taken = () => runs.splice(0);
    const print = (pid: number) => void outputAt.set(pid, Date.now());
    return { git, roots, opened, s, list, pass, taken, print, settle, peak: () => peak };
  }

  it("answers at once and fills in the snapshot behind the read", async () => {
    const t = setup(["alpha"]);
    expect(t.list()).toEqual([null]);
    await settle();
    expect(t.list()[0]?.branch).toBe("main");
    expect(t.taken()).toEqual(["alpha"]);
  });

  it("looks at an idle repo every 30 s, once for all its agents and clients", async () => {
    const t = setup(["alpha"]);
    mkdirSync(path.join(t.roots[0]!, "sub"));
    t.git.connect();
    t.git.connect();
    const others = () => {
      for (const pid of [7, 8, 9]) t.git.ask(path.join(t.roots[0]!, "sub"), { pid });
    };
    t.list();
    await settle();
    expect(t.taken()).toHaveLength(1);
    await t.pass(IDLE_MS - TICK_MS, others);
    expect(t.taken()).toEqual([]);
    await t.pass(TICK_MS);
    expect(t.taken()).toHaveLength(1);
  });

  it("looks at an active repo at most every 5 s", async () => {
    const t = setup(["alpha"]);
    t.git.connect();
    t.list();
    await settle();
    t.taken();
    await t.pass(ACTIVE_MS * 4, () => t.print(1));
    expect(t.taken()).toHaveLength(4);
    await t.pass(ACTIVE_MS * 2); // it went quiet: one last look, then none
    expect(t.taken().length).toBeLessThanOrEqual(1);
  });

  it("looks at the open repo every 2 s, and every second while its agent prints", async () => {
    const t = setup(["alpha", "beta"]);
    t.opened.add(1);
    t.git.connect();
    t.list();
    await settle();
    t.taken();
    await t.pass(OPEN_MS * 3);
    expect(t.taken()).toEqual(["alpha", "alpha", "alpha"]);
    await t.pass(SOON_MS * 4, () => t.print(1));
    expect(t.taken()).toEqual(["alpha", "alpha", "alpha", "alpha"]);
    t.opened.clear();
    await t.pass(OPEN_MS * 2);
    expect(t.taken().length).toBeLessThanOrEqual(1);
  });

  it("sees output of the open repo's agent in its log, between two reads of the list", async () => {
    const t = setup(["alpha"]);
    const log = path.join(dir, "1.log");
    t.opened.add(1);
    t.git.connect();
    t.git.ask(t.roots[0], { pid: 1, log });
    await settle();
    t.taken();
    writeFileSync(log, "x");
    utimesSync(log, new Date(), new Date(Date.now() + 1));
    vi.advanceTimersByTime(TICK_MS);
    await settle();
    expect(t.taken()).toEqual([]); // not within a second of the last one
    vi.advanceTimersByTime(TICK_MS);
    await settle();
    expect(t.taken()).toEqual(["alpha"]);
  });

  it.each(["HEAD", "index", "logs/HEAD", "FETCH_HEAD", "packed-refs", "refs/remotes/origin/main"])(
    "looks again within about a second when %s changes, and only once",
    async (file) => {
      const t = setup(["alpha"]);
      t.s.extra = "# branch.upstream origin/main\n";
      t.git.connect();
      t.list();
      await t.pass(3000);
      expect(t.taken()).toHaveLength(1); // learning the upstream is no change
      const full = path.join(t.roots[0]!, ".git", file);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, "changed\n");
      await t.pass(SOON_MS);
      expect(t.taken()).toHaveLength(1);
      await t.pass(5000);
      expect(t.taken()).toEqual([]);
    },
  );

  it("runs at most 2 at once over all repos, the open one first", async () => {
    const t = setup(["a", "b", "c", "d", "e", "f"]);
    let letGo = () => {};
    t.s.gate = new Promise<void>((r) => (letGo = r));
    t.opened.add(6);
    t.git.connect();
    t.list();
    await settle();
    expect(t.taken()).toHaveLength(MAX_GITS);
    await t.pass(3000);
    expect(t.taken()).toEqual([]); // both slots are taken, so everybody waits
    letGo();
    await settle();
    expect(t.taken()).toHaveLength(4);
    expect(t.peak()).toBe(MAX_GITS);

    // All are due again: "f" is not the oldest, but it is open.
    vi.advanceTimersByTime(IDLE_MS);
    t.list();
    await settle();
    expect(t.taken()).toHaveLength(6);
    t.opened.clear();
    t.opened.add(5);
    let next = () => {};
    t.s.gate = new Promise<void>((r) => (next = r));
    vi.advanceTimersByTime(IDLE_MS);
    t.list();
    await settle();
    const first = t.taken();
    next();
    await settle();
    expect([...first, ...t.taken()].indexOf("e")).toBeLessThan(4); // not after "c" and "d"
    expect(t.peak()).toBe(MAX_GITS);
  });

  it("runs nothing and keeps no timer once the last client is gone", async () => {
    const t = setup(["a", "b", "c", "d"]);
    let letGo = () => {};
    t.s.gate = new Promise<void>((r) => (letGo = r));
    const leave = [t.git.connect(), t.git.connect()];
    t.list();
    await settle();
    leave[0]!();
    leave[0]!(); // twice counts once
    expect(vi.getTimerCount()).toBe(1);
    leave[1]!();
    expect(vi.getTimerCount()).toBe(0);
    letGo();
    await settle();
    expect(t.taken()).toHaveLength(MAX_GITS); // the two under way; the queue is dropped
    vi.advanceTimersByTime(IDLE_MS * 3);
    await settle();
    expect(t.taken()).toEqual([]);
  });

  it("answers a lone list request with one look per repo and no more", async () => {
    const t = setup(["a", "b", "c", "d"]);
    t.list();
    await settle();
    expect(t.taken().sort()).toEqual(["a", "b", "c", "d"]);
    vi.advanceTimersByTime(IDLE_MS * 3);
    await settle();
    expect(t.taken()).toEqual([]);
  });

  it("leaves a repo alone when its agents are not listed any more", async () => {
    const t = setup(["alpha"]);
    t.git.connect();
    t.list();
    await settle();
    t.taken();
    for (let ms = 0; ms < IDLE_MS * 1.5; ms += TICK_MS) {
      vi.advanceTimersByTime(TICK_MS);
      await settle();
    }
    expect(t.taken()).toEqual([]);
  });

  it("forgets a repo nobody asked about", async () => {
    const t = setup(["alpha"]);
    t.list();
    await settle();
    expect(t.list()[0]?.branch).toBe("main");
    vi.advanceTimersByTime(FORGET_MS);
    expect(t.list()).toEqual([null]);
  });

  it("does not look for a client that left while the files were being read", async () => {
    const t = setup(["alpha"]);
    const leave = t.git.connect();
    t.list();
    await settle();
    t.taken();
    vi.advanceTimersByTime(IDLE_MS); // the ticks have begun to read the files
    leave();
    await settle();
    expect(t.taken()).toEqual([]);
  });

  it("does without the log of the open repo's agent when there is none yet", async () => {
    const t = setup(["alpha"]);
    t.opened.add(1);
    t.git.connect();
    t.git.ask(t.roots[0], { pid: 1, log: path.join(dir, "none.log") });
    await settle();
    t.taken();
    for (let ms = 0; ms < OPEN_MS; ms += TICK_MS) {
      vi.advanceTimersByTime(TICK_MS);
      await settle();
    }
    expect(t.taken()).toEqual(["alpha"]);
  });

  it("keeps the last snapshot when git fails, but not that of a repo that is gone", async () => {
    const t = setup(["alpha", "beta"]);
    t.git.connect();
    t.list();
    await settle();
    t.s.fail = true;
    await t.pass(IDLE_MS);
    expect(t.taken()).toHaveLength(4);
    expect(t.list()[0]?.branch).toBe("main");
    rmSync(t.roots[0]!, { recursive: true });
    await t.pass(2000);
    expect(t.list().map((g) => g?.branch)).toEqual([undefined, "main"]);
  });

  describe("in a clone of `ay box`", () => {
    beforeEach(() => void vi.stubEnv("AGENT_YES_HOME", path.join(dir, "home")));
    afterEach(() => void vi.unstubAllEnvs());
    const record = (run: object) => {
      const records = path.join(dir, "home", "box", "records");
      mkdirSync(records, { recursive: true });
      const text = JSON.stringify({ branch: "ay/box/a", ...run });
      writeFileSync(path.join(records, "new"), text);
      renameSync(path.join(records, "new"), path.join(records, "a.json"));
    };
    const known = {
      branch: "ay/box/a",
      dirty: null,
      changed: null,
      pins: null,
      subDirty: null,
      ahead: null,
      behind: null,
    };

    it("knows only the branch, and runs no git, until the clone is dropped", async () => {
      const t = setup(["alpha", "beta"]);
      const clone = t.roots[1]!;
      record({ clone });
      t.opened.add(2);
      t.git.connect();
      t.list();
      await settle();
      const shown = new Set<unknown>();
      await t.pass(IDLE_MS * 2.5, () => {
        t.print(2);
        shown.add(JSON.stringify(t.list()[1]));
      });
      expect([...shown]).toEqual([JSON.stringify(known)]);
      expect(new Set(t.taken())).toEqual(new Set(["alpha"]));
      // What the user puts there afterwards is a repo like any other.
      record({ clone, pruned: true });
      await t.pass(IDLE_MS);
      expect(t.list()[1]?.branch).toBe("main");
    });

    it("forgets the checkout that was there before", async () => {
      const t = setup(["alpha"]);
      t.git.connect();
      t.list();
      await settle();
      expect(t.list()[0]?.branch).toBe("main");
      record({ clone: t.roots[0] });
      t.s.fail = true; // which is what gitLook answers there
      await t.pass(IDLE_MS + 1000);
      expect(t.list()).toEqual([known]);
    });
  });

  it("is null outside a repo, until there is one", async () => {
    const t = setup([]);
    const bare = path.join(dir, "plain");
    mkdirSync(bare);
    const ask = () => t.git.ask(bare, { pid: 1 });
    expect(t.git.ask(null, { pid: 1 })).toBeNull();
    ask();
    await settle();
    expect(ask()).toBeNull();
    fakeRepo("plain");
    vi.advanceTimersByTime(IDLE_MS);
    ask();
    await settle();
    expect(ask()?.branch).toBe("main");
  });
});

describe("on a real repo", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
      cwd,
      stdio: "pipe",
    });
  /** A repo with one commit, and a worktree of it on branch `side`. */
  const repoAndWorktree = () => {
    const main = path.join(dir, "main");
    const side = path.join(dir, "side");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(path.join(main, ".gitignore"), "build/\n");
    writeFileSync(path.join(main, "tracked.txt"), "one\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
    git(main, "worktree", "add", "-q", "-b", "side", side);
    return { main, side };
  };

  it("finds the root and the real git dir, also of a worktree and from a subdir", async () => {
    const { main, side } = repoAndWorktree();
    const common = path.join(main, ".git");
    mkdirSync(path.join(side, "sub"));
    expect(await findRepo(main)).toEqual({ root: main, gitDir: common, commonDir: common });
    expect(await findRepo(path.join(side, "sub"))).toEqual({
      root: side,
      gitDir: path.join(common, "worktrees", "side"),
      commonDir: common,
    });
    expect(await findRepo(path.join(dir, "missing"))).toBeNull();
    // A `.git` that names no git dir is not a repo: the one around it counts.
    const odd = path.join(main, "odd");
    mkdirSync(odd);
    writeFileSync(path.join(odd, ".git"), "nothing\n");
    expect((await findRepo(odd))?.root).toBe(main);
    expect(await runGit(["status"], dir)).toBeNull();
  });

  it("does not write the index, which would set off the next look", async () => {
    const { main } = repoAndWorktree();
    const index = path.join(main, ".git", "index");
    const version = () => statSync(index).mtimeMs + ":" + statSync(index).ino;
    const before = version();
    // Same content, other mtime: a plain `git status` stores that in the index.
    utimesSync(path.join(main, "tracked.txt"), 1000, 1000);
    expect(await runGit(["status", "--porcelain=v2"], main)).toBe("");
    expect(version()).toBe(before);
    git(main, "status");
    expect(version()).not.toBe(before);
  });

  it("follows .gitignore, commits and switches", async () => {
    const { side } = repoAndWorktree();
    // Real git and files; only the waiting is made short, by a clock that runs fast.
    const t0 = Date.now();
    const status = createRepoGitStatus({
      isOpen: () => true,
      now: () => t0 + (Date.now() - t0) * 10,
    });
    const disconnect = status.connect();
    try {
      const ask = () => status.ask(side, { pid: 1 });
      const shows = (want: object) =>
        vi.waitFor(() => expect(ask()).toMatchObject(want), { timeout: 10_000, interval: 50 });
      await shows({ branch: "side", dirty: false });
      mkdirSync(path.join(side, "build"));
      writeFileSync(path.join(side, "build", "out.js"), "x");
      appendFileSync(path.join(side, "tracked.txt"), "two\n");
      await shows({ dirty: true, changed: 1 }); // not build/
      writeFileSync(path.join(side, "new.txt"), "x");
      await shows({ changed: 2 });
      writeFileSync(path.join(side, ".gitignore"), "\n"); // build/ is not ignored any more
      await shows({ changed: 4 });
      git(side, "add", ".");
      git(side, "commit", "-q", "-m", "all");
      await shows({ changed: 0, dirty: false });
      git(side, "switch", "-q", "-c", "next");
      await shows({ branch: "next" });
    } finally {
      disconnect();
    }
  }, 60_000);
});

describe("parseGitStatus", () => {
  it("splits file changes from submodule pins and submodule dirt", () => {
    const out = [
      "# branch.oid 1111",
      "# branch.head feature",
      "# branch.upstream origin/feature",
      "# branch.ab +2 -3",
      "1 .M N... 100644 100644 100644 1111 1111 a file.txt",
      "2 R. N... 100644 100644 100644 1111 1111 R100 b.txt\tc.txt",
      "u UU N... 100644 100644 100644 100644 1111 1111 1111 d.txt",
      "? e.txt",
      "1 .M SC.. 160000 160000 160000 1111 1111 sub/one",
      "1 .M S.M. 160000 160000 160000 1111 1111 sub/two",
      "",
    ].join("\n");
    expect(parseGitStatus(out)).toEqual({
      branch: "feature",
      dirty: true,
      changed: 4,
      pins: 1,
      subDirty: 1,
      ahead: 2,
      behind: 3,
    });
  });

  it("has no branch when detached", () => {
    expect(parseGitStatus("# branch.head (detached)\n")).toMatchObject({
      branch: null,
      dirty: false,
    });
  });
});
