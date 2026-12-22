import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// The decisions of the hand checks (tests/hand-checks/checks.sh) kept in
// tests/hand-checks/rules.sh, run in bash as checks.sh runs them, with the
// versions checks.sh itself defaults to. The checks run only by hand on
// published betas, so a wrong verdict would otherwise show there first.
const checks = readFileSync("tests/hand-checks/checks.sh", "utf8");
const pinned = (name: string) => checks.match(new RegExp(`^${name}=(\\S+)`, "m"))![1]!;
const FIX669 = pinned("FIX669");
const PLAIN = checks.match(/^PLAIN=\$\{PLAIN_STABLE:-(\S+)\}/m)![1]!;

const dir = mkdtempSync(path.join(os.tmpdir(), "ay-hand-checks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function rule(script: string, ...args: string[]) {
  const r = spawnSync("bash", ["-c", `. "$RULES"; ${script}`, "bash", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      RULES: path.resolve("tests/hand-checks/rules.sh"),
      TOOLS: path.resolve("tests/hand-checks/tools.mjs"),
      FIX669,
    },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

describe.skipIf(process.platform === "win32")("the hand checks' rules", () => {
  it("default to a plain version before #669", () => {
    expect(PLAIN).toBe("1.320.2");
    expect(rule('vge "$1" "$FIX669" && echo yes || echo no', PLAIN).out).toBe("no");
  });

  describe("build_for: the candidate has a build for this platform", () => {
    // The optional dependencies of a candidate with the win32-arm64 package,
    // and of one before it (1.324.1's).
    const withArm64 = JSON.stringify({
      systray2: "^2.1.4",
      "agent-yes-win32-x64": "npm:agent-yes@1.325.0-win32-x64",
      "agent-yes-win32-arm64": "npm:agent-yes@1.325.0-win32-arm64",
    });
    const before = JSON.stringify({
      systray2: "^2.1.4",
      "agent-yes-win32-x64": "npm:agent-yes@1.324.1-win32-x64",
    });
    const buildFor = (key: string, deps: string) => rule('build_for "$1" "$2"', key, deps).out;

    it("on the five platforms every native beta has a build for", () => {
      for (const key of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"])
        expect(buildFor(key, ""), key).toBe("1");
    });

    it("on win32-arm64 where the candidate ships agent-yes-win32-arm64, and not before", () => {
      expect(buildFor("win32-arm64", withArm64)).toBe("1");
      expect(buildFor("win32-arm64", before)).toBe("0");
      expect(buildFor("win32-arm64", "")).toBe("0");
    });

    it("on no other platform", () => {
      expect(buildFor("freebsd-x64", withArm64)).toBe("0");
    });
  });

  // H6 under pnpm: the start that updates from plain stable to N+1 is plain
  // stable's to its end (no restart), and plain stable before #669 cannot
  // start an agent on win32-arm64. That is the plain version's known failure,
  // and the next start, N+1's, is checked instead. It is judged on the plain
  // version: a candidate that ships the win32-arm64 build changes nothing in
  // that first start.
  describe("h6_old_start_failed", () => {
    const N1 = "1.325.0";
    const output = (name: string, text: string) => {
      const file = path.join(dir, name);
      writeFileSync(file, text);
      return file;
    };
    const failed = output(
      "h6-run.out",
      `Updated to ${N1}\n[agent-yes] v${N1} runs from the next start\nPTY spawn failed: os error 193\n`,
    );
    const started = output(
      "h6-run-ok.out",
      `Updated to ${N1}\n[agent-yes] v${N1} runs from the next start\n`,
    );
    const known = (manager: string, key: string, plain: string, file: string) =>
      rule('h6_old_start_failed "$@" && echo known || echo not', manager, key, plain, N1, file).out;

    it("is the known failure of plain stable under pnpm on win32-arm64, for a candidate with a build", () => {
      expect(
        rule('build_for win32-arm64 "$1"', JSON.stringify({ "agent-yes-win32-arm64": "x" })).out,
      ).toBe("1");
      expect(known("pnpm", "win32-arm64", PLAIN, failed)).toBe("known");
    });

    it("is no known failure where the plain version has #669, or a runner, or restarts", () => {
      expect(known("pnpm", "win32-arm64", "1.324.1", failed)).toBe("not");
      expect(known("pnpm", "win32-x64", PLAIN, failed)).toBe("not");
      expect(known("npm", "win32-arm64", PLAIN, failed)).toBe("not");
      expect(known("bun", "win32-arm64", PLAIN, failed)).toBe("not");
    });

    it("is no known failure when the start did not fail", () => {
      expect(known("pnpm", "win32-arm64", PLAIN, started)).toBe("not");
    });
  });
});
