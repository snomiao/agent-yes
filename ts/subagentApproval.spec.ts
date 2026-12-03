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
