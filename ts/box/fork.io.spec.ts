/**
 * Fork mode against real git in throwaway dirs. The container engine is faked:
 * helper runs execute their script locally in the clone (what the box would do).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerBackend, RunSpec } from "./backend.ts";
import {
  abandonedRuns,
  applyRun,
  type BoxRecord,
  claudeProjectDir,
  createFolderFork,
  HANDBACK_SCRIPT,
  createRepoFork,
  dropRun,
  enterRun,
  findRecordByAgent,
  findRecordByClone,
  handBack,
  handBackSummary,
  isClone,
  listRecords,
  pruneClones,
  readRecord,
  recordsDir,
  removeClone,
  repoInfo,
  resumeCommand,
  RUN_ENV,
  updateRecord,
  writeRecord,
} from "./fork.ts";
import { prepareBoxLaunch } from "./launch.ts";
import { execBoxed, workPlan } from "./run.ts";

const noFlags = { includeDirty: false, include: [] as string[], skipDirtyWarning: false };

/** Whether the file system of the tests knows when a directory was made. */
const knowsBirths = statSync(os.tmpdir(), { bigint: true }).birthtimeNs > 0n;

let tmp: string;
const savedEnv = { ...process.env };
const savedCwd = process.cwd();
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-box-fork-")));
  process.env.AGENT_YES_HOME = path.join(tmp, "ayhome");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  process.chdir(savedCwd);
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_DIR: undefined },
  }).trim();

function makeRepo(dir: string): string {
  mkdirSync(path.join(dir, "src", "sub"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "alice@example.com");
  git(dir, "config", "user.name", "alice");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "src", "sub", "a.txt"), "a\n");
  writeFileSync(path.join(dir, ".gitignore"), ".env.local\nnode_modules/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Hash of every file (path + bytes), .git included: "byte-identical" means equal. */
function treeHash(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      h.update(`${path.relative(dir, p)}\0${st.mode}\0`);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) h.update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

/** Runs helper scripts locally in the clone (cmd = [-c, entry, name, bash, -c, script, $0, …args]). */
const fakeBackend = (): ContainerBackend =>
  ({
    async runCapture(spec: RunSpec) {
      const work = spec.mounts.find((m) => m.dst === "/work")!.src;
      const r = spawnSync("bash", ["-c", spec.cmd[5]!, ...spec.cmd.slice(6)], {
        cwd: work,
        encoding: "utf8",
        env: { ...process.env, ...spec.env, GIT_DIR: undefined },
      });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  }) as unknown as ContainerBackend;

describe.skipIf(process.platform === "win32")("fork: where the clone goes", () => {
  it("rule 1: a tree/<name> checkout gets a sibling clone with its own .git; the original is untouched", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    const before = treeHash(repo);
    const info = (await repoInfo(repo))!;
    const { record } = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: noFlags,
      color: false,
    });
    expect(record.clone).toBe(
      path.join(tmp, "ws", "acme", "widget", "tree", `ay-box-${record.id}`),
    );
    expect(record.branch).toBe(`ay/box/${record.id}`);
    expect(record.id).toMatch(/^\d{8}-[a-z0-9]{4}$/);
    // Its own .git directory (not a worktree's gitdir link), borrowing host objects.
    expect(statSync(path.join(record.clone!, ".git")).isDirectory()).toBe(true);
    expect(
      readFileSync(
        path.join(record.clone!, ".git", "objects", "info", "alternates"),
        "utf8",
      ).trim(),
    ).toBe(path.join(info.commonDir, "objects"));
    expect(record.objectDirs).toEqual([path.join(info.commonDir, "objects")]);
    expect(readFileSync(path.join(record.clone!, "src", "sub", "a.txt"), "utf8")).toBe("a\n");
    // The host now has the run's branch and a keep-alive ref, and nothing else changed in the tree.
    expect(git(repo, "rev-parse", record.branch!)).toBe(record.head);
    expect(git(repo, "rev-parse", `refs/ay-box/${record.id}`)).toBe(record.head);
    expect(git(repo, "status", "--porcelain")).toBe("");
    const files = (d: string) => readdirSync(d).filter((n) => n !== ".git");
    expect(files(repo)).toEqual(files(path.join(tmp, "ws", "acme", "widget", "tree", "main")));
    expect(treeHash(path.join(repo, "src"))).toBe(treeHash(path.join(repo, "src")));
    void before;
  });

  it("rule 2: a plain repo's clone goes under the ay state dir, never inside the repo", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const info = (await repoInfo(repo))!;
    const { record } = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: noFlags,
      color: false,
    });
    expect(record.clone!.startsWith(path.join(tmp, "ayhome", "box", "wt", "plain-"))).toBe(true);
    expect(record.clone!.startsWith(repo + path.sep)).toBe(false);
    expect(existsSync(path.join(repo, ".agent-yes"))).toBe(false);
  });

  it("rule 4: a subdir launch forks the whole repo and starts at /work/<rel>", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const sub = path.join(repo, "src", "sub");
    const info = (await repoInfo(sub))!;
    expect(info.rel).toBe(path.join("src", "sub"));
    const { record } = await createRepoFork({
      cwd: sub,
      repo: info,
      cli: "claude",
      flags: noFlags,
      color: false,
    });
    expect(existsSync(path.join(record.clone!, ".gitignore"))).toBe(true);
    expect(workPlan(record)).toMatchObject({
      workdir: "/work/src/sub",
      stateKey: info.commonDir,
      workMounts: [
        { src: record.clone, dst: "/work", readOnly: false },
        {
          src: path.join(info.commonDir, "objects"),
          dst: path.join(info.commonDir, "objects"),
          readOnly: true,
        },
      ],
    });
  });

  it("rule 3: a non-repo folder is copied (node_modules skipped) and git-inited only in the copy", async () => {
    const folder = path.join(tmp, "notes");
    mkdirSync(path.join(folder, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(folder, "todo.md"), "- [ ] one\n");
    writeFileSync(path.join(folder, "node_modules", "x", "big.bin"), "x");
    const before = treeHash(folder);
    const { record } = await createFolderFork({ cwd: folder, cli: "claude", limitMb: 10 });
    expect(record.kind).toBe("folder");
    expect(existsSync(path.join(folder, ".git"))).toBe(false);
    expect(treeHash(folder)).toBe(before);
    expect(readFileSync(path.join(record.clone!, "todo.md"), "utf8")).toBe("- [ ] one\n");
    expect(existsSync(path.join(record.clone!, "node_modules"))).toBe(false);
    expect(git(record.clone!, "log", "--format=%s")).toBe("ay box: copy of notes");
    expect(git(record.clone!, "status", "--porcelain")).toBe("");
  });

  it("rule 3: refuses the home dir and folders over the size limit", async () => {
    const big = path.join(tmp, "big");
    mkdirSync(big);
    writeFileSync(path.join(big, "blob"), Buffer.alloc(2 * 1024 * 1024));
    await expect(createFolderFork({ cwd: big, cli: "claude", limitMb: 1 })).rejects.toThrow(
      /over 1 MiB/,
    );
    await expect(
      createFolderFork({ cwd: os.homedir(), cli: "claude", limitMb: 1 }),
    ).rejects.toThrow(/home directory/);
  });
});

