import { describe, expect, it } from "vitest";
import {
  boxBranch,
  boxRunId,
  branchDirName,
  checkBranchName,
  cloneLocation,
  dirtyWarning,
  folderCopyLocation,
  isDirty,
  parsePorcelainZ,
  refuseCopyReason,
  repoDisplayName,
  resumeSessionId,
  ResumeHintRewriter,
  rewriteResumeHints,
  takeBoxFlags,
  treeLayoutDir,
} from "./forkPlan.ts";
import { classifyBoxArgs } from "./launch.ts";

const SID = "0b5f3c1e-1111-4222-8333-944455556666";

describe.skipIf(process.platform === "win32")("box flags", () => {
  it("takes box flags out of the words before the CLI name", () => {
    const r = takeBoxFlags([
      "--timeout",
      "5m",
      "--include-dirty",
      "--include",
      ".env.local",
      "--include=config/dev.json",
      "--branch",
      "feat/parser",
      "--prune-on-exit",
    ]);
    expect(r.rest).toEqual(["--timeout", "5m"]);
    expect(r.flags).toEqual({
      includeDirty: true,
      include: [".env.local", "config/dev.json"],
      skipDirtyWarning: false,
      pruneOnExit: true,
      branch: "feat/parser",
    });
    expect(takeBoxFlags(["--ro"]).flags.mode).toBe("ro");
    expect(takeBoxFlags(["--keep"]).flags.pruneOnExit).toBe(false);
  });

  it("rejects conflicting or misplaced flags", () => {
    expect(() => takeBoxFlags(["--rw", "--ro"])).toThrow(/pick one/);
    expect(() => takeBoxFlags(["--rw", "--include-dirty"])).toThrow(/fork mode/);
    expect(() => takeBoxFlags(["--ro", "--branch", "x"])).toThrow(/fork mode/);
    expect(() => takeBoxFlags(["--include"])).toThrow(/needs a value/);
    expect(() => takeBoxFlags(["--branch", "../evil"])).toThrow(/branch name/);
    expect(() => takeBoxFlags(["--branch", "a..b"])).toThrow(/branch name/);
    expect(() => takeBoxFlags(["--branch", "x.lock"])).toThrow(/branch name/);
    expect(checkBranchName("feat/readonly")).toBe("feat/readonly");
  });

  it("classify skips a box flag's value when looking for the CLI", () => {
    expect(classifyBoxArgs(["--include", "claude", "codex", "-p", "x"])).toEqual({
      kind: "launch",
      cli: "codex",
      ayFlags: ["--include", "claude"],
      args: ["-p", "x"],
    });
    expect(classifyBoxArgs(["--branch", "feat/x", "claude"])).toMatchObject({
      kind: "launch",
      cli: "claude",
      ayFlags: ["--branch", "feat/x"],
    });
    for (const verb of ["ls", "apply", "drop"])
      expect(classifyBoxArgs([verb])).toEqual({ kind: "manage" });
  });
});

