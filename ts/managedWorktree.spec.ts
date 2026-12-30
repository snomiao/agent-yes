import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, test, expect } from "vitest";
import {
  prepareManagedWorktree,
  removeManagedWorktree,
  takeWorktreeOption,
  assertWorktreeIdle,
} from "./managedWorktree.ts";
import { parseCliArgs } from "./parseCliArgs.ts";
import { readGlobalPids } from "./globalPidIndex.ts";
let tmp: string, repo: string, oldHome: string | undefined;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "ay-worktree-test-")));
  repo = path.join(tmp, "repo");
  await mkdir(repo);
  oldHome = process.env.AGENT_YES_HOME;
  process.env.AGENT_YES_HOME = path.join(tmp, "home");
  await mkdir(process.env.AGENT_YES_HOME);
  git(repo, "init");
  await writeFile(path.join(repo, "file.txt"), "base\n");
  git(repo, "add", "file.txt");
  git(
    repo,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "initial",
  );
});
afterEach(async () => {
  if (oldHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = oldHome;
  await rm(tmp, { recursive: true, force: true });
});
test("creates from current HEAD, excludes state, reuses without changing edits", async () => {
  const head = git(repo, "rev-parse", "HEAD");
  const target = await prepareManagedWorktree(repo, "admin");
  expect(target).toBe(path.join(repo, ".agent-yes/.worktrees/admin"));
  expect(git(target, "rev-parse", "HEAD")).toBe(head);
  expect(git(target, "branch", "--show-current")).toBe("admin");
  expect(git(repo, "status", "--porcelain")).toBe("");
  await writeFile(path.join(target, "file.txt"), "changed");
  expect(await prepareManagedWorktree(repo, "admin")).toBe(target);
  expect(await readFile(path.join(target, "file.txt"), "utf8")).toBe("changed");
});
test("makes none in a clone of `ay box`, whose agent can say what git runs there", async () => {
  const ran = path.join(tmp, "ran");
  await writeFile(path.join(tmp, "program"), `#!/bin/sh\necho > '${ran}'\n`, { mode: 0o755 });
  git(repo, "config", "core.fsmonitor", path.join(tmp, "program"));
  const records = path.join(tmp, "home/box/records");
  await mkdir(records, { recursive: true });
  await writeFile(path.join(records, "a.json"), JSON.stringify({ clone: repo }));
  await expect(prepareManagedWorktree(repo, "admin")).rejects.toThrow(/is a clone of `ay box`/);
  await expect(readFile(ran)).rejects.toThrow(/ENOENT/);
});
test("a linked checkout uses the primary root but its own HEAD", async () => {
  const sibling = path.join(tmp, "sibling");
  git(repo, "worktree", "add", "-b", "other", sibling);
  await writeFile(path.join(sibling, "other.txt"), "other");
  git(sibling, "add", "other.txt");
  git(
    sibling,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "other",
  );
  const target = await prepareManagedWorktree(sibling, "admin");
  expect(target.startsWith(repo + path.sep)).toBe(true);
  expect(git(target, "rev-parse", "HEAD")).toBe(git(sibling, "rev-parse", "HEAD"));
});
test.each(["../escape", "a/b", "-bad", "a..b", "x.lock", "a.", ""])(
  "rejects unsafe name %s",
  async (name) => {
    await expect(prepareManagedWorktree(repo, name)).rejects.toThrow();
    expect(git(repo, "branch", "--list")).not.toContain("admin");
  },
);
test("refuses unrelated directories and existing branches", async () => {
  await mkdir(path.join(repo, ".agent-yes/.worktrees/admin"), { recursive: true });
  await expect(prepareManagedWorktree(repo, "admin")).rejects.toThrow("registered");
  git(repo, "branch", "existing");
  await expect(prepareManagedWorktree(repo, "existing")).rejects.toThrow();
});
test.skipIf(process.platform === "win32")("refuses symlink state directories", async () => {
  await mkdir(path.join(tmp, "elsewhere"));
  await symlink(path.join(tmp, "elsewhere"), path.join(repo, ".agent-yes"));
  await expect(prepareManagedWorktree(repo, "admin")).rejects.toThrow("symlinks");
});
test("refuses reuse and removal while a registered agent is live", async () => {
  const target = await prepareManagedWorktree(repo, "admin");
  await writeFile(
    path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"),
    JSON.stringify({
      pid: process.pid,
      cwd: target,
      status: "active",
      started_at: 1,
      cli: "claude",
    }) + "\n",
  );
  await expect(prepareManagedWorktree(repo, "admin")).rejects.toThrow("live agent");
  await expect(removeManagedWorktree(repo, "admin")).rejects.toThrow("live agent");
});
test.each(["\n", "\r\n"])(
  "corrupt registry preserves worktree bytes with %j endings",
  async (ending) => {
    const target = await prepareManagedWorktree(repo, "admin");
    const file = path.join(target, "file.txt");
    await writeFile(file, `base${ending}`);
    const before = await readFile(file);
    const broken = JSON.stringify({ pid: process.pid, cwd: target }).slice(0, -1) + "\n";
    await writeFile(path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"), broken);
    // Listing remains intentionally best effort; destructive admission is stricter.
    expect(await readGlobalPids()).toEqual([]);
    await expect(prepareManagedWorktree(repo, "admin")).rejects.toThrow(
      "cannot prove worktree idle",
    );
    await expect(removeManagedWorktree(repo, "admin")).rejects.toThrow(
      "cannot prove worktree idle",
    );
    expect(await readFile(file)).toEqual(before);
  },
);
test.each([
  '{"pid":',
  "null\n",
  "[]\n",
  "{}\n",
  '{"pid":"1111"}\n',
  '{"pid":0}\n',
  '{"pid":-1}\n',
  '{"pid":1.5}\n',
  '{"pid":2147483648}\n',
  '{"pid":1111}\n',
])("invalid registry snapshot refuses admission: %s", async (raw) => {
  await writeFile(path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"), raw);
  await expect(assertWorktreeIdle(repo)).rejects.toThrow("cannot prove worktree idle");
});
test("a complete but unterminated registry row is not a committed snapshot", async () => {
  await writeFile(
    path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"),
    JSON.stringify({
      pid: process.pid,
      cwd: repo,
      cli: "claude",
      started_at: 1,
      status: "exited",
    }),
  );
  await expect(assertWorktreeIdle(repo)).rejects.toThrow("cannot prove worktree idle");
});
test.each([
  { cwd: "" },
  { cwd: "relative" },
  { cwd: path.resolve("/synthetic/bad\0path") },
  { cli: null },
  { started_at: "1" },
  { status: ["exited"] },
  { status: "unknown" },
  { agent_id: 1 },
])("invalid merged record refuses admission: %j", async (patch) => {
  await writeFile(
    path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"),
    JSON.stringify({
      pid: process.pid,
      cwd: repo,
      cli: "claude",
      started_at: 1,
      status: "active",
      ...patch,
    }) + "\n",
  );
  await expect(assertWorktreeIdle(repo)).rejects.toThrow("cannot prove worktree idle");
});
test("invalid UTF-8 refuses admission rather than changing a path silently", async () => {
  await writeFile(path.join(process.env.AGENT_YES_HOME!, "pids.jsonl"), Buffer.from([0xff, 10]));
  await expect(assertWorktreeIdle(repo)).rejects.toThrow("cannot prove worktree idle");
});
test("valid patch rows merge before validating occupancy", async () => {
  const full = { pid: process.pid, cwd: repo, cli: "claude", started_at: 1, status: "active" };
  const file = path.join(process.env.AGENT_YES_HOME!, "pids.jsonl");
  await writeFile(
    file,
    JSON.stringify(full) + "\n" + JSON.stringify({ pid: process.pid, status: "idle" }) + "\n",
  );
  await expect(assertWorktreeIdle(repo)).rejects.toThrow("live agent");
  await writeFile(
    file,
    JSON.stringify(full) + "\n" + JSON.stringify({ pid: process.pid, status: "exited" }) + "\n",
  );
  await expect(assertWorktreeIdle(repo)).resolves.toBeUndefined();
});
test("removal refuses dirty, untracked and unmerged work then preserves merged branch", async () => {
  const target = await prepareManagedWorktree(repo, "admin");
  await writeFile(path.join(target, "extra"), "new");
  await expect(removeManagedWorktree(repo, "admin")).rejects.toThrow("untracked");
  git(target, "add", "extra");
  await expect(removeManagedWorktree(repo, "admin")).rejects.toThrow("uncommitted");
  git(
    target,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "work",
  );
  await expect(removeManagedWorktree(repo, "admin")).rejects.toThrow("not merged");
  git(repo, "merge", "--ff-only", "admin");
  await removeManagedWorktree(repo, "admin");
  expect(git(repo, "branch", "--list", "admin")).toContain("admin");
  expect(git(repo, "status", "--porcelain")).toBe("");
});
test("does not remove the current worktree", async () => {
  const target = await prepareManagedWorktree(repo, "admin");
  await expect(removeManagedWorktree(target, "admin")).rejects.toThrow("outside");
});
test("shared parser keeps target CLI worktree options and prompt text untouched", () => {
  for (const args of [
    ["claude", "--worktree=inner"],
    ["claude", "--", "--worktree=inner"],
  ])
    expect(parseCliArgs(["bun", "ay", ...args]).worktree).toBeUndefined();
  const args = ["--worktree=admin", "claude", "--", "build page"];
  expect(takeWorktreeOption(args, parseCliArgs(["bun", "ay", ...args]).worktree)).toEqual({
    name: "admin",
    args: args.slice(1),
  });
  expect(takeWorktreeOption(["--worktree", "admin", "codex"], "admin").args).toEqual(["codex"]);
  expect(() => takeWorktreeOption(["--worktree", "a", "--worktree", "b"], ["a", "b"])).toThrow();
});