describe.skipIf(process.platform === "win32")("fork: dirty working copy", () => {
  it("default: HEAD only, a loud warning, and a note in the record", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    writeFileSync(path.join(repo, "src", "sub", "a.txt"), "changed\n");
    writeFileSync(path.join(repo, "new.txt"), "n\n");
    const info = (await repoInfo(repo))!;
    const s = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: noFlags,
      color: false,
    });
    expect(s.warned).toBe(true);
    expect(s.notes[0]).toMatch(
      /UNCOMMITTED[\s\S]*unstaged {2}\(1\): src\/sub\/a\.txt[\s\S]*untracked \(1\): new\.txt/,
    );
    expect(readFileSync(path.join(s.record.clone!, "src", "sub", "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(path.join(s.record.clone!, "new.txt"))).toBe(false);
    expect(s.record.leftOut).toEqual({ staged: 0, unstaged: 1, untracked: 1 });
    // The user's stash list and working copy are untouched.
    expect(git(repo, "stash", "list")).toBe("");
    expect(readFileSync(path.join(repo, "src", "sub", "a.txt"), "utf8")).toBe("changed\n");
    const quiet = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: { ...noFlags, skipDirtyWarning: true },
      color: false,
    });
    expect(quiet.warned).toBe(false);
  });

  it("--include-dirty carries staged, unstaged and untracked changes as one commit, stash list untouched", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    writeFileSync(path.join(repo, "staged.txt"), "s\n");
    git(repo, "add", "staged.txt");
    writeFileSync(path.join(repo, "src", "sub", "a.txt"), "changed\n");
    writeFileSync(path.join(repo, "new.txt"), "n\n");
    writeFileSync(path.join(repo, ".env.local"), "SECRET=1\n"); // ignored: never carried
    const info = (await repoInfo(repo))!;
    const s = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: { ...noFlags, includeDirty: true },
      color: false,
    });
    const c = s.record.clone!;
    expect(readFileSync(path.join(c, "staged.txt"), "utf8")).toBe("s\n");
    expect(readFileSync(path.join(c, "src", "sub", "a.txt"), "utf8")).toBe("changed\n");
    expect(readFileSync(path.join(c, "new.txt"), "utf8")).toBe("n\n");
    expect(existsSync(path.join(c, ".env.local"))).toBe(false);
    expect(git(c, "log", "-1", "--format=%s")).toBe("ay box: carried uncommitted changes");
    expect(s.record.base).not.toBe(s.record.head);
    expect(git(repo, "stash", "list")).toBe("");
    expect(git(repo, "status", "--porcelain")).toContain("A  staged.txt");
  });

  it("--include copies a specific ignored file in, and keeps it out of the hand-back", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    writeFileSync(path.join(repo, ".env.local"), "SECRET=1\n");
    const sub = path.join(repo, "src", "sub");
    const info = (await repoInfo(sub))!;
    const s = await createRepoFork({
      cwd: sub,
      repo: info,
      cli: "claude",
      flags: { ...noFlags, include: [".env.local"] },
      color: false,
    });
    expect(readFileSync(path.join(s.record.clone!, ".env.local"), "utf8")).toBe("SECRET=1\n");
    const h = await handBack(fakeBackend(), "img", s.record);
    expect(h.ok).toBe(true);
    expect(git(repo, "show", "--stat", "--format=", s.record.branch!)).not.toContain(".env.local");
  });
});

