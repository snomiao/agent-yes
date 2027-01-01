import { describe, expect, it } from "vitest";
import { classifyComposer } from "./composerGuard.ts";
import { findInputBoxTop } from "./inputBox.ts";

// Codex draws its prompt as `»` instead of `›` at ultra effort. While that row was
// not recognised, the box never read as empty and every parked message waited forever.
const RULE = "─".repeat(30);
const screen = (content: string, dim: boolean) =>
  [
    "• Done.",
    "",
    RULE,
    `» ${content}`,
    RULE,
    "  gpt-5.5 ultra · /repo/alpha",
    "  ← for agents · ? for shortcuts",
  ].map((text) => ({
    text,
    cells: [...text].map((ch, i) => ({
      ch,
      dim: dim && i > 0 && text.startsWith("»"),
      inverse: false,
      colored: false,
    })),
  }));

describe("codex at ultra effort", () => {
  it("reads the placeholder after » as an empty box", () => {
    expect(classifyComposer(screen("Ask Codex to do anything", true), "codex").kind).toBe("empty");
  });
  it("still protects a draft after »", () => {
    expect(classifyComposer(screen("a draft", false), "codex").kind).toBe("draft");
  });
  it("finds the input box", () => {
    expect(findInputBoxTop(screen("a draft", false).map((row) => row.text))).toBe(2);
  });
});
