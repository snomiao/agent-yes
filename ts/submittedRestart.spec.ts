import { describe, it, expect } from "vitest";
import {
  SubmittedRestart,
  announcedCodexSession,
  RESUME_UNAVAILABLE,
  submittedResumeArgs,
} from "./submittedRestart.ts";

describe("submitted /restart", () => {
  it("ignores conversation references and prefers the actual multiline disconnect, including CRLF and split chunks", () => {
    const other = "00000000-0000-4000-8000-000000000002";
    const current = "00000000-0000-4000-8000-000000000001";
    const mention = `Another thread: codex resume ${other}\n  codex resume ${other}\n`;
    expect(announcedCodexSession(mention, true)).toBeUndefined();
    expect(
      announcedCodexSession(
        "Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume \r\n" + mention,
        true,
      ),
    ).toBeUndefined();
    for (const eol of ["\n", "\r\n"]) {
      const chunks = [
        `Session ID: ${other}${eol}${mention}\x1b[2Kprior content^[[?1;2cDisconnected. No turn is running.${eol}To reconnect, run:${eol}  codex res`,
        `ume ${current}${eol}`,
      ];
      expect(announcedCodexSession(chunks[0]!, true)).toBe(other);
      expect(announcedCodexSession(chunks.join(""), true)).toBe(current);
      expect(announcedCodexSession(mention + chunks.join(""), false)).toBe(current);
    }
  });
  it("replaces an old resume target and preserves model options without a prompt", () => {
    expect(submittedResumeArgs(["--model", "example", "resume", "old"], "new")).toEqual([
      "--model",
      "example",
      "resume",
      "new",
    ]);
    expect(submittedResumeArgs(["resume", "--last"], "new")).toEqual(["resume", "new"]);
  });
  it("requires an exact submitted command and tracks split input and edits", () => {
    const input = new SubmittedRestart();
    expect(input.feed("/rest")).toBe(false);
    expect(input.feed("art")).toBe(false);
    expect(input.feed("\r")).toBe(true);
    expect(input.feed("please /restart\r")).toBe(false);
    expect(input.feed("/restart extra\r")).toBe(false);
    expect(input.feed("\x1b[200~/restart\n\x1b[201~")).toBe(false);
    expect(input.feed("\r")).toBe(false);
    input.feed("\x15");
    expect(input.feed("\x1b[200~/restart\x1b[201~")).toBe(false);
    expect(input.feed("\r")).toBe(true);
    expect(input.feed("/restarx\x7ft\r")).toBe(true);
    expect(input.feed("/restart\x03\r")).toBe(false);
  });
  it("accepts an announced conversation, not a UUID in tool output", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(announcedCodexSession(`tool UUID: ${id}`)).toBeUndefined();
    expect(announcedCodexSession(`To continue this session, run codex resume ${id}`, true)).toBe(
      id,
    );
    expect(announcedCodexSession(`Session ID: ${id}`)).toBe(id);
    expect(RESUME_UNAVAILABLE).toContain("original prompt was not replayed");
  });
});