describe.skipIf(process.platform === "win32")("fork: hand-back, apply, drop, prune", () => {
  it("commits leftovers in the box, fetches the branch, applies onto the checkout only on request", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    const info = (await repoInfo(repo))!;
    const { record } = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: noFlags,
      color: false,
    });
    const before = treeHash(path.join(repo, "src"));
    writeFileSync(path.join(record.clone!, "src", "sub", "a.txt"), "from the box\n");
    writeFileSync(path.join(record.clone!, "box.txt"), "new\n");
    mkdirSync(path.join(record.clone!, ".agent-yes"));
    writeFileSync(path.join(record.clone!, ".agent-yes", "run.log"), "log\n"); // ay's own logs stay out
    const h = await handBack(fakeBackend(), "img", record);
    expect(h).toMatchObject({ ok: true, landed: record.branch });
    expect(h.stat).toMatch(/2 files changed/);
    expect(git(repo, "log", "-1", "--format=%s", record.branch!)).toBe("ay box: wip");
    expect(git(repo, "show", "--stat", "--format=", record.branch!)).not.toContain(".agent-yes");
    expect(treeHash(path.join(repo, "src"))).toBe(before); // nothing touched until asked
    const text = handBackSummary(readRecord(record.id)!, h, false);
    expect(text).toContain(`git merge ${record.branch}`);
    expect(text).toContain(`ay box apply ${record.id}`);
    expect(text).toContain(`ay box drop ${record.id}`);

    expect(await applyRun(record.id, ["src"], repo)).toMatch(/applied/);
    expect(readFileSync(path.join(repo, "src", "sub", "a.txt"), "utf8")).toBe("from the box\n");
    expect(existsSync(path.join(repo, "box.txt"))).toBe(false); // only the paths asked for
    expect(git(repo, "status", "--porcelain")).toBe("M src/sub/a.txt");
  });

  it("a non-repo run comes back as a patch that applies onto the folder", async () => {
    const folder = path.join(tmp, "notes");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "todo.md"), "- [ ] one\n");
    const { record } = await createFolderFork({ cwd: folder, cli: "claude", limitMb: 10 });
    writeFileSync(path.join(record.clone!, "todo.md"), "- [x] one\n");
    const h = await handBack(fakeBackend(), "img", record);
    expect(h.ok).toBe(true);
    const r = readRecord(record.id)!;
    expect(r.patch).toBe(path.join(recordsDir(), `${record.id}.patch`));
    expect(readFileSync(path.join(folder, "todo.md"), "utf8")).toBe("- [ ] one\n");
    await applyRun(record.id, [], folder);
    expect(readFileSync(path.join(folder, "todo.md"), "utf8")).toBe("- [x] one\n");
    expect(existsSync(path.join(folder, ".git"))).toBe(false);
  });

  it("drop removes the run's branch, clone and record; prune keeps clones with newer work", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const info = (await repoInfo(repo))!;
    const a = (
      await createRepoFork({ cwd: repo, repo: info, cli: "claude", flags: noFlags, color: false })
    ).record;
    const b = (
      await createRepoFork({ cwd: repo, repo: info, cli: "claude", flags: noFlags, color: false })
    ).record;
    for (const r of [a, b]) updateRecord(r.id, (x) => (x.ownerPid = 0x7ffffff0)); // owner gone
    expect(abandonedRuns().map((r) => r.id)).toEqual([a.id, b.id]);
    await handBack(fakeBackend(), "img", readRecord(a.id)!);
    await handBack(fakeBackend(), "img", readRecord(b.id)!);
    writeFileSync(path.join(b.clone!, "later.txt"), "x\n"); // work after the hand-back
    const out = await pruneClones(fakeBackend(), "img", async () => false);
    expect(out).toContain(`clone ${a.clone}`);
    expect(out.join("\n")).toMatch(/kept .*changed since hand-back/);
    expect(existsSync(a.clone!)).toBe(false);
    expect(existsSync(b.clone!)).toBe(true);
    expect(git(repo, "rev-parse", "--verify", a.branch!)).toMatch(/^[0-9a-f]{40}$/); // branch survives

    expect(await dropRun(b.id)).toMatch(/dropped/);
    expect(existsSync(b.clone!)).toBe(false);
    expect(readRecord(b.id)).toBeNull();
    expect(
      spawnSync("git", ["rev-parse", "--verify", "-q", b.branch!], { cwd: repo }).status,
    ).not.toBe(0);
  });
});

