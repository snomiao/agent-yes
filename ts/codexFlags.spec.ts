import { expect, it } from "vitest";
import { codexSubcommandIndex, localCodexTui } from "./codexFlags.ts";

it("keeps sender ancestry for local Codex interactive sessions and resumes", () => {
  expect(localCodexTui([])).toBe(true);
  expect(localCodexTui(["--search", "resume", "--last"])).toBe(true);
  expect(localCodexTui(["--", "exec"], "review a change")).toBe(true);
  expect(codexSubcommandIndex(["--no-daemon", "resume", "--last"])).toBe(1);
});

it("leaves remote, explicit and non-interactive launches alone", () => {
  for (const arg of [
    "--remote",
    "--remote=unix://",
    "--cloud",
    "--cloud=task",
    "--no-daemon",
    "--help",
    "exec",
    "app-server",
  ]) {
    expect(localCodexTui(["--search", arg])).toBe(false);
  }
  expect(localCodexTui([], "login")).toBe(false);
});
