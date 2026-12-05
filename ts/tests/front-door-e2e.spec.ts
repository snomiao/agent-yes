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
    const r = spawnSync("bun", args, { cwd: REPO, encoding: "utf8", timeout: 290_000 });
    if (r.status !== 0) console.error(r.stderr?.slice(-8000));
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
  }, 300_000);
});