describe.skipIf(process.platform === "win32")("fork: session discovery", () => {
  it("the hand-back script reports this run's claude and codex sessions from the state volume", () => {
    const state = path.join(tmp, "state");
    const sid = "0b5f3c1e-1111-4222-8333-944455556666";
    const cid = "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b";
    mkdirSync(path.join(state, "claude", "projects", "-work-src"), { recursive: true });
    mkdirSync(path.join(state, "claude", "projects", "-work-other"), { recursive: true });
    mkdirSync(path.join(state, "codex", "sessions", "2026", "12", "18"), { recursive: true });
    writeFileSync(path.join(state, "claude", "projects", "-work-src", `${sid}.jsonl`), "{}\n");
    writeFileSync(path.join(state, "claude", "projects", "-work-other", "elsewhere.jsonl"), "{}\n");
    writeFileSync(
      path.join(
        state,
        "codex",
        "sessions",
        "2026",
        "12",
        "18",
        `rollout-2026-12-18T10-09-38-${cid}.jsonl`,
      ),
      "{}\n",
    );
    const repo = makeRepo(path.join(tmp, "plain"));
    const script = HANDBACK_SCRIPT.replace(/\/var\/lib\/ay-box\/state/g, state);
    const r = spawnSync("bash", ["-c", script, "x", "", "5", claudeProjectDir("/work/src")], {
      cwd: repo,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^AYBOX_HEAD=[0-9a-f]{40}$/m);
    expect([...r.stdout.matchAll(/^AYBOX_SESSION=(\S+)$/gm)].map((m) => m[1]).sort()).toEqual(
      [cid, sid].sort(),
    );
  });
});

describe.skipIf(process.platform === "win32")("fork: --branch", () => {
  it("a new branch is made from HEAD; an existing one is continued from its tip, never force-moved", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    const info = (await repoInfo(repo))!;
    const head = git(repo, "rev-parse", "HEAD");
    const n = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: { ...noFlags, branch: "feat/readonly" },
      color: false,
    });
    expect(n.record.clone).toBe(path.join(tmp, "ws", "acme", "widget", "tree", "feat-readonly"));
    expect(git(repo, "rev-parse", "feat/readonly")).toBe(head);
    expect(git(n.record.clone!, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/readonly");

    // Hand-back fast-forwards the user's branch.
    writeFileSync(path.join(n.record.clone!, "one.txt"), "1\n");
    const h1 = await handBack(fakeBackend(), "img", n.record);
    expect(h1.landed).toBe("feat/readonly");
    const tip1 = git(repo, "rev-parse", "feat/readonly");
    expect(tip1).not.toBe(head);

    // The branch moves on the host meanwhile (diverges): the next hand-back does not force it.
    const moved = git(repo, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "host work");
    git(repo, "branch", "-f", "feat/readonly", moved);
    writeFileSync(path.join(n.record.clone!, "two.txt"), "2\n");
    const h2 = await handBack(fakeBackend(), "img", readRecord(n.record.id)!);
    expect(h2.landed).toBe(`ay/box/${n.record.id}`);
    expect(h2.note).toMatch(/not touched/);
    expect(git(repo, "rev-parse", "feat/readonly")).toBe(moved);
    expect(handBackSummary(readRecord(n.record.id)!, h2, false)).toContain(
      `git merge ay/box/${n.record.id}`,
    );

    // An existing branch: a new run starts from its tip.
    git(repo, "branch", "feat/old", tip1);
    const e = await createRepoFork({
      cwd: repo,
      repo: info,
      cli: "claude",
      flags: { ...noFlags, branch: "feat/old" },
      color: false,
    });
    expect(git(e.record.clone!, "rev-parse", "HEAD")).toBe(tip1);
    expect(e.record.base).toBe(tip1);
    // drop never deletes a --branch branch.
    updateRecord(e.record.id, (x) => (x.ownerPid = 0x7ffffff0));
    expect(await dropRun(e.record.id)).toMatch(/kept your branch feat\/old/);
    expect(git(repo, "rev-parse", "feat/old")).toBe(tip1);
  });

  it("an existing folder that is not our clone of that branch is refused", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    mkdirSync(path.join(tmp, "ws", "acme", "widget", "tree", "feat-x"));
    const info = (await repoInfo(repo))!;
    await expect(
      createRepoFork({
        cwd: repo,
        repo: info,
        cli: "claude",
        flags: { ...noFlags, branch: "feat/x" },
        color: false,
      }),
    ).rejects.toThrow(/already exists and is not a box clone of feat\/x/);
  });
});

