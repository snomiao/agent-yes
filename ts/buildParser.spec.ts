import { afterEach, describe, expect, it, vi } from "vitest";
import { agentYesFlagNames, buildParser, parseCliArgs } from "./parseCliArgs.ts";

// ts/parseCliArgs.ts builds one yargs instance and parses with it. The
// instance and the names of its options are exported for what has to know the
// launcher's own flags without running a command line (the reference
// implementation of the native front door). They must be the launcher's: so
// every claim here is checked against what parseCliArgs itself does.
// (ts/parseCliArgs.spec.ts holds the parsing cases; vitest.config.ts leaves
// that file out of this suite.)

afterEach(() => {
  vi.restoreAllMocks();
});

/** What parseCliArgs warns about for `argv`, and what it returns. */
function parsed(argv: string[]) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = parseCliArgs(argv);
    return { config, warnings: warn.mock.calls.map((call) => String(call[0])) };
  } finally {
    warn.mockRestore();
  }
}

describe("agentYesFlagNames", () => {
  const names = agentYesFlagNames();

  it("lists canonical names and aliases, each once and without dashes", () => {
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => name.startsWith("-"))).toEqual([]);
    for (const name of ["timeout", "t", "idle-timeout", "yes", "y", "rust", "stream", "cli"])
      expect(names, name).toContain(name);
    // yargs' own two are among them: the launcher parses them as flags too.
    expect(names).toContain("help");
    expect(names).toContain("version");
  });

  it("is the same list on every call", () => {
    expect(agentYesFlagNames()).toEqual(names);
  });

  // The launcher warns when one of its own flags stands after the CLI name,
  // where it goes to the CLI instead. It knows its flags from the same names.
  it("names exactly the flags the launcher takes for its own", () => {
    for (const name of names) {
      for (const flag of [`--${name}`, `--no-${name}`, `--${name}=1`]) {
        const { warnings } = parsed(["bun", "/x/dist/agent-yes.js", "claude", flag]);
        expect(warnings.length, flag).toBe(1);
        expect(warnings[0], flag).toContain(`${flag}: agent-yes flags must come BEFORE`);
      }
    }
    for (const flag of ["--model", "--no-such-flag", "--output-format=stream-json", "-c"]) {
      expect(parsed(["bun", "/x/dist/agent-yes.js", "claude", flag]).warnings, flag).toEqual([]);
    }
  });
});

describe("buildParser", () => {
  it("defines the same options for every command line", () => {
    const optionsOf = (argv: string[]) => {
      const options = (
        buildParser(argv) as unknown as {
          getOptions(): { alias: Record<string, string[]>; key: Record<string, unknown> };
        }
      ).getOptions();
      return [
        ...new Set([...Object.entries(options.alias).flat(2), ...Object.keys(options.key)]),
      ].sort();
    };
    const expected = [...agentYesFlagNames()].sort();

    expect(optionsOf(["bun", "/x/dist/agent-yes.js", "claude"])).toEqual(expected);
    expect(optionsOf(["bun", "/x/dist/claude-yes.js", "--timeout", "5s"])).toEqual(expected);
    expect(optionsOf(["bun", "/x/dist/cy.js"])).toEqual(expected);
  });

  it("is the instance parseCliArgs parses with", () => {
    const argv = ["bun", "/x/dist/agent-yes.js", "--timeout", "5s", "-y", "codex", "--", "go"];
    const direct = buildParser(argv).parseSync();
    const { config, warnings } = parsed(argv);

    expect(direct.timeout).toBe("5s");
    expect(direct.yes).toBe(true);
    // It stops at the first word that is no option: the rest is the CLI's.
    expect(direct._).toEqual(["codex", "--", "go"]);
    expect(config.exitOnIdle).toBe(5000);
    expect(config.skipPermissions).toBe(true);
    expect(config.cli).toBe("codex");
    expect(config.prompt).toBe("go");
    expect(warnings).toEqual([]);
  });

  it("takes the CLI from the name the command was started under", () => {
    expect(buildParser(["bun", "/x/dist/claude-yes.js"]).parseSync().cli).toBe("claude");
    expect(buildParser(["bun", "/x/dist/agent-yes.js"]).parseSync().cli).toBeUndefined();
  });

  it("parses nothing by itself, and stays quiet when asked to", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("the parser must not end the process");
    }) as never);

    // --help would print the usage page and exit, were it parsed the plain way.
    const argv = ["bun", "/x/dist/agent-yes.js", "--help"];
    buildParser(argv);
    const config = parseCliArgs(argv, undefined, { quiet: true });

    expect(config.cli).toBeUndefined();
    expect(out).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});
