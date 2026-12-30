/** How a clone goes, on synthetic ones: another run can look at its place, and use it, meanwhile. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type BoxRecord, readRecord, removeClone, writeRecord } from "./fork.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

describe.skipIf(process.platform === "win32")("removeClone", () => {
  let tree: string;
  let run: BoxRecord;
  const isPruned = () => readRecord("a")!.pruned;

  beforeEach(() => {
    const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "ay-remove-")));
    vi.stubEnv("AGENT_YES_HOME", path.join(tmp, "home"));
    tree = path.join(tmp, "tree");
    const clone = path.join(tree, "one");
    for (const dir of [".git", "node_modules"])
      mkdirSync(path.join(clone, dir), { recursive: true });
    const of = { cli: "claude", mode: "fork", kind: "repo", createdAt: "", ownerPid: 0 } as const;
    run = { ...of, id: "a", launchCwd: tmp, rel: "", stateKey: "", sessions: [], clone };
    writeRecord(run);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(renameSync).mockClear();
    rmSync(path.dirname(tree), { recursive: true, force: true });
  });

  /** Calls `then` after every rename in `tree`, with the old name. */
  function afterRename(then: (from: string) => void) {
    const rename = vi.mocked(renameSync).getMockImplementation()!;
    onTestFinished(() => void vi.mocked(renameSync).mockImplementation(rename));
    vi.mocked(renameSync).mockImplementation((from, to) => {
      rename(from, to);
      const name = path.relative(tree, `${from}`);
      if (!name.startsWith("..")) then(name);
    });
  }

  it("takes it away at once: a next run finds all of it, or nothing", () => {
    const found: Record<string, string[]>[] = [];
    afterRename(() => {
      const all = readdirSync(tree).map((dir) => [dir, readdirSync(path.join(tree, dir)).sort()]);
      found.push(Object.fromEntries(all));
    });
    removeClone(run);
    // Its .git has another name before it is where no record says that git must not run there.
    const all = [".git.deleted", "node_modules"];
    expect(found).toEqual([{ one: all }, { ".one.deleted-by-ay-box": all }]);
    expect(readdirSync(tree)).toEqual([]);
    expect(isPruned()).toBe(true);
  });

  it("does not call it removed if a resumed run has made it again by then", () => {
    afterRename((from) => void (from === "one" && mkdirSync(run.clone!)));
    removeClone(run);
    expect(isPruned()).toBeUndefined();
    expect(readdirSync(tree)).toEqual(["one"]);
  });

  it("removes it piece by piece where it cannot be renamed", () => {
    rmSync(path.join(run.clone!, ".git"), { recursive: true });
    removeClone(run);
    expect(readdirSync(tree)).toEqual([]);
    expect(isPruned()).toBe(true);
  });

  it("removes read-only directories, and what an earlier clean-up has left, too", () => {
    const module = path.join(run.clone!, "go", "pkg", "mod", "alpha");
    mkdirSync(path.join(module, "sub"), { recursive: true });
    writeFileSync(path.join(module, "sub", "a.go"), "");
    for (const dir of [path.join(module, "sub"), module]) chmodSync(dir, 0o500);
    mkdirSync(path.join(tree, ".one.deleted-by-ay-box", "rest"), { recursive: true });
    removeClone(run);
    expect(readdirSync(tree)).toEqual([]);
    expect(existsSync(run.clone!)).toBe(false);
    expect(isPruned()).toBe(true);
  });
});
