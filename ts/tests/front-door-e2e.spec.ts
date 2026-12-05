/**
 * Runs the front door's end-to-end script (tests/front-door/e2e.ts) on Linux
 * and macOS: the comparison of two JavaScript legs with its control, when a
 * release build of the runner exists (the Linux legs of the matrix build one),
 * and on Linux the entry check, which runs sampled decisions of
 * tests/fixtures/front-door/decisions.jsonl through the built entry under bun.
 * Pull request B adds the native leg (`--native <binary>`).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Report, failuresOf } from "../../tests/front-door/e2e.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNNER = path.join(REPO, "rs", "target", "release", "agent-yes");
const SCRIPT = path.join(REPO, "tests", "front-door", "e2e.ts");
const BUILT = existsSync(path.join(REPO, "dist", "agent-yes.js"));
const hasRunner = existsSync(RUNNER);
const runs = process.platform !== "win32" && BUILT && (hasRunner || process.platform === "linux");

describe.skipIf(!runs)("front door: end to end, JavaScript against JavaScript", () => {
  it("passes: the comparison with its control, and the entry check", () => {
    const args = hasRunner
      ? [SCRIPT, "--native", "none", "--runner", RUNNER]
      : [SCRIPT, "--native", "none", "--only", "entry"];
    const r = spawnSync("bun", args, { cwd: REPO, encoding: "utf8", timeout: 590_000 });
    if (r.status !== 0) console.error(r.stderr?.slice(-8000));
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
  }, 600_000);
});

describe("front door: what fails the end-to-end comparison", () => {
  const clean = (): Report => ({
    platform: "linux-x64",
    bun: "1.4.0",
    version: "1.0.0",
    differences: [],
    control: { differences: [{ item: "5 process tree", detail: "bun stays above the agent" }] },
    dotEnv: { probesHoldIt: [true, true] },
    nodeEnv: { production: [], test: [] },
    rawVariable: { exit: [0, 0], value: [null, null] },
    version_: { lines: ["v", "v"], throughLink: ["v", "v"] },
    direct: { differences: [] },
    entry: null,
  });

  it("passes a clean report", () => {
    expect(failuresOf(clean())).toEqual([]);
  });

  it("fails on a difference under NODE_ENV, or a NODE_ENV run that is missing (item 9)", () => {
    const r = clean();
    r.nodeEnv.production = [{ item: "3 transcript", detail: "a debug line" }];
    delete r.nodeEnv.test;
    expect(failuresOf(r)).toEqual([
      "NODE_ENV=production: item 3 transcript: a debug line (T8 must drop its NODE_ENV exception, docs/front-door.md)",
      "NODE_ENV=test was not compared",
    ]);
  });
});
