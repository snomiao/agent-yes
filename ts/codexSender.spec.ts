import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendEnvelope } from "./subcommands.ts";

describe("send without a registered sender or readable ancestry", () => {
  const sender = { agent: null, via: "observed" } as const;

  beforeEach(() => {
    vi.stubEnv("CODEX_THREAD_ID", "synthetic-thread");
    vi.stubEnv("CODEX_TOOL_CALL_ID", "synthetic-tool");
    vi.stubEnv("CODEX_SESSION_ID", undefined);
    vi.stubEnv("CODEX_SANDBOX", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("frames sandboxed output without inventing a reply target or exposing IDs", () => {
    const frame = sendEnvelope(sender, "hello\nworld")!;
    expect(frame.nonce).toMatch(/^[0-9a-f]{8}$/);
    expect(frame.prefix).toMatch(
      new RegExp(
        `^<ay-msg-${frame.nonce} from="codex" t="[^"]+" reply='' attribution="UNVERIFIED-SENDER">\\n$`,
      ),
    );
    expect(frame.suffix).toBe(`\n</ay-msg-${frame.nonce}>`);
    expect(frame.prefix).not.toContain("synthetic");
  });

  it("also handles remote sends and session-only sandbox runtimes", () => {
    vi.stubEnv("CODEX_THREAD_ID", undefined);
    vi.stubEnv("CODEX_TOOL_CALL_ID", undefined);
    vi.stubEnv("CODEX_SESSION_ID", "synthetic-session");
    vi.stubEnv("CODEX_SANDBOX", "restricted");
    const frame = sendEnvelope(sender, "hello", {
      remote: { senderHost: "box", room: { id: "room1", member: "m1" } },
    });
    expect(frame?.prefix).toContain('from="codex via remote"');
    expect(frame?.prefix).toContain("UNVERIFIED-SENDER");
    expect(frame?.prefix).not.toContain("ay send");
    expect(frame?.prefix).not.toContain("room1");
  });

  it("leaves raw text, slash commands, partial hints and human shells alone", () => {
    expect(sendEnvelope(sender, "hello", { raw: true })).toBeNull();
    expect(sendEnvelope(sender, "/help")).toBeNull();
    vi.stubEnv("CODEX_TOOL_CALL_ID", undefined);
    expect(sendEnvelope(sender, "hello")).toBeNull();
    vi.stubEnv("CODEX_THREAD_ID", undefined);
    expect(sendEnvelope(sender, "hello")).toBeNull();
  });
});
