import { describe, expect, it } from "vitest";
import { promptBelongsAfterSubcommand, withFirstArgPrompt } from "./index.ts";

describe("first-arg prompt placement", () => {
  it("puts a fresh Codex prompt after `exec` / `resume`, never before the subcommand", () => {
    expect(promptBelongsAfterSubcommand("codex", ["exec", "--json"])).toBe(true);
    expect(promptBelongsAfterSubcommand("codex", ["resume", "--last"])).toBe(true);
    // The child argv a fresh `codex exec` restart spawns: `codex exec … <prompt>`.
    const cliArgs = ["exec", "--json"];
    const prompt = "fix the bug";
    const childArgs = promptBelongsAfterSubcommand("codex", cliArgs)
      ? [...cliArgs, prompt]
      : [prompt, ...cliArgs];
    expect(childArgs).toEqual(["exec", "--json", "fix the bug"]);
  });

  it("keeps the prompt first for plain launches and other CLIs", () => {
    expect(promptBelongsAfterSubcommand("codex", ["--model", "m"])).toBe(false);
    expect(promptBelongsAfterSubcommand("codex", [])).toBe(false);
    expect(promptBelongsAfterSubcommand("claude", ["exec"])).toBe(false);
  });

  it("guards a dash-leading prompt with `--` after a Codex subcommand", () => {
    expect(withFirstArgPrompt("codex", ["exec", "--json"], "--help")).toEqual([
      "exec",
      "--json",
      "--",
      "--help",
    ]);
    expect(withFirstArgPrompt("codex", ["exec", "--json"], "fix it")).toEqual([
      "exec",
      "--json",
      "fix it",
    ]);
    expect(withFirstArgPrompt("codex", ["--model", "m"], "hi")).toEqual(["hi", "--model", "m"]);
  });

  it("guards `resume` and `review` after `exec` with `--` (they would be nested subcommands)", () => {
    for (const word of ["resume", "review"])
      expect(withFirstArgPrompt("codex", ["exec", "--json"], word)).toEqual([
        "exec",
        "--json",
        "--",
        word,
      ]);
    expect(withFirstArgPrompt("codex", ["exec"], "fix it")).toEqual(["exec", "fix it"]);
  });

  it("puts the `--` behind yes and session flags that were already in the args", () => {
    expect(
      withFirstArgPrompt(
        "codex",
        ["--model", "m", "--dangerously-bypass-approvals-and-sandbox", "--session", "abc"],
        "--help",
      ),
    ).toEqual([
      "--model",
      "m",
      "--dangerously-bypass-approvals-and-sandbox",
      "--session",
      "abc",
      "--",
      "--help",
    ]);
  });

  it("finds the subcommand behind Codex global options, and guards resume/review after exec there too", () => {
    const args = ["--model", "m", "exec", "--json"];
    expect(promptBelongsAfterSubcommand("codex", args)).toBe(true);
    expect(promptBelongsAfterSubcommand("codex", ["--json", "resume"])).toBe(true);
    // `exec` as a flag's value is not the subcommand; a bare prompt-ish first word is not either.
    expect(promptBelongsAfterSubcommand("codex", ["--model", "exec"])).toBe(false);
    expect(promptBelongsAfterSubcommand("codex", ["--model", "m"])).toBe(false);
    expect(promptBelongsAfterSubcommand("codex", ["--", "exec"])).toBe(false);
    expect(withFirstArgPrompt("codex", args, "fix it")).toEqual([...args, "fix it"]);
    for (const word of ["resume", "review", "help", "--help"])
      expect(withFirstArgPrompt("codex", args, word)).toEqual([...args, "--", word]);
  });

  it("escapes Codex subcommand aliases (e, a, help) used as literal prompts", () => {
    for (const word of ["e", "a", "help"])
      expect(withFirstArgPrompt("codex", ["--model", "m"], word)).toEqual([
        "--model",
        "m",
        "--",
        word,
      ]);
  });

  it("escapes literal Codex prompts at the spawn boundary", () => {
    // Plain launch: dash-leading or subcommand-looking prompts go last, behind `--`.
    expect(withFirstArgPrompt("codex", ["--model", "m"], "--help")).toEqual([
      "--model",
      "m",
      "--",
      "--help",
    ]);
    expect(withFirstArgPrompt("codex", [], "resume")).toEqual(["--", "resume"]);
    expect(withFirstArgPrompt("codex", ["--model", "m"], "exec")).toEqual([
      "--model",
      "m",
      "--",
      "exec",
    ]);
    // An ordinary prompt still leads; an existing `--` is reused.
    expect(withFirstArgPrompt("codex", ["--model", "m"], "hello")).toEqual([
      "hello",
      "--model",
      "m",
    ]);
    expect(withFirstArgPrompt("codex", ["--", "x"], "--help")).toEqual(["--", "x", "--help"]);
    // After exec, `resume` would be the nested subcommand unless escaped.
    expect(withFirstArgPrompt("codex", ["exec", "--json"], "resume")).toEqual([
      "exec",
      "--json",
      "--",
      "resume",
    ]);
    expect(withFirstArgPrompt("codex", ["resume", "--last"], "resume")).toEqual([
      "resume",
      "--last",
      "resume",
    ]);
    expect(withFirstArgPrompt("codex", ["exec", "--", "a"], "resume")).toEqual([
      "exec",
      "--",
      "a",
      "resume",
    ]);
    // Other CLIs are untouched.
    expect(withFirstArgPrompt("claude", ["--model", "m"], "--help")).toEqual([
      "--help",
      "--model",
      "m",
    ]);
  });
});
