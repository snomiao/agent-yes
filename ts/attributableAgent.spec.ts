import { describe, expect, it } from "vitest";
import { isAttributableAgent, isAttributableAgentCli } from "./attributableAgent";

describe("isAttributableAgentCli", () => {
  it.each(["claude", "codex", "gemini", "agy"])("accepts the agent CLI %s", (cli) => {
    expect(isAttributableAgentCli(cli)).toBe(true);
  });

  it("rejects a row recovered from a log file (cli unknown)", () => {
    expect(isAttributableAgentCli("unknown")).toBe(false);
    expect(isAttributableAgentCli(" unknown ")).toBe(false);
  });

  it.each(["bash", "sh", "zsh", "fish", "cmd", "powershell", "pwsh"])(
    "rejects the shell lane %s: whoever types there is a person",
    (cli) => {
      expect(isAttributableAgentCli(cli)).toBe(false);
    },
  );

  it("rejects a missing cli", () => {
    expect(isAttributableAgentCli("")).toBe(false);
    expect(isAttributableAgentCli(undefined)).toBe(false);
    expect(isAttributableAgentCli(null)).toBe(false);
  });
});

describe("isAttributableAgent", () => {
  it("reads the row's cli and rejects no row", () => {
    expect(isAttributableAgent({ cli: "claude" })).toBe(true);
    expect(isAttributableAgent({ cli: "unknown" })).toBe(false);
    expect(isAttributableAgent(null)).toBe(false);
  });
});
