import { describe, expect, it } from "vitest";
import { sendStdinLines } from "./sendStdin.ts";
import { fillPlaceholders, replyFooter, withReply } from "./sendReply.ts";

describe("send --reply footer", () => {
  it("appends a plain instruction as a final line", () => {
    expect(withReply("hello", "answer in the thread")).toBe("hello\n(reply: answer in the thread)");
    expect(withReply("hello\n", "x")).toBe("hello\n(reply: x)");
    expect(withReply("hello", undefined)).toBe("hello");
  });
  it("fills {field} placeholders from a JSON line and keeps unknown ones literal", () => {
    const line = JSON.stringify({ id: 7, from: "alice", tags: ["a"], gone: null });
    expect(withReply(line, 'chat say --to {from} --re {id} "…" {missing} {gone} {tags}')).toBe(
      `${line}\n(reply: chat say --to alice --re 7 "…" {missing} {gone} ["a"])`,
    );
  });
  it("leaves placeholders literal for non-JSON and non-object lines", () => {
    expect(replyFooter("plain {id} text\n[1,2]\n{broken", "re {id}")).toBe("\n(reply: re {id})");
    expect(fillPlaceholders("{a}{b}", { a: "x" })).toBe("x{b}");
  });
  it("adds one footer per batch: one line per distinct fill, in order", () => {
    const batch =
      [
        JSON.stringify({ from: "alice", text: "hi" }),
        "a plain line",
        JSON.stringify({ from: "bob", text: "yo" }),
        JSON.stringify({ from: "alice", text: "again" }),
      ].join("\n") + "\n";
    const out = withReply(batch, "say --to {from}");
    expect(out.endsWith("\n(reply: say --to alice)\n(reply: say --to bob)")).toBe(true);
    expect(out.match(/\(reply:/g)).toHaveLength(2);
    // JSON lines that fill identically collapse to a single line
    expect(withReply('{"room":"r1","n":1}\n{"room":"r1","n":2}\n', "say {room}")).toBe(
      '{"room":"r1","n":1}\n{"room":"r1","n":2}\n(reply: say {room})'.replace("{room}", "r1"),
    );
  });
  it("--lines batches get exactly one footer each and are sized with it", async () => {
    const sent: string[] = [];
    const reply = "say --to {from}";
    const lines = ['{"from":"a"}\n', '{"from":"b"}\n', '{"from":"c"}\n'];
    await sendStdinLines(
      (async function* () {
        yield lines.join("");
      })(),
      async (body) => {
        sent.push(withReply(body, reply));
        return 0;
      },
      // room for two lines + their two footer lines, not three
      (body) => withReply(body, reply).length <= 70,
    );
    expect(sent).toEqual([
      '{"from":"a"}\n{"from":"b"}\n(reply: say --to a)\n(reply: say --to b)',
      '{"from":"c"}\n(reply: say --to c)',
    ]);
  });
});
