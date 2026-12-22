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
    expect(withFirstArgPrompt("codex", ["--model", "m"], "--help")).toEqual([
      "--help",
      "--model",
      "m",
    ]);
  });
});
