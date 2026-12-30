import { describe, expect, it } from "vitest";
import { VERB_USAGE, verbArgs } from "./cmd.ts";
import { describeDrop, handBackSummary, indexedAgentPid, type BoxRecord } from "./fork.ts";
import { pullBoxFlags, takeBoxFlags } from "./forkPlan.ts";
import { ONE_SHOT_IDLE, oneShotPlan } from "./launch.ts";

describe.skipIf(process.platform === "win32")("box flags after the CLI name", () => {
  it("lifts box flags and their values out of the CLI's words", () => {
    const r = pullBoxFlags("claude", [
      "--branch",
      "feat/x",
      "-p",
      "do it",
      "--keep",
      "--include=.env",
    ]);
    expect(r.box).toEqual(["--branch", "feat/x", "--keep", "--include=.env"]);
    expect(r.rest).toEqual(["-p", "do it"]);
    expect(r.notes).toEqual([]);
    const { flags } = takeBoxFlags(r.box);
    expect(flags.branch).toBe("feat/x");
    expect(flags.pruneOnExit).toBe(false);
    expect(flags.include).toEqual([".env"]);
  });

  it("means the same on either side of the CLI name", () => {
    const before = takeBoxFlags(["--branch", "feat/x", "--include-dirty"]).flags;
    const after = takeBoxFlags(
      pullBoxFlags("codex", ["--branch", "feat/x", "--include-dirty"]).box,
    ).flags;
    expect(after).toEqual(before);
  });

  it("leaves everything from a literal -- on to the CLI", () => {
    const r = pullBoxFlags("claude", ["--ro", "--", "--branch", "x", "--keep"]);
    expect(r.box).toEqual(["--ro"]);
    expect(r.rest).toEqual(["--", "--branch", "x", "--keep"]);
  });

  it("does not take a -- as a flag's value; the missing value is an error", () => {
    const r = pullBoxFlags("claude", ["--branch", "--", "go"]);
    expect(r.box).toEqual(["--branch"]);
    expect(r.rest).toEqual(["--", "go"]);
    expect(() => takeBoxFlags(r.box)).toThrow(/--branch needs a value/);
    expect(() => takeBoxFlags(pullBoxFlags("claude", ["--branch", "-p", "x"]).box)).toThrow(
      /needs a value/,
    );
  });

  it("catches a mode clash across the two sides", () => {
    const words = ["--rw", ...pullBoxFlags("claude", ["--ro"]).box];
    expect(() => takeBoxFlags(words)).toThrow(/pick one of --fork, --rw, --ro/);
  });

  it("takes a flag the CLI also has and says so in one line", () => {
    const r = pullBoxFlags("claude", ["--keep", "x"], ["--keep"]);
    expect(r.box).toEqual(["--keep"]);
    expect(r.notes).toEqual(["ay box: --keep is taken as ay's box flag, not claude's\n"]);
  });
});

describe("one-shot box runs end by themselves", () => {
  const base = { cli: "claude", cliArgs: [] as string[], words: [] as string[], stdinTty: true };

  it("leaves an interactive run alone", () => {
    expect(oneShotPlan(base)).toEqual([]);
    expect(oneShotPlan({ ...base, words: ["claude", "--", "fix it"] })).toEqual([]);
  });

  it("ends a run that has ay's -p", () => {
    expect(oneShotPlan({ ...base, explicitPrompt: "do x" })).toEqual(["--timeout", ONE_SHOT_IDLE]);
  });

  it("ends a run whose -p sits after the CLI name", () => {
    for (const w of [
      ["claude", "-p", "do x"],
      ["claude", "--prompt=do x"],
      ["codex", "--prompt", "x"],
    ])
      expect(oneShotPlan({ ...base, words: w })).toEqual(["--timeout", ONE_SHOT_IDLE]);
  });

  it("ends a run without a terminal on stdin", () => {
    expect(oneShotPlan({ ...base, stdinTty: false })).toEqual(["--timeout", ONE_SHOT_IDLE]);
  });

  it("keeps the user's own idle rule, including --timeout 0", () => {
    const p = { ...base, explicitPrompt: "x" };
    expect(oneShotPlan({ ...p, exitOnIdle: 5000 })).toEqual([]);
    expect(oneShotPlan({ ...p, idleAction: "/compact" })).toEqual([]);
    expect(oneShotPlan({ ...p, words: ["--timeout", "0", "claude"] })).toEqual([]);
    expect(oneShotPlan({ ...p, words: ["--idle-timeout=0", "claude"] })).toEqual([]);
  });

  it("leaves codex exec, which exits on its own", () => {
    expect(oneShotPlan({ ...base, cli: "codex", cliArgs: ["exec"], stdinTty: false })).toEqual([]);
    expect(oneShotPlan({ ...base, cli: "codex", explicitPrompt: "x" })).toEqual([
      "--timeout",
      ONE_SHOT_IDLE,
    ]);
  });
});

