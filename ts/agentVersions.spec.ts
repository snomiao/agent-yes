import { describe, expect, it } from "bun:test";
import { cliVersionFromLog, wrapperVersionFromPath } from "./agentVersions.ts";

describe("wrapperVersionFromPath", () => {
  it("reads the version dir of a cached wrapper, on either path style", () => {
    expect(
      wrapperVersionFromPath("C:\\u\\.cache\\agent-yes\\bin\\1.2.3\\agent-yes-win32-x64.exe"),
    ).toBe("1.2.3");
    expect(
      wrapperVersionFromPath("/home/u/.cache/agent-yes/bin/1.2.3-beta.7.1/agent-yes-linux-x64"),
    ).toBe("1.2.3-beta.7.1");
  });
  it("is null for a build that did not come from the version cache", () => {
    expect(wrapperVersionFromPath("/repo/alpha/rs/target/release/agent-yes")).toBeNull();
  });
});

describe("cliVersionFromLog", () => {
  it("finds the codex banner through colour codes", () => {
    const head =
      "\x1b[?25l  \x1b[38;2;1;2;3m>_ \x1b[m\x1b[1mOpenAI Codex\x1b[22m\x1b[2m (v9.8.7)\x1b[22m\x1b[K";
    expect(cliVersionFromLog("codex", head)).toBe("9.8.7");
  });
  it("finds the claude banner", () => {
    expect(cliVersionFromLog("claude", "\x1b[1mClaude Code\x1b[22m v4.5.6\r\n")).toBe("4.5.6");
  });
  it("is null when the banner is absent or the cli is unknown", () => {
    expect(cliVersionFromLog("codex", "no banner here")).toBeNull();
    expect(cliVersionFromLog("mystery", "OpenAI Codex (v1.2.3)")).toBeNull();
  });
});
