import { expect, test } from "bun:test";
import { controlCodeFromName, isSubmitCode } from "./subcommands.ts";

test("native queued send stays Enter; immediate Alt+M and Ctrl+X Ctrl+S require an explicit code", () => {
  expect(controlCodeFromName("enter")).toBe("\r");
  for (const alias of ["alt-m", "alt+m"]) {
    expect(controlCodeFromName(alias)).toBe("\x1bm");
    expect(isSubmitCode(controlCodeFromName(alias))).toBe(true);
  }
  for (const alias of ["ctrl-x-ctrl-s", "ctrl+x+ctrl+s", "ctrl-x ctrl-s", "ctrl+x ctrl+s"]) {
    expect(controlCodeFromName(alias)).toBe("\x18\x13");
    expect(isSubmitCode(controlCodeFromName(alias))).toBe(true);
  }
  expect(controlCodeFromName("ctrl-x")).toBe("\x18");
  expect(controlCodeFromName("ctrl-s")).toBe("\x13");
  for (const code of ["esc", "ctrl-c", "ctrl-x", "ctrl-s", "tab", "none"])
    expect(isSubmitCode(controlCodeFromName(code))).toBe(false);
});