describe("box verb flags", () => {
  it("never reads --yes as a run name", () => {
    expect(verbArgs("drop", ["20261218-a1b2", "--yes"], ["--yes"])).toEqual({
      flags: new Set(["--yes"]),
      pos: ["20261218-a1b2"],
    });
    expect(verbArgs("drop", ["-y", "a", "b"], ["--yes"]).pos).toEqual(["a", "b"]);
  });

  it("rejects an unknown flag with the verb's usage", () => {
    expect(() => verbArgs("apply", ["r1", "--force"], [])).toThrow(
      `unknown flag --force for \`ay box apply\` (usage: ${VERB_USAGE.apply})`,
    );
    expect(() => verbArgs("ls", ["--yes"], [])).toThrow(/unknown flag --yes for `ay box ls`/);
  });

  it("passes words after -- as positionals", () => {
    expect(verbArgs("apply", ["r1", "--", "-odd-name"], []).pos).toEqual(["r1", "-odd-name"]);
  });

  it("says where the work stays that could not be handed back, if it is anywhere", () => {
    const r = { id: "a", clone: "/repo/clone" } as BoxRecord;
    const failed = { ok: false, error: "no space" };
    expect(handBackSummary(r, failed, false)).toContain("the work stays in /repo/clone\n");
    expect(handBackSummary(r, { ...failed, gone: true }, false)).not.toContain("/repo/clone");
  });

  it("describes what a drop removes", () => {
    const r = {
      id: "20261218-a1b2",
      mode: "fork",
      kind: "repo",
      branch: "ay/box/20261218-a1b2",
      clone: "/x/acme/acme/tree/ay-box-20261218-a1b2",
    } as BoxRecord;
    expect(describeDrop(r)).toBe(
      "20261218-a1b2 (fork — never handed back): branch ay/box/20261218-a1b2, clone /x/acme/acme/tree/ay-box-20261218-a1b2, record",
    );
    expect(
      describeDrop({
        ...r,
        branch: "feat/x",
        userBranch: true,
        pruned: true,
        fetched: { at: "", tip: "" },
      }),
    ).toBe("20261218-a1b2 (fork): your branch feat/x is kept, record");
  });
});

describe("readable after the run", () => {
  it("points an exited agent's lookup at its log", async () => {
    const { exitedAgentHint } = await import("../subcommands.ts");
    expect(exitedAgentHint("1111", [{ pid: 1111, cli: "claude" }])).toBe(
      'no agent matched "1111" among live agents: pid 1111 (claude) has exited. Its log is still readable: ay cat --all 1111',
    );
    expect(
      exitedAgentHint("alpha", [
        { pid: 1111, cli: "claude" },
        { pid: 2222, cli: "codex" },
      ]),
    ).toContain("(and 1 more; see `ay ls --all`)");
  });
});

describe("the pid a hand-back summary names", () => {
  it("is the shim under the TypeScript runner, the runner under Rust", () => {
    expect(indexedAgentPid(new Set([1111, 2222]), 2222, 1111)).toBe(2222);
    expect(indexedAgentPid(new Set([1111]), 2222, 1111)).toBe(1111);
    expect(indexedAgentPid(new Set(), 2222, undefined)).toBeUndefined();
  });
});

describe("a box that cannot start", () => {
  it("is fatal for the boxed CLIs, so the runner does not restart it", async () => {
    const { loadSharedCliDefaults } = await import("../configShared.ts");
    const clis = await loadSharedCliDefaults(import.meta.url);
    const out =
      "2026-12-18 info starting\nay box: cannot start: container engine not usable: docker info failed\n";
    for (const cli of ["claude", "codex"]) {
      expect(clis[cli]!.fatal!.some((re) => re.test(out))).toBe(true);
      // Ordinary box notes are not fatal.
      expect(
        clis[cli]!.fatal!.some((re) => re.test("ay box: fork — the agent works in a clone\n")),
      ).toBe(false);
    }
  });
});
