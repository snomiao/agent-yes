import { describe, expect, it } from "vitest";
import { QueuedImmediate } from "./queuedImmediate.ts";

const agyHint = "  ▸ synthetic message (alt+m to send immediately)";
const claudeHint = [
  "  synthetic queued message",
  "  ctrl+x ctrl+s to send now",
  "✻ Working… (5s)",
  "────────",
  "❯ Press up to edit queued messages",
  "────────",
].join("\n");

describe("queued immediate shortcut", () => {
  it("writes only Alt+M for agy and ignores spinner redraws until the queue hint clears", () => {
    const action = new QueuedImmediate();
    expect(action.next("agy", agyHint, true)).toBe("\x1bm");
    expect(action.next("agy", `Running 2s\n${agyHint}`, true)).toBeNull();
    expect(action.next("agy", `Running 3s\n${agyHint}`, true)).toBeNull();
    expect(action.next("agy", "> ", true)).toBeNull();
    expect(action.next("agy", agyHint, true)).toBe("\x1bm");
  });

  it("handles a newly queued agy message without waiting for the previous hint to disappear", () => {
    const action = new QueuedImmediate();
    expect(action.next("agy", agyHint, true)).toBe("\x1bm");
    expect(action.next("agy", "▸ another message (Alt+M to send immediately)", true)).toBe("\x1bm");
  });

  it("respects manual mode and permission prompts for agy", () => {
    const action = new QueuedImmediate();
    expect(action.next("agy", agyHint, false)).toBeNull();
    expect(action.next("agy", agyHint, true, true)).toBeNull();
    expect(action.next("agy", agyHint, true)).toBe("\x1bm");
  });

  it.each([
    "Press up to edit queued messages",
    "Alt+M to send immediately",
    "> explain (alt+m to send immediately)",
    "Documentation: ▸ synthetic message (alt+m to send immediately)",
    "▸ synthetic message (alt+m to send immediately) quoted suffix",
    "  ctrl+x ctrl+s to send now",
  ])("does not act on unrelated text for agy: %s", (screen) => {
    expect(new QueuedImmediate().next("agy", screen, true)).toBeNull();
  });

  it.each(["claude", "glm"])(
    "writes only Ctrl+X Ctrl+S for %s and ignores spinner redraws until the hint clears",
    (cli) => {
      const action = new QueuedImmediate();
      expect(action.next(cli, claudeHint, true)).toBe("\x18\x13");
      expect(action.next(cli, claudeHint.replace("(5s)", "(6s)"), true)).toBeNull();
      expect(action.next(cli, "❯ ", true)).toBeNull();
      expect(action.next(cli, "  Ctrl+X Ctrl+S to send now", true)).toBe("\x18\x13");
      expect(action.next(cli, "❯ ", true)).toBeNull();
      expect(action.next(cli, "  ctrl+enter to send now", true)).toBe("\x18\x13");
    },
  );

  it("respects manual mode and blocked prompts for claude", () => {
    const action = new QueuedImmediate();
    expect(action.next("claude", claudeHint, false)).toBeNull();
    expect(action.next("claude", claudeHint, true, true)).toBeNull();
    expect(action.next("claude", claudeHint, true)).toBe("\x18\x13");
  });

  it.each([
    "Press up to edit queued messages",
    "ctrl+x ctrl+s",
    "Press ctrl+x ctrl+s to send now",
    "> explain ctrl+x ctrl+s to send now",
    "Documentation: ctrl+x ctrl+s to send now",
    "ctrl+x ctrl+s to send now quoted suffix",
    "+  ctrl+x ctrl+s to send now",
    '"  ctrl+x ctrl+s to send now",',
    "▸ synthetic message (alt+m to send immediately)",
  ])("does not act on unrelated text for claude: %s", (screen) => {
    expect(new QueuedImmediate().next("claude", screen, true)).toBeNull();
  });

  it("does not act on unsupported CLIs", () => {
    expect(new QueuedImmediate().next("codex", claudeHint, true)).toBeNull();
  });
});
