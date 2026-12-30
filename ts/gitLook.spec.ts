import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitLook, inBoxClone } from "./gitLook.ts";
import { gitHead } from "./notifyDaemon.ts";
import { createRepoGitStatus, IDLE_MS } from "./repoGitStatus.ts";
import { runSubcommand } from "./subcommands.ts";

/** How often the box's records were read, and what happens once a path has been resolved. */
const disk = vi.hoisted(() => ({ read: 0, resolved: (_dir: string): void => {} }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    if (path.basename(String(args[0])) === "records") disk.read++;
    return fs.readdirSync(...args);
  };
  return { ...fs, readdirSync };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const realpath = async (dir: string) => {
    const found = await fs.realpath(dir);
    disk.resolved(dir);
    return found;
  };
  return { ...fs, realpath };
});

const STATUS = ["status", "--porcelain=v2", "--branch"];
/** Of a clone, only the branch is known. */
const unread = {
  dirty: null,
  changed: null,
  pins: null,
  subDirty: null,
  ahead: null,
  behind: null,
};
/** In a directory of its own, git goes by no settings but the test's. */
const PLAIN = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

describe.skipIf(process.platform === "win32")("what git is asked in an agent's directory", () => {
  let tmp: string;
  let ran: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: { ...process.env, ...PLAIN }, stdio: "pipe" });

  /** A repository at `dir` whose settings name a program for git to run. */
  function repository(dir: string, ...init: string[]): string {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "alpha", ...init);
    const program = path.join(tmp, "program");
    writeFileSync(program, `#!/bin/sh\necho > '${ran}'\n`, { mode: 0o755 });
    git(dir, "config", "core.fsmonitor", program);
    writeFileSync(path.join(dir, "file"), "");
    return dir;
  }
  /** What the box noted of a run, as ts/box/fork.ts does. */
  function record(run: object): void {
    const dir = path.join(tmp, "home", "box", "records");
    mkdirSync(dir, { recursive: true });
    const text = JSON.stringify({ id: "a", createdAt: "2026-01-01", sessions: [], ...run });
    writeFileSync(path.join(dir, `a-${Math.random()}.json`), text);
  }

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "ay-git-look-")));
    ran = path.join(tmp, "ran");
    vi.stubEnv("AGENT_YES_HOME", path.join(tmp, "home"));
    for (const [name, value] of Object.entries(PLAIN)) vi.stubEnv(name, value);
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    disk.resolved = () => {};
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("goes by the settings of the user's own checkout", async () => {
    const repo = repository(path.join(tmp, "repo"));
    expect(await gitLook(STATUS, repo)).toContain("# branch.head alpha\n");
    expect(existsSync(ran)).toBe(true);
    expect(await inBoxClone(repo)).toBeNull();
    // Also in a linked work tree of a repository that has none itself.
    const alice = ["-c", "user.name=alice", "-c", "user.email=alice@example.com"];
    git(repo, ...alice, "commit", "-q", "--allow-empty", "-m", "first");
    const bare = path.join(tmp, "repo.git");
    git(tmp, "clone", "-q", "--bare", repo, bare);
    const linked = path.join(tmp, "linked");
    git(bare, "worktree", "add", "-q", "-b", "beta", linked);
    expect(await gitLook(STATUS, linked)).toContain("# branch.head beta\n");
    expect(await gitLook(STATUS, tmp)).toBeNull();
    expect(await gitLook(STATUS, path.join(tmp, "gone"))).toBeNull();
  });

  it.each(["its name", "a link"])(
    "runs no git in a clone of `ay box` recorded by %s",
    async (by) => {
      const clone = repository(path.join(tmp, "clone"));
      mkdirSync(path.join(clone, "sub"));
      const link = path.join(tmp, "link");
      symlinkSync(clone, link);
      record({ clone: by === "a link" ? link : clone, branch: "ay/box/a" });
      record({ clone: path.join(tmp, "clo"), branch: "ay/box/b" });
      for (const dir of [clone, link]) {
        expect(await gitLook(STATUS, dir), dir).toBeNull();
        const sub = path.join(dir, "sub");
        expect(await gitLook(["rev-parse", "HEAD"], sub), sub).toBeNull();
        expect(await inBoxClone(sub), sub).toEqual({ ...unread, branch: "ay/box/a" });
      }
      // Its agent has put a link in the place of the directory that it was started in.
      symlinkSync(tmp, path.join(clone, "out"));
      expect(await inBoxClone(path.join(clone, "out"))).toMatchObject({ branch: "ay/box/a" });
      expect(existsSync(ran)).toBe(false);
    },
  );

  it("runs none where the repository of a clone is used from elsewhere", async () => {
    const clone = repository(path.join(tmp, "clone"));
    const alice = ["-c", "user.name=alice", "-c", "user.email=alice@example.com"];
    git(clone, ...alice, "commit", "-q", "--allow-empty", "-m", "first");
    const linked = path.join(tmp, "linked");
    git(clone, "worktree", "add", "-q", "-b", "beta", linked);
    mkdirSync(path.join(linked, "sub"));
    const [other, named] = [path.join(tmp, "other"), path.join(tmp, "named")];
    for (const dir of [other, named]) mkdirSync(dir);
    symlinkSync(path.join(clone, ".git"), path.join(other, ".git"));
    writeFileSync(path.join(named, ".git"), "gitdir: ../other/.git\n");
    rmSync(ran, { force: true });
    record({ clone, branch: "ay/box/a" });
    for (const dir of [linked, path.join(linked, "sub"), other, named]) {
      expect(await gitLook(STATUS, dir), dir).toBeNull();
      // Its branch is not the one of the clone.
      expect(await inBoxClone(dir), dir).toEqual({ ...unread, branch: null });
    }
    expect(existsSync(ran)).toBe(false);
  });

  it("runs it where it has looked, though a link leads elsewhere by then", async () => {
    const clone = repository(path.join(tmp, "clone"));
    record({ clone, branch: "ay/box/a" });
    const own = path.join(tmp, "own");
    git(tmp, "init", "-q", "-b", "beta", own);
    const link = path.join(tmp, "link");
    symlinkSync(own, link);
    disk.resolved = (dir) => {
      if (dir !== link) return;
      rmSync(link);
      symlinkSync(clone, link);
    };
    expect(await gitLook(STATUS, link)).toContain("# branch.head beta\n");
    expect(realpathSync(link)).toBe(clone);
    expect(existsSync(ran)).toBe(false);
  });

  it("reads the records when they have changed, once for all who ask in a moment", async () => {
    const [clone, other] = [path.join(tmp, "clone"), path.join(tmp, "other")];
    for (const dir of [clone, other]) mkdirSync(dir);
    const branch = async (dir: string) => (await inBoxClone(dir))?.branch;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    record({ mode: "rw" });
    record({ clone, branch: "ay/box/a", pruned: true });
    expect(await branch(clone)).toBeUndefined();

    vi.setSystemTime(start + 300);
    disk.read = 0;
    record({ clone, branch: "ay/box/b" });
    const asked = Array.from({ length: 50 }, () => branch(clone));
    expect(new Set(await Promise.all(asked))).toEqual(new Set(["ay/box/b"]));
    expect(disk.read).toBe(1);
    record({ clone: other, branch: "ay/box/c" });
    expect(await branch(other)).toBeUndefined();
    vi.setSystemTime(start + 600);
    expect(await branch(other)).toBe("ay/box/c");
    // The clock of the records may be a coarse one, until they are older.
    vi.setSystemTime(start + 5000);
    expect(await branch(other)).toBe("ay/box/c");
    expect(disk.read).toBe(3);
    vi.setSystemTime(start + 60_000);
    expect(await branch(other)).toBe("ay/box/c");
    expect(disk.read).toBe(3);
  });

  it("reads nothing but a small file where a repository can be named", async () => {
    const clone = repository(path.join(tmp, "clone"));
    record({ clone, branch: "ay/box/a" });
    const [pipe, endless, large] = ["pipe", "endless", "large"].map((name) => {
      const dir = path.join(tmp, name);
      mkdirSync(dir);
      return dir;
    }) as [string, string, string];
    execFileSync("mkfifo", [path.join(pipe, ".git")]);
    symlinkSync("/dev/zero", path.join(endless, ".git"));
    const named = `gitdir: ${path.join(clone, ".git")}\n`;
    writeFileSync(path.join(large, ".git"), named + "x".repeat(1 << 20));
    for (const dir of [pipe, endless]) {
      expect(await inBoxClone(dir), dir).toBeNull();
      expect(await gitLook(STATUS, dir), dir).toBeNull();
    }
    expect(await inBoxClone(large)).toEqual({ ...unread, branch: null });
  });

  it("gets a long answer whole", async () => {
    const repo = path.join(tmp, "repo");
    git(tmp, "init", "-q", repo);
    for (let i = 0; i < 6000; i++) writeFileSync(path.join(repo, `${i}${"x".repeat(200)}`), "");
    expect((await gitLook(STATUS, repo))?.match(/^\? /gm)).toHaveLength(6000);
  });

  it("does without the records that are none", async () => {
    const clone = repository(path.join(tmp, "clone"));
    for (const odd of [{ clone: 1 }, { clone: null }, { clone: [clone] }]) record(odd);
    for (const text of ["", "null", "[]", "{"])
      writeFileSync(path.join(tmp, "home", "box", "records", `b-${text.length}.json`), text);
    record({ clone, branch: 7 });
    expect(await inBoxClone(clone)).toEqual({ ...unread, branch: null });
    expect(await inBoxClone(tmp)).toBeNull();
  });

  it("ends a git that takes too long, and lets none lock the index", async () => {
    const bin = path.join(tmp, "bin");
    mkdirSync(bin);
    const said = path.join(tmp, "said");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ntrap '' TERM\necho $$ "$GIT_OPTIONAL_LOCKS" > '${said}'\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    expect(await gitLook(STATUS, tmp, 1500)).toBeNull();
    const [pid, locks] = readFileSync(said, "utf8").trim().split(" ");
    expect(locks).toBe("0");
    await expect.poll(() => existsSync(`/proc/${pid}/exe`)).toBe(false);
  });

  it("names the commit of a checkout to who waits for its agent, but not of a clone", async () => {
    const [repo, clone] = [path.join(tmp, "repo"), path.join(tmp, "clone")];
    const alice = ["-c", "user.name=alice", "-c", "user.email=alice@example.com"];
    for (const dir of [repo, clone])
      git(repository(dir), ...alice, "commit", "-q", "--allow-empty", "-m", "first");
    record({ clone, branch: "ay/box/a" });
    expect(await gitHead(repo)).toMatch(/^[0-9a-f]{7,}$/);
    expect(await gitHead(clone)).toBeNull();
  });

  it("takes no files of a project for a repository", async () => {
    const files = repository(path.join(tmp, "project", "sub"), "--bare");
    git(files, "config", "core.bare", "false");
    git(files, "config", "core.worktree", ".");
    expect(await gitLook(["rev-parse", "--show-toplevel"], files)).toBeNull();
    expect(await gitLook(STATUS, files)).toBeNull();
    expect(existsSync(ran)).toBe(false);
  });

  it("is what the console shows", async () => {
    const [repo, clone] = [path.join(tmp, "repo"), path.join(tmp, "clone")];
    git(tmp, "init", "-q", "-b", "beta", repo);
    repository(clone);
    record({ clone, branch: "ay/box/a" });
    let later = 0;
    const status = createRepoGitStatus({ isOpen: () => true, now: () => Date.now() + later });
    const ask = (dir: string, pid: number) => status.ask(dir, { pid });
    await expect.poll(() => ask(clone, 1)).toEqual({ ...unread, branch: "ay/box/a" });
    // Asked for later, so that a git for the clone would have run before this one.
    await expect.poll(() => ask(repo, 2)).toMatchObject({ branch: "beta", changed: 0 });
    // Known as a checkout, and by now the clone of a box.
    record({ clone: repository(repo), branch: "ay/box/b" });
    await expect.poll(() => inBoxClone(repo)).not.toBeNull();
    later = IDLE_MS;
    await expect.poll(() => ask(repo, 2)).toEqual({ ...unread, branch: "ay/box/b" });
    expect(existsSync(ran)).toBe(false);
  });

  it("is what `ay ls` shows", async () => {
    const clone = repository(path.join(tmp, "clone"));
    const files = repository(path.join(tmp, "project", "sub"), "--bare");
    git(files, "config", "core.bare", "false");
    git(files, "config", "core.worktree", ".");
    record({ clone, branch: "ay/box/a" });
    const agent = { cli: "claude", status: "active", started_at: Date.now(), exit_code: null };
    const rows = [
      { ...agent, pid: process.pid, cwd: clone },
      { ...agent, pid: process.ppid, cwd: files },
    ];
    writeFileSync(
      path.join(tmp, "home", "pids.jsonl"),
      rows.map((row) => JSON.stringify(row) + "\n").join(""),
    );
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out += text;
      return true;
    });
    expect(await runSubcommand(["bun", "ay", "ls"])).toBe(0);
    expect(out).toMatch(/clone.* ⎇ay\/box\/a *$/m);
    expect(out).toMatch(/project\/sub *$/m);
    expect(existsSync(ran)).toBe(false);
  });
});
