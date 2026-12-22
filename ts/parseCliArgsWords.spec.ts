import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./parseCliArgs.ts";

const parse = (...args: string[]) =>
  parseCliArgs(["bun", "ay", ...args], undefined, { quiet: true });

describe("bare prompt words (`ay codex explain all those msgs`)", () => {
  it("joins every bare word after the CLI name into one prompt", () => {
    const config = parse("codex", "explain", "all", "those", "msgs");
    expect(config.cli).toBe("codex");
    expect(config.prompt).toBe("explain all those msgs");
    expect(config.cliArgs).toEqual([]);
  });

  it("--cli <name> keeps the first bare word (it was dropped as if it named the CLI)", () => {
    const config = parse("--cli", "codex", "explain", "all", "those", "msgs");
    expect(config.cli).toBe("codex");
    expect(config.prompt).toBe("explain all those msgs");
    expect(config.nativeArgs).toEqual(["explain", "all", "those", "msgs"]);
  });

  it("--cli <name> keeps numeric-looking first words verbatim ('1.0', '0')", () => {
    for (const first of ["1.0", "0"]) {
      const config = parse("--cli", "codex", first, "hello");
      expect(config.cli).toBe("codex");
      expect(config.prompt).toBe(`${first} hello`);
      expect(config.cliArgs).toEqual([]);
      expect(config.nativeArgs).toEqual([first, "hello"]);
    }
  });

  it("--cli=<name> keeps the first bare word too, and flags after it still reach the CLI", () => {
    const config = parse("--cli=codex", "explain", "--search", "x");
    expect(config.cli).toBe("codex");
    expect(config.prompt).toBe("explain");
    expect(config.cliArgs).toEqual(["--search", "x"]);
  });

  it("ay's own flags before --cli are still consumed", () => {
    const config = parse("-y", "--cli", "codex", "hello", "world");
    expect(config.skipPermissions).toBe(true);
    expect(config.prompt).toBe("hello world");
  });

  it("a bare word after a flag-like token is that flag's value (documented, unchanged)", () => {
    const config = parse("codex", "--full-auto", "explain", "all");
    expect(config.cliArgs).toEqual(["--full-auto", "explain"]);
    expect(config.prompt).toBe("all");
  });
});
