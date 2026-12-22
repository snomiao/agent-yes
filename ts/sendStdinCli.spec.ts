import { describe, expect, it, vi } from "vitest";
import { assertSelfDelivery, resolveSendInput, runSubcommand } from "./subcommands.ts";

describe("send stdin command interface", () => {
  it("only explicitly addresses the same registered wrapper across batches", () => {
    const sender = { pid: 21, agent_id: "abc123def456" };
    expect(() => assertSelfDelivery(sender, { ...sender })).not.toThrow();
    expect(() => assertSelfDelivery(null, sender)).toThrow(/session changed/);
    expect(() => assertSelfDelivery(sender, { ...sender, pid: 22 })).toThrow(/session changed/);
    expect(() => assertSelfDelivery(sender, { ...sender, agent_id: "def456abc123" })).toThrow(
      /session changed/,
    );
  });
  it("streams only the explicit self shorthand by default", () => {
    const sender = { agent_id: "abc123def456" };
    const keyword = sender.agent_id;
    expect(resolveSendInput("@myself", true, undefined, sender)).toEqual({ keyword, lines: true });
    expect(resolveSendInput("@myself", true, false, sender)).toEqual({ keyword, lines: false });
    expect(resolveSendInput("@myself", false, undefined, sender)).toEqual({
      keyword,
      lines: false,
    });
    for (const missing of [null, {}, { agent_id: "." }]) {
      expect(() => resolveSendInput("@myself", true, undefined, missing)).toThrow(/registered/);
    }
    for (const keyword of [".", "target", "@myself-other"]) {
      expect(resolveSendInput(keyword, true)).toEqual({ keyword, lines: false });
      expect(resolveSendInput(keyword, true, true)).toEqual({ keyword, lines: true });
    }
  });
  it("documents EOF, streaming, and source remarks", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", "--help"])).toBe(0);
      const help = out.mock.calls.map(([text]) => String(text)).join("");
      for (const term of ["@myself", "--stdin", "--lines", "--remark", "EOF", "producer |"])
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
