import { describe, expect, it } from "vitest";
import { invokedCliName, legacyAliasNotice } from "./invokedCli.ts";
import pkg from "../package.json";

// argv[1] is the invoked binary path; argv[0] is the runtime (node/bun).
const argv = (bin: string) => ["/usr/bin/bun", bin];

describe("invokedCliName", () => {
  it("resolves cli-bound aliases to their agent", () => {
    expect(invokedCliName(argv("/root/.bun/bin/cy"))).toBe("claude");
    expect(invokedCliName(argv("/usr/local/bin/claude-yes"))).toBe("claude");
    expect(invokedCliName(argv("/usr/local/bin/codex-yes"))).toBe("codex");
    expect(invokedCliName(argv("/usr/local/bin/dsh-legacy-yes"))).toBe("dsh-legacy");
  });

  it("returns undefined for the generic manager entry", () => {
    expect(invokedCliName(argv("/root/.bun/bin/ay"))).toBeUndefined();
    expect(invokedCliName(argv("/usr/local/bin/agent-yes"))).toBeUndefined();
    expect(invokedCliName(argv("/path/to/cli"))).toBeUndefined();
  });

  it("ignores the .js / .ts extension the wrapper bins carry", () => {
    expect(invokedCliName(argv("/app/dist/cy.js"))).toBe("claude");
    expect(invokedCliName(argv("/app/dist/codex-yes.js"))).toBe("codex");
    expect(invokedCliName(argv("/app/dist/agent-yes.js"))).toBeUndefined();
  });

  it("is undefined when argv[1] is missing", () => {
    expect(invokedCliName(["/usr/bin/bun"])).toBeUndefined();
  });
});

describe("legacy alias migration", () => {
  it("keeps every published alias targeting its harness and names its replacement", () => {
    const aliases = Object.keys(pkg.bin).filter(
      (name) => name === "cy" || (name.endsWith("-yes") && name !== "agent-yes"),
    );
    expect(aliases.length).toBeGreaterThan(10);
    for (const name of aliases) {
      const args = argv(`/pkg/dist/${name}.js`);
      const cli = invokedCliName(args);
      expect(cli).toBeTruthy();
      expect(legacyAliasNotice(args)).toContain(`use 'ay ${cli}'`);
      expect(legacyAliasNotice(args)).toContain(`before '${cli}'`);
    }
  });

  it("does not deprecate the generic commands or the separate liagent tool", () => {
    for (const name of ["ay", "agent-yes", "cli", "liagent"])
      expect(legacyAliasNotice(argv(`/pkg/dist/${name}.js`))).toBeUndefined();
    expect(legacyAliasNotice(["bun"])).toBeUndefined();
  });
});
