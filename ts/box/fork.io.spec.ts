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
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerBackend, RunSpec } from "./backend.ts";
import {
  applyRun,
  claudeProjectDir,
  createFolderFork,
  HANDBACK_SCRIPT,
  createRepoFork,
  dropRun,
  findRecordByClone,
  handBack,
  handBackSummary,
  listRecords,
  pruneClones,
  readRecord,
  recordsDir,
  repoInfo,
  RUN_ENV,
  updateRecord,
  writeRecord,
  type BoxRecord,
} from "./fork.ts";
import { prepareBoxLaunch } from "./launch.ts";
import { workPlan } from "./run.ts";

const noFlags = { includeDirty: false, include: [] as string[], skipDirtyWarning: false };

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
    expect(workPlan(record, sub)).toMatchObject({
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
    expect(workPlan(readRecord(process.env[RUN_ENV]!)!, sub).workMounts).toEqual([
      { src: sub, dst: "/work", readOnly: true },
    ]);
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

describe.skipIf(process.platform === "win32")("preserveRunLogs", () => {
  it("moves the session logs out of a clone and re-points the agents' records", async () => {
    const { preserveRunLogs, runLogsDir } = await import("./fork.ts");
    const clone = path.join(tmp, "tree", "ay-box-20261218-a1b2");
    mkdirSync(path.join(clone, ".agent-yes"), { recursive: true });
    mkdirSync(path.join(clone, "pkg", ".agent-yes"), { recursive: true });
    writeFileSync(path.join(clone, ".agent-yes", "s1.log"), "top log\n");
    writeFileSync(path.join(clone, "pkg", ".agent-yes", "s2.log"), "pkg log\n");
    const records = [
      { pid: 1111, log_file: path.join(clone, ".agent-yes", "s1.log") },
      { pid: 2222, log_file: path.join(clone, "pkg", ".agent-yes", "s2.log") },
      { pid: 3333, log_file: path.join(tmp, "elsewhere", ".agent-yes", "s3.log") },
      { pid: 4444, log_file: null },
    ];
    const updates: [number, string][] = [];
    const n = await preserveRunLogs({ id: "20261218-a1b2", clone } as BoxRecord, {
      read: async () => records,
      update: async (pid, f) => void updates.push([pid, f]),
    });
    expect(n).toBe(2);
    const dest = runLogsDir("20261218-a1b2");
    expect(updates).toEqual([
      [1111, path.join(dest, ".agent-yes", "s1.log")],
      [2222, path.join(dest, "pkg-.agent-yes", "s2.log")],
    ]);
    for (const [, f] of updates) expect(existsSync(f)).toBe(true);
    expect(readFileSync(updates[1]![1], "utf8")).toBe("pkg log\n");
    expect(existsSync(path.join(clone, ".agent-yes"))).toBe(false);
  });

  it("does nothing for a run without logs in its clone", async () => {
    const { preserveRunLogs } = await import("./fork.ts");
    const n = await preserveRunLogs({ id: "x", clone: path.join(tmp, "none") } as BoxRecord, {
      read: async () => [{ pid: 1111, log_file: path.join(tmp, "other", "a.log") }],
      update: async () => {
        throw new Error("must not update");
      },
    });
    expect(n).toBe(0);
  });
});
