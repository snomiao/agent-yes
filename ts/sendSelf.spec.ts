import { describe, expect, it, vi } from "vitest";
import { isSelfSendKeyword, resolveSelfRecord } from "./sendSelf.ts";
import { runSubcommand } from "./subcommands.ts";

const records = [
  { pid: 1111, wrapper_pid: 1110, cwd: "/repo/alpha" },
  { pid: 2222, wrapper_pid: 2220, cwd: "/repo/beta" },
  { pid: 3333, cwd: "/repo/gamma" },
];

describe("ay send . (self target)", () => {
  it("recognizes only . and ./ as the self keyword", () => {
    expect(isSelfSendKeyword(".")).toBe(true);
    expect(isSelfSendKeyword("./")).toBe(true);
    for (const kw of ["..", ".*", "a.b", "alpha", undefined])
      expect(isSelfSendKeyword(kw)).toBe(false);
  });
  it("resolves AGENT_YES_PID by wrapper pid, then agent pid", () => {
    expect(resolveSelfRecord("2220", records).cwd).toBe("/repo/beta");
    expect(resolveSelfRecord("3333", records).cwd).toBe("/repo/gamma");
  });
  it("fails clearly when unset, malformed or stale — never falls back", () => {
    expect(() => resolveSelfRecord(undefined, records)).toThrow(
      "ay send .: not inside an ay agent (AGENT_YES_PID unset)",
    );
    expect(() => resolveSelfRecord("", records)).toThrow("AGENT_YES_PID unset");
    expect(() => resolveSelfRecord("12ab", records)).toThrow("is not a pid");
    expect(() => resolveSelfRecord("4444", records)).toThrow("matches no live agent");
  });
  it("exits 1 from the CLI when AGENT_YES_PID is unset", async () => {
    const saved = process.env.AGENT_YES_PID;
    delete process.env.AGENT_YES_PID;
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await runSubcommand(["bun", "cli.js", "send", ".", "hello"])).toBe(1);
      expect(err.mock.calls.map(([t]) => String(t)).join("")).toContain(
        "ay send .: not inside an ay agent (AGENT_YES_PID unset)",
      );
    } finally {
      err.mockRestore();
      if (saved !== undefined) process.env.AGENT_YES_PID = saved;
    }
  });
});
