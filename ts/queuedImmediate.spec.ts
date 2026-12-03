import { describe, expect, it } from "vitest";
import { QueuedImmediate } from "./queuedImmediate.ts";

const hint = "  ▸ synthetic message (alt+m to send immediately)";

describe("queued immediate shortcut", () => {
  it("writes only Alt+M and ignores spinner redraws until the queue hint clears", () => {
    const action = new QueuedImmediate();
    expect(action.next(hint, true)).toBe("\x1bm");
    expect(action.next(`Running 2s\n${hint}`, true)).toBeNull();
    expect(action.next(`Running 3s\n${hint}`, true)).toBeNull();
    expect(action.next("> ", true)).toBeNull();
    expect(action.next(hint, true)).toBe("\x1bm");
  });

  it("handles a newly queued message without waiting for the previous hint to disappear", () => {
    const action = new QueuedImmediate();
    expect(action.next(hint, true)).toBe("\x1bm");
    expect(action.next("▸ another message (Alt+M to send immediately)", true)).toBe("\x1bm");
  });

  it("respects manual mode and permission prompts", () => {
    const action = new QueuedImmediate();
    expect(action.next(hint, false)).toBeNull();
    expect(action.next(hint, true, true)).toBeNull();
    expect(action.next(hint, true)).toBe("\x1bm");
  });

  it.each([
    "Press up to edit queued messages",
    "Alt+M to send immediately",
    "> explain (alt+m to send immediately)",
    "Documentation: ▸ synthetic message (alt+m to send immediately)",
    "▸ synthetic message (alt+m to send immediately) quoted suffix",
  ])("does not act on unrelated text: %s", (screen) => {
    expect(new QueuedImmediate().next(screen, true)).toBeNull();
  });
});
