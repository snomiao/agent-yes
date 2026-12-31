/**
 * Runs the front door's end-to-end script (tests/front-door/e2e.ts) on Linux
 * and macOS: the comparison of two JavaScript legs with its control, when a
 * release build of the runner exists (the Linux legs of the matrix build one),
 * and on Linux the entry check, which runs sampled decisions of
 * tests/fixtures/front-door/decisions.jsonl through the built entry under bun.
 * And, with the same release build as the native command `ay`, the native leg
 * against the JavaScript leg and the hand-back matrix (`--native <binary>`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type NativeReport,
  type Report,
  failuresOf,
  nativeFailuresOf,
  compareRuns,
  runOnce,
} from "../../tests/front-door/e2e.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNNER = path.join(REPO, "rs", "target", "release", "agent-yes");
const SCRIPT = path.join(REPO, "tests", "front-door", "e2e.ts");
const BUILT = existsSync(path.join(REPO, "dist", "agent-yes.js"));
const hasRunner = existsSync(RUNNER);
const runs = process.platform !== "win32" && BUILT && (hasRunner || process.platform === "linux");

it("compares timestamped sessions without hiding missing archives or extra sessions", () => {
  const layout = { T: "/tmp/fixture" } as Parameters<typeof compareRuns>[0];
  const leg = (name: string, stamp: string) =>
    ({
      leg: {
        name,
        home: `/tmp/fixture/${name}/home`,
        work: `/tmp/fixture/${name}/work`,
        bin: `/tmp/fixture/${name}/bin`,
      },
      r: {
        started: 1111,
        probe: null,
        code: 0,
        stdout: "",
        stderr: "",
        homeFiles: [],
        workFiles: [`.agent-yes/${stamp}.log`, `.agent-yes/${stamp}.session.json`],
        updateCache: null,
        updateCacheBefore: null,
        pids: [{ pid: 1111, log_file: `/tmp/fixture/${name}/work/.agent-yes/${stamp}.log` }],
      },
    }) as Parameters<typeof compareRuns>[1];
  const a = leg("a", "20220202.020202.000Z"),
    b = leg("b", "20220202.020203.000Z");
  expect(compareRuns(layout, a, b)).toEqual([]);
  b.r.workFiles.push(".agent-yes/20220202.020204.000Z.log");
  expect(compareRuns(layout, a, b).map((d) => d.item)).toContain("4 work files");
  b.r.workFiles.pop();
  b.r.workFiles[0] = ".agent-yes/20220202.020203.000Z.raw.log";
  expect(compareRuns(layout, a, b).map((d) => d.item)).toContain("4 work files");
});

it.skipIf(process.platform === "win32")(
  "puts no file into a directory that the run removes",
  async () => {
    const T = mkdtempSync(path.join(tmpdir(), "e2e-removes-"));
    const files = async (removesCwd: boolean) => {
      const cwd = path.join(T, `removes-${removesCwd}`);
      const argv = ["/bin/sh", "-c", "sleep 0.2; ls -A"];
      const env = { PATH: "/usr/bin:/bin" };
      return (await runOnce({ argv, env, cwd, home: T, tty: false, noAgent: true, removesCwd }))
        .stdout;
    };
    try {
      expect(await files(true)).toBe("");
      expect(await files(false)).toBe("stop-pid\n");
    } finally {
      rmSync(T, { recursive: true, force: true });
    }
  },
);

it("does not take the build number of a CI version or a limit for a pid", () => {
  const layout = { T: "/tmp/fixture" } as Parameters<typeof compareRuns>[0];
  const run = (name: string, started: number) =>
    ({
      leg: {
        name,
        home: `/tmp/fixture/${name}/home`,
        work: `/tmp/fixture/${name}/work`,
        bin: `/tmp/fixture/${name}/bin`,
      },
      r: {
        started,
        probe: {
          ppid: started,
          ancestors: [],
          env: {},
          limits: { RLIMIT_NPROC: [1111, 1666] },
        },
        code: 0,
        stdout: `agent-yes v1.2.3-ci.1111\npid ${started}`,
        stderr: "",
        homeFiles: [],
        workFiles: [],
        updateCache: null,
        updateCacheBefore: null,
        pids: [],
        timedOut: false,
      },
    }) as Parameters<typeof compareRuns>[1];
  expect(compareRuns(layout, run("a", 1111), run("b", 2222))).toEqual([]);
  const limited = run("b", 2222);
  limited.r.probe!.limits.RLIMIT_NPROC = [1112, 1666];
  expect(compareRuns(layout, run("a", 1111), limited).map((d) => d.item)).toContain("1 probe");
});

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

describe.skipIf(!runs || !hasRunner)("front door: end to end, the native command", () => {
  it("passes: the native leg against the JavaScript leg, and the hand-back matrix", () => {
    const r = spawnSync("bun", [SCRIPT, "--native", RUNNER], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 290_000,
    });
    if (r.status !== 0) console.error(r.stderr?.slice(-8000));
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
  }, 300_000);
});

describe("front door: what fails the native comparison", () => {
  const clean = (): NativeReport => ({
    platform: "linux-x64",
    bun: "1.4.0",
    version: "1.0.0",
    differences: [{ run: "ay claude", differences: [] }],
    native: [{ run: "ay claude", problems: [] }],
    control: { differences: [{ item: "5 process tree", detail: "bun stays above the agent" }] },
    dotEnv: { reason: "env-files", probesHoldIt: [true, true] },
    nodeEnv: { production: [], test: [] },
    dyld: null,
    rawVariable: { reason: "env-not-utf8", jsValue: "\ufffd\ufffd" },
    version_: {
      js: ["agent-yes v1.0.0 (bun) ts; agents run in rust (release)", "agent-yes v1.0.0 (bun) ts"],
      native: ["agent-yes v1.0.0 (bun) rust (release)", "agent-yes v1.0.0 (bun) rust (release)"],
    },
    matrix: [{ row: "all clear", problem: null }],
    relink: null,
  });

  it("passes a clean report", () => {
    expect(nativeFailuresOf(clean())).toEqual([]);
  });

  it("fails on a native start that handed back, a label that differs, a matrix row", () => {
    const r = clean();
    r.native[0]!.problems.push("handed back (bun-env) where it should have started natively");
    r.version_.native[0] = "agent-yes v1.0.0 (npm) rust (release)";
    r.matrix[0]!.problem = "handed back";
    r.dotEnv.reason = null;
    expect(nativeFailuresOf(r)).toEqual([
      "ay claude: item 6: handed back (bun-env) where it should have started natively",
      "item 7: the native leg in a .env directory said null, not env-files",
      'item 8: "agent-yes v1.0.0 (bun) ts; agents run in rust (release)" != "agent-yes v1.0.0 (npm) rust (release)"',
      "matrix: all clear: handed back",
    ]);
  });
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