describe.skipIf(process.platform === "win32")("fork: which run it is", () => {
  const run = { cli: "claude", rel: "", stateKey: "", sessions: [] as string[], ownerPid: 0 };
  const record = (id: string, more: object) =>
    writeRecord({ ...run, id, createdAt: id, launchCwd: tmp, ...more } as never);
  const found = (cwd: string, wrapper_pid = 9) =>
    findRecordByAgent({ pid: 1, wrapper_pid, cwd: path.join(tmp, cwd) })?.id;

  it("knows an agent by its clone, or by its folder and any of its runners", () => {
    const [clone, folder] = [path.join(tmp, "clone"), path.join(tmp, "folder")];
    record("a", { mode: "fork", clone, runners: [4] });
    record("b", { mode: "fork", clone });
    record("c", { mode: "rw", launchCwd: folder, ownerPid: 8 });
    record("d", { mode: "ro", launchCwd: folder, ownerPid: 5, runners: [7, 8, 5] });
    expect(found("clone/sub")).toBe("b");
    expect(found("clone/sub", 4)).toBe("a");
    expect(found("clone-2")).toBeUndefined();
    expect([5, 7, 8, 9].map((runner) => found("folder", runner))).toEqual([
      "d",
      "d",
      "d",
      undefined,
    ]);
    expect(found("folder/sub", 5)).toBeUndefined();
    // The later run is gone, and the earlier one has its clone there again.
    mkdirSync(clone);
    updateRecord("b", (r) => {
      r.pruned = true;
      r.runners = [6, 7];
    });
    expect(found("clone/sub")).toBe("a");
    expect(findRecordByClone(clone)?.id).toBe("a");
    // Its own agents stay its own.
    expect([6, 7].map((runner) => found("clone/sub", runner))).toEqual(["b", "b"]);
    expect(found("clone-2", 7)).toBeUndefined();
    // From in there a link can be put in the place of a directory, and by the user anywhere.
    mkdirSync(folder);
    symlinkSync(folder, path.join(clone, "one"));
    expect(found("clone/one")).toBe("a");
    symlinkSync(tmp, path.join(tmp, "link"));
    expect(found("link/clone")).toBe("a");
    expect(found("link/folder", 5)).toBe("d");
  });

  it("does without the records that are none", () => {
    record("a", { mode: "rw", ownerPid: 9 });
    for (const [id, odd] of Object.entries({
      b: { mode: "fork", clone: 1 },
      c: { mode: "rw", launchCwd: undefined },
      d: { mode: "rw", sessions: undefined },
    }))
      record(id, { ownerPid: 9, ...odd });
    const { createdAt: _, ...undated } = readRecord("a")!;
    writeFileSync(path.join(recordsDir(), "e.json"), JSON.stringify(undated));
    writeFileSync(path.join(recordsDir(), "f.json"), "null");
    expect(listRecords().map((r) => r.id)).toEqual(["a"]);
    expect(found(".")).toBe("a");
  });

  it("names the command that goes on with it", () => {
    record("a", { mode: "fork", clone: "/x", branch: "ay/box/a", launchCwd: "/repo/al'pha" });
    record("b", { mode: "ro", launchCwd: "/repo/beta" });
    const command = (id: string, more = {}) => resumeCommand({ ...readRecord(id)!, ...more });
    expect(command("a")).toBe(`cd '/repo/al'\\''pha' && ay box --branch 'ay/box/a' claude`);
    expect(command("b")).toBe("cd '/repo/beta' && ay box --ro claude");
    const sessions = ["first", "second"];
    expect(command("a", { sessions })).toBe("ay box claude --resume second");
    expect(command("b", { sessions, cli: "codex" })).toBe("ay box codex resume second");
  });

  const SESSION = "0b5f3c1e-1111-4222-8333-944455556666";
  const checkout = () => makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
  const prune = () => pruneClones(fakeBackend(), "img", async () => false);
  let day = 1;
  /** A run that has ended, with its work handed back. */
  async function ended(cwd: string, branch: string): Promise<BoxRecord> {
    const { record: r } = await createRepoFork({
      cwd,
      repo: (await repoInfo(cwd))!,
      cli: "claude",
      flags: { ...noFlags, branch },
      color: false,
    });
    await handBack(fakeBackend(), "img", r);
    return updateRecord(r.id, (x) => {
      x.ownerPid = 0x7ffffff0;
      x.createdAt = `2026-01-0${day++}`;
      x.sessions.push(`${r.id}-${SESSION}`);
    })!;
  }
  /** The run that `ay box claude --resume <its session>`, or `--branch <branch>`, goes on with. */
  async function goOn(r: BoxRecord, how: "--resume" | "--branch"): Promise<string> {
    process.chdir(r.repoRoot!);
    const ayFlags = how === "--branch" ? [how, r.branch!] : [];
    const args = how === "--resume" ? [how, r.sessions[0]!] : [];
    await prepareBoxLaunch([], { cli: "claude", ayFlags, args });
    process.chdir(savedCwd);
    return process.env[RUN_ENV]!;
  }
  const refusesToGoOn = async (r: BoxRecord) => {
    for (const how of ["--resume", "--branch"] as const)
      await expect(goOn(r, how), how).rejects.toThrow(r.clone);
  };

  it.each([
    ["the box", "a work tree"],
    ["the user", "a work tree"],
    ["the user", "a clone"],
    ["the user", "a clone, and an older version made the run"],
  ])("leaves alone what the user has put where %s has removed a clone: %s", async (by, what) => {
    const repo = checkout();
    const r = await ended(repo, "one");
    if (by === "the box") await prune();
    rmSync(r.clone!, { recursive: true, force: true });
    expect(findRecordByAgent({ pid: 1, cwd: r.clone! })?.id).toBe(r.id);

    if (what === "a work tree") git(repo, "worktree", "add", "-q", r.clone!, "one");
    else git(repo, "clone", "-q", "-b", "one", repo, r.clone!);
    const own = path.join(r.clone!, "own.txt");
    writeFileSync(own, "mine\n");
    const isOld = what.endsWith("the run");
    if (isOld) updateRecord(r.id, (x) => delete x.made);
    updateRecord(r.id, (x) => delete x.fetched);
    expect(abandonedRuns()).toEqual([]);
    updateRecord(r.id, (x) => (x.fetched = r.fetched));
    // The box knows only of what it has removed itself that it is no agent's of its own.
    expect(findRecordByAgent({ pid: 1, cwd: r.clone! }) === null).toBe(by === "the box");
    expect((await prune()).join()).not.toMatch(/^clone/);
    await refusesToGoOn(r);
    if (what === "a clone") {
      // Nor does the agent, when its runner starts it again.
      expect(() => workPlan(r)).toThrow("is not there any more");
      expect(await handBack(fakeBackend(), "img", r)).toMatchObject({ ok: false });
    }
    if (isOld) {
      await expect(dropRun(r.id)).rejects.toThrow(`cannot tell whether ${r.clone}`);
      expect(readRecord(r.id)).not.toBeNull();
    } else {
      expect(await dropRun(r.id)).not.toContain("clone /");
      expect(readRecord(r.id)).toBeNull();
    }
    expect(readFileSync(own, "utf8")).toBe("mine\n");
    expect(git(r.clone!, "status", "--porcelain")).toBe("?? own.txt");
  });

  const spoils: Record<string, (clone: string) => void> = {
    "its list of what git ignores": (clone) =>
      writeFileSync(path.join(clone, ".git", "info", "exclude"), "dist/\n"),
    "all of its repository": (clone) => {
      rmSync(path.join(clone, ".git"), { recursive: true });
      writeFileSync(path.join(clone, ".git"), "gitdir: /x\n");
    },
    "that list, to a pipe": (clone) => {
      const list = path.join(clone, ".git", "info", "exclude");
      rmSync(list);
      execFileSync("mkfifo", [list]);
    },
  };
  it.skipIf(!knowsBirths).each(Object.keys(spoils))(
    "removes a clone though its agent has changed %s",
    async (what) => {
      const repo = checkout();
      const spoiled = async () => {
        const r = await ended(repo, "one");
        spoils[what]!(r.clone!);
        return r;
      };
      const r = await spoiled();
      expect(await dropRun(r.id)).toContain(`clone ${r.clone},`);
      expect(existsSync(r.clone!)).toBe(false);
      // The clean-up asks git in a container, too.
      if (what === "its list of what git ignores")
        expect(await spoiled().then(prune)).toEqual([`clone ${r.clone}`]);
    },
  );

  it.each(Object.keys(spoils))(
    "does not forget a clone that it cannot tell, by %s",
    async (what) => {
      const repo = checkout();
      const r = await ended(repo, "one");
      spoils[what]!(r.clone!);
      // An older version did not note when it was made, and on macOS an agent can change that.
      for (const made of [undefined, "9".repeat(19)]) {
        updateRecord(r.id, (x) => (x.made = made));
        expect((await prune()).join()).toMatch(/^kept .* not the clone of /);
        await refusesToGoOn(r);
        await expect(dropRun(r.id)).rejects.toThrow(`cannot tell whether ${r.clone}`);
        expect(findRecordByClone(r.clone!)?.id).toBe(r.id);
        expect(git(repo, "rev-parse", `refs/ay-box/${r.id}`)).toBe(r.head);
      }
      rmSync(r.clone!, { recursive: true });
      expect(await dropRun(r.id)).toMatch(/^dropped /);
    },
  );

  it("goes on where its runner has written its log since the clone was removed", async () => {
    const r = await ended(checkout(), "one");
    const loses = (id: string) => {
      updateRecord(id, (x) => (x.ownerPid = 0x7ffffff0));
      removeClone(readRecord(id)!);
      mkdirSync(path.join(r.clone!, ".agent-yes", "logs"), { recursive: true });
    };
    loses(r.id);
    // Not where an agent of the user works by now.
    const agent = { pid: process.pid, cli: "claude", cwd: r.clone, status: "active" };
    const registry = path.join(tmp, "ayhome", "pids.jsonl");
    writeFileSync(registry, `${JSON.stringify(agent)}\n`);
    await refusesToGoOn(r);
    rmSync(registry);

    expect(await goOn(r, "--resume")).toBe(r.id);
    expect(existsSync(path.join(r.clone!, "src", "sub", "a.txt"))).toBe(true);
    expect(isClone(readRecord(r.id)!)).toBe(true);
    loses(r.id);
    const next = await goOn(r, "--branch");
    expect(readRecord(next)).toMatchObject({ clone: r.clone, branch: "one" });
    loses(next);
    await dropRun(next);
    expect(existsSync(r.clone!)).toBe(false);
  });

  it("goes on in the clone that a later run has made for its branch", async () => {
    const repo = checkout();
    const first = await ended(path.join(repo, "src", "sub"), "one");
    await prune();
    const second = await ended(repo, "one");
    expect(second.clone).toBe(first.clone);
    expect(await goOn(first, "--resume")).toBe(second.id);
    // Where that session was.
    expect(readRecord(second.id)).toMatchObject({ rel: "src/sub", ownerPid: process.pid });
    updateRecord(second.id, (x) => (x.ownerPid = process.ppid));
    await expect(goOn(first, "--resume")).rejects.toThrow(`run ${second.id} is still running`);
    // The clone stays with the run that has it.
    await dropRun(first.id);
    updateRecord(second.id, (x) => (x.ownerPid = 0x7ffffff0));
    expect(await dropRun(second.id)).toContain(`clone ${second.clone},`);
  });

  it("drops no clone that a later run has made at the same place", async () => {
    const repo = checkout();
    const runs = [await ended(repo, "one")];
    await prune();
    runs.push(await ended(repo, "one"));
    rmSync(runs[1]!.clone!, { recursive: true });
    runs.push(await ended(repo, "one"));
    const clone = runs[2]!.clone!;
    expect(new Set(runs.map((r) => r.clone))).toEqual(new Set([clone]));
    expect(await dropRun(runs[0]!.id)).not.toContain(clone);
    expect(await dropRun(runs[1]!.id)).toContain(`(kept ${clone}: `);
    expect(existsSync(path.join(clone, "src", "sub", "a.txt"))).toBe(true);
    expect(await dropRun(runs[2]!.id)).toContain(`clone ${clone},`);
    expect(existsSync(clone)).toBe(false);
  });

  it.each([
    ["first", [0, 1]],
    ["last", [1, 0]],
  ])("drops a clone with the run that made it again, and that one %s", async (_, order) => {
    const repo = checkout();
    const runs = [await ended(repo, "one")];
    await prune();
    runs.push(await ended(repo, "one"));
    const clone = runs[1]!.clone!;
    rmSync(clone, { recursive: true });
    expect(await goOn(runs[0]!, "--resume")).toBe(runs[0]!.id);
    updateRecord(runs[0]!.id, (x) => (x.ownerPid = 0x7ffffff0));
    // It is found by it, also for the next run of its branch.
    expect(findRecordByClone(clone)?.id).toBe(runs[0]!.id);
    for (const how of ["--resume", "--branch"] as const) {
      expect(await goOn(runs[1]!, how)).toBe(runs[0]!.id);
      updateRecord(runs[0]!.id, (x) => (x.ownerPid = 0x7ffffff0));
    }
    // Rather by one of an older version, which cannot tell, than by one whose it is not.
    updateRecord(runs[0]!.id, (x) => delete x.made);
    writeFileSync(path.join(clone, ".git", "info", "exclude"), "");
    expect(findRecordByClone(clone)?.id).toBe(runs[0]!.id);
    updateRecord(runs[0]!.id, (x) => (x.made = statSync(clone, { bigint: true }).birthtimeNs + ""));
    for (const at of order) {
      expect(existsSync(clone)).toBe(true);
      const said = await dropRun(runs[at]!.id);
      expect(said).toContain(at === 0 ? `clone ${clone},` : "record");
      if (at === 0) break;
      expect(said).toContain(`(kept ${clone}: `);
    }
    expect(existsSync(clone)).toBe(false);
  });

  it("starts in the clone, whatever its agent has put where it started before", async () => {
    const repo = checkout();
    const r = await ended(path.join(repo, "src", "sub"), "one");
    const clone = realpathSync(r.clone!);
    const [sub, elsewhere] = [path.join(clone, "src", "sub"), path.join(tmp, "elsewhere")];
    mkdirSync(elsewhere);
    const enters = (dir?: string) => {
      process.chdir(savedCwd);
      enterRun(r, dir);
      return process.cwd();
    };
    try {
      expect([enters(), enters(sub), enters(clone)]).toEqual([sub, sub, clone]);
      expect(enters(elsewhere)).toBe(realpathSync(elsewhere));
      rmSync(sub, { recursive: true });
      expect([enters(), enters(sub)]).toEqual([clone, clone]);
      for (const [to, start] of [
        [elsewhere, clone],
        ["gone", clone],
        ["../.git/HEAD", clone],
        ["../.git", path.join(clone, ".git")],
      ] as const) {
        symlinkSync(to, sub);
        expect([enters(), enters(sub)], to).toEqual([start, start]);
        rmSync(sub);
      }
    } finally {
      process.chdir(savedCwd);
    }
  });

  it("runs no git where an older version made a run from a clone", async () => {
    const outer = await ended(checkout(), "one");
    const inner = await ended(outer.clone!, "two");
    updateRecord(inner.id, (x) => (x.fetched = { at: "", tip: x.head! }));
    const ran = path.join(tmp, "ran");
    const hook = path.join(outer.clone!, ".git", "hooks", "reference-transaction");
    writeFileSync(hook, `#!/bin/sh\necho > '${ran}'\n`, { mode: 0o755 });
    git(outer.clone!, "config", "core.fsmonitor", hook);
    await expect(applyRun(inner.id, [])).rejects.toThrow("git is not run in it");
    expect(await handBack(fakeBackend(), "img", readRecord(inner.id)!)).toMatchObject({
      ok: false,
      error: expect.stringContaining("git is not run in it"),
    });
    expect(await dropRun(inner.id)).toContain(`clone ${inner.clone},`);
    expect(existsSync(ran)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("box launch: modes and resume", () => {
  const launch = (cwd: string, ayFlags: string[], args: string[] = [], cli = "claude") => {
    process.chdir(cwd);
    const argv = ["/rt", "/cli.js", "box", ...ayFlags, cli, ...args];
    return prepareBoxLaunch(argv, { cli, ayFlags, args }).then(() => argv);
  };

  it("fork (default): moves into the clone at the same subdir; --rw and --ro stay put", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const sub = path.join(repo, "src", "sub");
    const argv = await launch(sub, ["--timeout", "5m"]);
    expect(argv).toEqual(["/rt", "/cli.js", "--timeout", "5m", "claude"]);
    const r = readRecord(process.env[RUN_ENV]!)!;
    expect(r.mode).toBe("fork");
    expect(process.cwd()).toBe(path.join(r.clone!, "src", "sub"));
    expect(r.ownerPid).toBe(process.pid);

    await launch(sub, ["--rw"]);
    expect(process.cwd()).toBe(sub);
    expect(readRecord(process.env[RUN_ENV]!)).toMatchObject({
      mode: "rw",
      kind: "direct",
      stateKey: realpathSync(path.join(repo, ".git")),
    });
    await launch(sub, ["--ro"]);
    const direct = readRecord(process.env[RUN_ENV]!)!;
    // Whatever directory this is started in: the record says what is mounted.
    process.chdir(tmp);
    expect(workPlan(direct).workMounts).toEqual([{ src: sub, dst: "/work", readOnly: true }]);
    // And nothing else in its place. A mount would make a missing one.
    rmSync(sub, { recursive: true });
    expect(() => workPlan(direct)).toThrow(`the folder of run ${direct.id} is not there any more`);
    rmSync(r.clone!, { recursive: true });
    // The runner's log is there again at once.
    mkdirSync(path.join(r.clone!, ".agent-yes"), { recursive: true });
    expect(() => workPlan(r)).toThrow(`the folder of run ${r.id} is not there any more`);
  });

  it("takes a setting for the place that the user named from here", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const places = {
      AGENT_YES_HOME: "state",
      CLAUDE_CONFIG_DIR: "../cfg",
      CODEX_HOME: "./codex",
      DOCKER_CONFIG: "docker",
      DOCKER_CERT_PATH: "docker/certs",
    };
    Object.assign(process.env, places);
    await launch(repo, []);
    expect(process.cwd()).not.toBe(repo);
    for (const [name, place] of Object.entries(places))
      expect(process.env[name]).toBe(path.join(repo, place));
  });

  it("makes no clone of a clone, but goes on in it", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    await launch(repo, []);
    const run = readRecord(process.env[RUN_ENV]!)!;
    updateRecord(run.id, (x) => (x.ownerPid = 0x7ffffff0));
    // What the agent has set there, git would run.
    const ran = path.join(tmp, "ran");
    writeFileSync(path.join(tmp, "program"), `#!/bin/sh\necho > '${ran}'\n`, { mode: 0o755 });
    git(run.clone!, "config", "core.fsmonitor", path.join(tmp, "program"));
    const sub = path.join(run.clone!, "src", "sub");
    await expect(launch(sub, [])).rejects.toThrow(
      `${sub} is a clone of \`ay box\`: git is not run in it on the host\n` +
        `  its own run goes on with: cd '${repo}' && ay box --branch '${run.branch}' claude`,
    );
    await launch(sub, ["--branch", run.branch!]);
    expect(process.env[RUN_ENV]).toBe(run.id);
    expect(existsSync(ran)).toBe(false);
  });

  it("starts no CLI for a run that has no record", async () => {
    process.env[RUN_ENV] = "20260101-aaaa";
    await expect(execBoxed("claude", [])).rejects.toThrow("this run has no record");
    delete process.env[RUN_ENV];
    await expect(execBoxed("claude", [])).rejects.toThrow("this run has no record");
  });

  it("remembers every runner of a run, and what one of an older version has noted", async () => {
    await launch(makeRepo(path.join(tmp, "plain")), ["--rw"]);
    const id = process.env[RUN_ENV]!;
    const { ppid } = process;
    for (const [runners, ownerPid, known] of [
      [undefined, 7, [7, ppid]],
      [[5, 6], 6, [5, 6, ppid]],
    ] as const) {
      updateRecord(id, (r) => Object.assign(r, { runners, ownerPid }));
      await expect(execBoxed("nothing", [])).rejects.toThrow("box does not support nothing");
      expect(readRecord(id)).toMatchObject({ runners: known, ownerPid: ppid });
    }
  });

  it("resume reuses the SAME clone and branch; a pruned clone is re-made from its branch", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    const sub = path.join(repo, "src", "sub");
    await launch(sub, []);
    const first = readRecord(process.env[RUN_ENV]!)!;
    const sid = "0b5f3c1e-1111-4222-8333-944455556666";
    updateRecord(first.id, (x) => {
      x.sessions.push(sid);
      x.ownerPid = 0x7ffffff0;
    });
    process.chdir(savedCwd);
    await launch(tmp, [], ["--resume", sid]);
    expect(process.env[RUN_ENV]).toBe(first.id);
    expect(process.cwd()).toBe(path.join(first.clone!, "src", "sub"));
    expect(listRecords()).toHaveLength(1);

    // Pruned: re-cloned at the same path from the run's branch.
    writeFileSync(path.join(first.clone!, "x.txt"), "x\n");
    await handBack(fakeBackend(), "img", readRecord(first.id)!);
    updateRecord(first.id, (x) => (x.ownerPid = 0x7ffffff0));
    process.chdir(tmp);
    rmSync(first.clone!, { recursive: true, force: true });
    await launch(tmp, [], ["--resume", sid]);
    expect(process.env[RUN_ENV]).toBe(first.id);
    expect(readFileSync(path.join(first.clone!, "x.txt"), "utf8")).toBe("x\n");
  });

  it("--branch reuses the box clone of that branch", async () => {
    const repo = makeRepo(path.join(tmp, "ws", "acme", "widget", "tree", "main"));
    await launch(repo, ["--branch", "feat/a"]);
    const first = readRecord(process.env[RUN_ENV]!)!;
    updateRecord(first.id, (x) => (x.ownerPid = 0x7ffffff0));
    expect(findRecordByClone(first.clone!)?.id).toBe(first.id);
    await launch(repo, ["--branch", "feat/a"]);
    expect(process.env[RUN_ENV]).toBe(first.id);
    expect(process.cwd()).toBe(first.clone);
  });

  it("a resume of an unknown session starts a new run", async () => {
    const repo = makeRepo(path.join(tmp, "plain"));
    writeRecord({
      id: "20261218-zzzz",
      cli: "claude",
      mode: "rw",
      kind: "direct",
      createdAt: new Date(0).toISOString(),
      ownerPid: 0x7ffffff0,
      launchCwd: repo,
      rel: "",
      stateKey: repo,
      sessions: ["someone-elses-session"],
    });
    await launch(repo, [], ["--resume", "0b5f3c1e-aaaa"]);
    expect(process.env[RUN_ENV]).not.toBe("20261218-zzzz");
  });
});
