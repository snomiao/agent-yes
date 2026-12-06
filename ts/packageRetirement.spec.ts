import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { DEPRECATION, retireClaudeYes } from "../.github/scripts/retire-claude-yes.mjs";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function fixture(overrides = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "ay-retire-"));
  roots.push(root);
  const file = path.join(root, "package.json");
  const original = JSON.stringify({ name: "agent-yes", version: "1.2.3", ...overrides });
  writeFileSync(file, original);
  return { root, file, original };
}
function missing() {
  return Object.assign(new Error("registry version missing"), {
    stdout: JSON.stringify({ error: { code: "E404" } }),
  });
}

describe("the final legacy package release (all npm calls injected)", () => {
  it("publishes the compatibility version before deprecating and restores the manifest", () => {
    const f = fixture();
    const calls: string[][] = [];
    retireClaudeYes({
      ...f,
      log: () => {},
      run: (args: string[]) => {
        calls.push(args);
        if (args[0] === "view" && args[2] === "deprecated") return "";
        if (args[0] === "view") throw missing();
        if (args[0] === "publish")
          expect(JSON.parse(readFileSync(f.file, "utf8")).name).toBe("claude-yes");
        return "";
      },
    });
    expect(calls.map((x) => x[0])).toEqual(["view", "view", "publish", "deprecate"]);
    expect(calls.at(-1)).toEqual(["deprecate", "claude-yes@*", DEPRECATION]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });

  it("never publishes the legacy package again after registry deprecation", () => {
    const f = fixture();
    const calls: string[][] = [];
    retireClaudeYes({
      ...f,
      log: () => {},
      run: (args: string[]) => {
        calls.push(args);
        return JSON.stringify(DEPRECATION);
      },
    });
    expect(calls).toEqual([["view", "claude-yes@latest", "deprecated", "--json"]]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });

  it("finishes deprecation on retry without republishing an existing final version", () => {
    const f = fixture();
    const calls: string[][] = [];
    retireClaudeYes({
      ...f,
      log: () => {},
      run: (args: string[]) => {
        calls.push(args);
        return args[2] === "deprecated" ? "" : args[0] === "view" ? '"1.2.3"' : "";
      },
    });
    expect(calls.map((x) => x[0])).toEqual(["view", "view", "deprecate"]);
  });

  it("fails closed on unreadable registry state", () => {
    const f = fixture();
    let calls = 0;
    expect(() =>
      retireClaudeYes({
        ...f,
        run: () => {
          calls++;
          throw new Error("registry unavailable");
        },
      }),
    ).toThrow("registry unavailable");
    expect(calls).toBe(1);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });

  it.each(["{}", "true", '"invalid JSON'])(
    "refuses malformed registry deprecation metadata %s",
    (metadata) => {
      const f = fixture();
      let calls = 0;
      expect(() =>
        retireClaudeYes({
          ...f,
          run: () => {
            calls++;
            return metadata;
          },
        }),
      ).toThrow();
      expect(calls).toBe(1);
    },
  );

  it("does not treat an auth failure or mismatched version as a missing package", () => {
    for (const reply of [
      () => {
        throw Object.assign(new Error("auth"), { stdout: '{"error":{"code":"E401"}}' });
      },
      () => '"9.9.9"',
    ]) {
      const f = fixture();
      const calls: string[][] = [];
      expect(() =>
        retireClaudeYes({
          ...f,
          run: (args: string[]) => {
            calls.push(args);
            return args[2] === "deprecated" ? "" : reply();
          },
        }),
      ).toThrow();
      expect(calls.map((x) => x[0])).toEqual(["view", "view"]);
    }
  });

  it("surfaces deprecation failure after restoring the canonical manifest", () => {
    const f = fixture();
    expect(() =>
      retireClaudeYes({
        ...f,
        log: () => {},
        run: (args: string[]) => {
          if (args[2] === "deprecated") return "";
          if (args[0] === "view") throw missing();
          if (args[0] === "deprecate") throw new Error("deprecation failed");
          return "published";
        },
      }),
    ).toThrow("deprecation failed");
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });

  it("does not deprecate after a failed publish and restores exact manifest bytes", () => {
    const f = fixture();
    const calls: string[][] = [];
    expect(() =>
      retireClaudeYes({
        ...f,
        run: (args: string[]) => {
          calls.push(args);
          if (args[2] === "deprecated") return "";
          if (args[0] === "view") throw missing();
          throw new Error("publish failed");
        },
      }),
    ).toThrow("publish failed");
    expect(calls.map((x) => x[0])).toEqual(["view", "view", "publish"]);
    expect(readFileSync(f.file, "utf8")).toBe(f.original);
  });

  it.each([{ name: "claude-yes" }, { version: "1.2.3-beta.1" }])(
    "rejects an invalid release checkout %j",
    (overrides) => {
      const f = fixture(overrides);
      expect(() =>
        retireClaudeYes({
          ...f,
          run: () => {
            throw new Error("must not run");
          },
        }),
      ).toThrow("stable agent-yes");
    },
  );
});

it("retires only from stable releases and never republishes the legacy beta", () => {
  const doc = YAML.parse(readFileSync(".github/workflows/release.yml", "utf8"));
  const step = doc.jobs.release.steps.find((s: any) => s.run?.includes("retire-claude-yes.mjs"));
  expect(step.if).toBe(
    "steps.get_tag.outputs.tag != '' && !contains(steps.get_tag.outputs.tag, '-')",
  );
  expect(JSON.stringify(doc.jobs["publish-beta"])).not.toContain("claude-yes");
});