describe.skipIf(process.platform === "win32")("names and placement", () => {
  it("run ids are <yyyymmdd>-<rand4> and re-roll when taken", () => {
    const now = new Date(2026, 11, 18, 10, 9);
    const rolls = ["aaaa", "bbbb"];
    expect(
      boxRunId(
        now,
        (id) => id === "20261218-aaaa",
        () => rolls.shift()!,
      ),
    ).toBe("20261218-bbbb");
    expect(boxRunId(now, () => false)).toMatch(/^20261218-[a-z0-9]{4}$/);
    expect(boxBranch("20261218-abcd")).toBe("ay/box/20261218-abcd");
    expect(branchDirName("feat/readonly")).toBe("feat-readonly");
  });

  it("rule 1: the {ws|gh}/<owner>/<repo>/tree/<name> layout gets a sibling", () => {
    expect(treeLayoutDir("/x/ws/acme/widget/tree/main")).toBe("/x/ws/acme/widget/tree");
    expect(treeLayoutDir("/x/gh/acme/widget/tree/feat-a/")).toBe("/x/gh/acme/widget/tree");
    expect(treeLayoutDir("/x/ws/acme/widget")).toBeNull();
    expect(treeLayoutDir("/x/src/acme/widget/tree/main")).toBeNull();
    expect(treeLayoutDir("/x/ws/acme/widget/tree/main/sub")).toBeNull();
    const loc = cloneLocation({
      checkoutRoot: "/x/ws/acme/widget/tree/main",
      commonDir: "/x/ws/acme/widget/tree/main/.git",
      branch: "feat/readonly",
      boxStateDir: "/h/.agent-yes/box",
    });
    expect(loc).toEqual({ dir: "/x/ws/acme/widget/tree/feat-readonly", rule: 1 });
  });

  it("rule 2: anything else goes under the ay state dir, never inside the repo", () => {
    const loc = cloneLocation({
      checkoutRoot: "/repo/alpha",
      commonDir: "/repo/alpha/.git",
      branch: "ay/box/20261218-abcd",
      boxStateDir: "/h/.agent-yes/box",
    });
    expect(loc.rule).toBe(2);
    expect(loc.dir).toMatch(/^\/h\/\.agent-yes\/box\/wt\/alpha-[0-9a-f]{8}\/ay-box-20261218-abcd$/);
    expect(loc.dir.startsWith("/repo/alpha")).toBe(false);
    expect(repoDisplayName("/repo/alpha/.git", "/repo/alpha")).toBe("alpha");
    expect(repoDisplayName("/x/ws/acme/widget/tree/main/.git", "/x/ws/acme/widget/tree/feat")).toBe(
      "widget",
    );
    expect(folderCopyLocation("/data/notes", "ay-box-1", "/h/box")).toMatch(
      /^\/h\/box\/wt\/notes-[0-9a-f]{8}\/ay-box-1$/,
    );
  });

  it("rule 3: refuses to copy /, the home dir, or anything above it", () => {
    expect(refuseCopyReason("/", "/home/alice")).toMatch(/root/);
    expect(refuseCopyReason("/home/alice", "/home/alice")).toMatch(/home/);
    expect(refuseCopyReason("/home", "/home/alice")).toMatch(/contains/);
    expect(refuseCopyReason("/home/alice/notes", "/home/alice")).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("dirty working copy", () => {
  it("parses porcelain v1 -z, renames included", () => {
    const out = [
      "M  staged.ts",
      " M unstaged.ts",
      "MM both.ts",
      "R  new-name.ts",
      "old-name.ts",
      "?? untracked.txt",
      "",
    ].join("\0");
    const d = parsePorcelainZ(out);
    expect(d).toEqual({
      staged: ["staged.ts", "both.ts", "new-name.ts"],
      unstaged: ["unstaged.ts", "both.ts"],
      untracked: ["untracked.txt"],
    });
    expect(isDirty(d)).toBe(true);
    expect(isDirty(parsePorcelainZ(""))).toBe(false);
  });

  it("the warning lists what is left out and how to carry it", () => {
    const w = dirtyWarning(
      { staged: ["a.ts"], unstaged: [], untracked: Array.from({ length: 12 }, (_, i) => `f${i}`) },
      false,
    );
    expect(w).toMatch(/UNCOMMITTED/);
    expect(w).toMatch(/staged {4}\(1\): a\.ts/);
    expect(w).toMatch(/untracked \(12\): f0, .*… and 4 more/);
    expect(w).not.toMatch(/unstaged/);
    expect(w).toMatch(/--include-dirty/);
    expect(w).toMatch(/--skip-dirty-warning/);
    expect(dirtyWarning({ staged: ["a"], unstaged: [], untracked: [] }, true)).toMatch(
      /^\x1b\[1;31m/,
    );
  });
});

describe.skipIf(process.platform === "win32")("resume hint", () => {
  const seen: string[] = [];
  const r = {
    command: (cli: string) => `ay box ${cli}`,
    onSession: (_c: string, id: string) => seen.push(id),
  };

  it("finds the session a resume launch asks for", () => {
    expect(resumeSessionId("claude", ["--resume", SID])).toBe(SID);
    expect(resumeSessionId("claude", [`--resume=${SID}`])).toBe(SID);
    expect(resumeSessionId("claude", ["-r", SID, "-p", "x"])).toBe(SID);
    expect(resumeSessionId("claude", ["--resume"])).toBeNull();
    expect(resumeSessionId("claude", ["--", "--resume", SID])).toBeNull();
    expect(resumeSessionId("codex", ["resume", SID])).toBe(SID);
    expect(resumeSessionId("codex", ["exec", "fix it"])).toBeNull();
  });

  it("rewrites claude's hint, dropping the full-permission flag", () => {
    seen.length = 0;
    const out = rewriteResumeHints(
      `Resume this session with:\nclaude --dangerously-skip-permissions --resume ${SID}\n`,
      r,
    );
    expect(out).toBe(`Resume in the box:\nay box claude --resume ${SID}\n`);
    expect(out).not.toContain("dangerously");
    expect(seen).toEqual([SID]);
  });

  it("rewrites codex's hint and keeps unrelated text byte-identical", () => {
    expect(rewriteResumeHints(`To continue this session, run codex resume ${SID}\n`, r)).toBe(
      `To continue this session, run ay box codex resume ${SID}\n`,
    );
    const plain = "\x1b[1mclaude-opus\x1b[0m is thinking about claude code\n";
    expect(rewriteResumeHints(plain, r)).toBe(plain);
  });

  it("streams: passes text through, holds only from a trigger to the end of its line", () => {
    seen.length = 0;
    const w = new ResumeHintRewriter(r);
    let out = w.push("hello ");
    expect(out).toBe("hello ");
    out += w.push("\x1b[2mResume this session with:\x1b[0m\ncla");
    expect(w.holding).toBe(true);
    out += w.push(`ude --dangerously-skip-permissions --resu`);
    out += w.push(`me ${SID}\nbye`);
    out += w.flush();
    expect(out).toBe(`hello \x1b[2m\x1b[0mResume in the box:\nay box claude --resume ${SID}\nbye`);
    expect(seen).toEqual([SID]);
    expect(w.holding).toBe(false);
  });

  it("streams: a trigger with no hint is released unchanged on flush", () => {
    const w = new ResumeHintRewriter(r);
    const a = w.push("model: claude-opus");
    expect(a).toBe("model: ");
    expect(w.flush()).toBe("claude-opus");
    expect(w.push("no triggers here\n")).toBe("no triggers here\n");
  });
});
