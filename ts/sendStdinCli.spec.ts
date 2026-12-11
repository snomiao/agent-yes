import { describe, expect, it, vi } from "vitest";
import { runSubcommand } from "./subcommands.ts";

describe("send stdin command interface", () => {
  it("documents EOF, streaming, and source remarks", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", "--help"])).toBe(0);
      const help = out.mock.calls.map(([text]) => String(text)).join("");
      for (const term of [
        "--stdin",
        "--lines",
        "--remark",
        "--reply",
        "EOF",
        "producer |",
        "Keyword '.'",
        "AGENT_YES_PID",
        "ay send .",
      ])
        expect(help).toContain(term);
    } finally {
      out.mockRestore();
    }
  });
  it.each([
    [["target", "body", "--stdin"], "cannot be combined with a message"],
    [["target", "body", "--lines"], "requires --stdin"],
    [["target", "body", "--remark", "Source", "--raw"], "cannot be combined with --raw"],
  ])("rejects invalid input combinations before accessing a target: %j", async (args, message) => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", ...args])).toBe(1);
      expect(err.mock.calls.map(([text]) => String(text)).join("")).toContain(message);
    } finally {
      err.mockRestore();
    }
  });
});
