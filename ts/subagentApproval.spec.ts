import { describe, expect, it } from "vitest";
import { SubagentApproval } from "./subagentApproval.ts";

const card =
  "┃ worker needs approval for Bash\n┃ ● Bash(echo sample)\n┃ ctrl+k approve · alt+j manage";

describe("subagent approval shortcut", () => {
  it("emits only Ctrl+K and ignores unrelated redraws until the card clears", () => {
    const action = new SubagentApproval();
    expect(action.next(card, true)).toBe("\x0b");
    expect(action.next(`Running 2s\n${card}`, true)).toBeNull();
    expect(action.next(`Running 3s\n${card}`, true)).toBeNull();
    expect(action.next("> ", true)).toBeNull();
    expect(action.visible).toBe(false);
    expect(action.next(card, true)).toBe("\x0b");
  });

  it("supports the short footer and a different tool card", () => {
    const action = new SubagentApproval();
    expect(action.next(card, true)).toBe("\x0b");
    expect(action.next(card.replace("echo sample", "echo another"), true)).toBe("\x0b");
    expect(new SubagentApproval().next(card.replace(" · alt+j manage", ""), true)).toBe("\x0b");
  });

  it("respects manual mode and competing permission menus", () => {
    const action = new SubagentApproval();
    expect(action.next(card, false)).toBeNull();
    expect(action.visible).toBe(true);
    expect(action.next(card, true, true)).toBeNull();
    expect(action.next(card, true)).toBe("\x0b");
  });

  it("approves tall multi-line approval cards (>16 lines) once and ignores redraws", () => {
    const bodyLines = Array.from({ length: 33 }, (_, i) => `┃   line ${i + 1} of body`);
    const tallCard = [
      "┃ worker needs approval for Bash",
      '┃ ● Bash(gh pr create --title "example" --body "$(cat <<\'EOF\'',
      ...bodyLines,
      '┃ EOF\n┃ )")',
      "┃ ctrl+k approve · alt+j manage",
    ].join("\n");

    const action = new SubagentApproval();
    expect(action.next(tallCard, true)).toBe("\x0b");
    expect(action.visible).toBe(true);
    expect(action.next(`Running 2s\n${tallCard}`, true)).toBeNull();
    expect(action.next(`Running 3s\n${tallCard}`, true)).toBeNull();
    expect(action.next("> ", true)).toBeNull();
    expect(action.visible).toBe(false);
    expect(action.next(tallCard, true)).toBe("\x0b");
  });

  it("pairs each heading with its own footer when an earlier heading has no footer", () => {
    const screen = [
      "┃ old-worker needs approval for Bash",
      "┃ ● Bash(echo old)",
      "┃ new-worker needs approval for Bash",
      "┃ ● Bash(echo new)",
      "┃ ctrl+k approve · alt+j manage",
    ].join("\n");

    const action = new SubagentApproval();
    expect(action.next(screen, true)).toBe("\x0b");
    // Changing the earlier incomplete card must not re-approve the unchanged active card
    expect(action.next(screen.replace("echo old", "echo older"), true)).toBeNull();
  });

  it.each([
    "ctrl+k approve",
    "┃ ctrl+k approve · alt+j manage",
    "press ctrl+k approve · alt+j manage to continue",
    "Documentation: worker needs approval for Bash\nctrl+k approve",
    "┃ worker needs approval for Bash\n┃ ctrl+k approve quoted suffix",
  ])("ignores incomplete cards or quoted hints: %s", (screen) => {
    expect(new SubagentApproval().next(screen, true)).toBeNull();
  });
});
