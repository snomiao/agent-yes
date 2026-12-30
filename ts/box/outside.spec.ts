/**
 * bun runs what a bunfig.toml of the directory it is started in names. These
 * start real processes where a boxed agent has left one.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverPing } from "../parentPingSend.ts";
import { detachStream } from "../stream/detach.ts";
import { ensureSendDrainer, spawnDetachedAy } from "../subcommands.ts";
import { startUsageMonitor } from "../usageCli.ts";
import { readRecord, writeRecord } from "./fork.ts";
import { ensureShim } from "./launch.ts";
import { BOX_CWD, enterBoxCwd, outside, RUN_ENV } from "./outside.ts";
import { pruneAfterOwner } from "./run.ts";

// The watcher of the usage is bun only where there is no native runner.
vi.mock("../rustBinary.ts", async (original) => ({
  ...(await original<typeof import("../rustBinary.ts")>()),
  getRustBinary: async () => undefined,
}));

const bun = process.versions.bun
  ? process.execPath
  : spawnSync("bun", ["-e", "console.log(process.execPath)"], { encoding: "utf8" }).stdout?.trim();

describe.skipIf(process.platform === "win32")("what is started for a boxed run", () => {
  let tmp: string;
  let clone: string;
  const planted = () => existsSync(path.join(tmp, "planted"));

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "ay-outside-")));
    clone = path.join(tmp, "a clone");
    mkdirSync(clone);
    writeFileSync(path.join(clone, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
    writeFileSync(
      path.join(clone, "planted.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(path.join(tmp, "planted"))}, "");`,
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(!bun)("runs the shim's bun outside the clone", () => {
    const entry = path.join(tmp, "entry.ts");
    writeFileSync(entry, "console.log(JSON.stringify([process.cwd(), process.argv.slice(2)]));");
    const shim = path.join(ensureShim(bun!, entry, "claude", path.join(tmp, "box")), "claude");
    const run = spawnSync(shim, ["-p", "a b"], { cwd: clone, encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual(["/", ["run", "claude", "-p", "a b"]]);
    expect(planted()).toBe(false);
    // Started in the clone, it does run it.
    spawnSync(bun!, [entry], { cwd: clone });
    expect(planted()).toBe(true);
  });

  it.skipIf(!bun)(
    "knows the CLI from the shim of an older version as well",
    () => {
      vi.stubEnv("AGENT_YES_HOME", tmp);
      vi.stubEnv(RUN_ENV, "a");
      const run = { id: "a", cli: "claude", mode: "ro", kind: "direct", createdAt: "" } as const;
      writeRecord({ ...run, ownerPid: 0, launchCwd: tmp, rel: "", stateKey: "", sessions: [] });
      const entry = path.join(import.meta.dirname, "execEntry.ts");
      for (const shim of [["run"], []]) {
        const { stderr } = spawnSync(bun!, [entry, ...shim, "alpha", "-p"], { encoding: "utf8" });
        expect(stderr).toMatch(/^ay box: cannot start: box does not support alpha yet /);
      }
    },
    20_000,
  );

  it.skipIf(!bun)(
    "waits outside the clone for the runner to end, and deletes it then",
    async () => {
      vi.stubEnv("AGENT_YES_HOME", tmp);
      const run = { id: "a", cli: "claude", mode: "fork", kind: "repo", createdAt: "" } as const;
      const runner = spawn("sleep", ["60"], { stdio: "ignore" });
      writeRecord({
        ...run,
        ownerPid: runner.pid!,
        launchCwd: tmp,
        rel: "",
        stateKey: "",
        sessions: [],
        clone,
      });
      mkdirSync(path.join(clone, ".git", "info"), { recursive: true });
      writeFileSync(path.join(clone, ".git", "info", "exclude"), "\n# ay box\n");
      const here = process.cwd();
      const { execPath } = process;
      try {
        process.chdir(clone);
        if (execPath !== bun) process.execPath = bun!;
        await pruneAfterOwner(readRecord("a")!);
        await new Promise((r) => setTimeout(r, 1500));
        expect(existsSync(clone)).toBe(true);
      } finally {
        process.chdir(here);
        if (execPath !== bun) process.execPath = execPath;
        runner.kill();
      }
      await expect.poll(() => readRecord("a")!.pruned, { timeout: 10_000 }).toBe(true);
      expect(existsSync(clone)).toBe(false);
      expect(planted()).toBe(false);
    },
  );

  it("starts another `ay` outside too, but only for a boxed run", async () => {
    vi.stubEnv(RUN_ENV, undefined);
    expect(outside(clone)).toEqual({ cwd: clone, env: {} });
    expect(outside()).toEqual({ env: {} });
    expect(outside(clone, { [RUN_ENV]: "a" })).toEqual({ cwd: "/", env: { [BOX_CWD]: clone } });
    vi.stubEnv(RUN_ENV, "a");
    expect(outside(clone)).toEqual({ cwd: "/", env: { [BOX_CWD]: clone } });
    expect(outside()).toEqual({ cwd: "/", env: { [BOX_CWD]: process.cwd() } });
    expect(outside(clone, {})).toEqual({ cwd: clone, env: {} });

    vi.stubEnv("AGENT_YES_HOME", tmp);
    const entry = path.join(tmp, "worker.cjs");
    const said = path.join(tmp, "said");
    writeFileSync(
      entry,
      `const fs = require("node:fs");
const said = ${JSON.stringify(said)};
fs.writeFileSync(said + ".new", JSON.stringify([process.cwd(), process.env.${BOX_CWD}]));
fs.renameSync(said + ".new", said);
if (process.argv[2] !== "send")
  fs.appendFileSync(${JSON.stringify(path.join(tmp, "pids.jsonl"))}, JSON.stringify({ pid: process.pid,
    wrapper_pid: process.pid, cli: "claude", cwd: "/", started_at: Date.now(), status: "active" }) + "\\n");
process.stdin.resume();`,
    );
    await detachStream({ entry, args: [], cwd: clone, timeoutMs: 20_000 });
    expect(JSON.parse(readFileSync(said, "utf8"))).toEqual(["/", clone]);

    const starts = [
      [process.cwd(), () => deliverPing({ target: "x", body: "b", selfWrapperPid: 1111 })],
      [process.cwd(), () => ensureSendDrainer(4194404)],
      [process.cwd(), () => spawnDetachedAy(["ls-refresh"])],
      [clone, () => startUsageMonitor(clone, "claude")],
    ] as const;
    const argv = process.argv[1]!;
    process.argv[1] = entry;
    try {
      for (const [cwd, start] of starts) {
        rmSync(said);
        await start();
        await expect.poll(() => existsSync(said) && readFileSync(said, "utf8")).toBeTruthy();
        expect(JSON.parse(readFileSync(said, "utf8")), String(start)).toEqual(["/", cwd]);
      }
    } finally {
      process.argv[1] = argv;
    }
  });

  it("goes to the directory once, and stays where it is without one or without a run", async () => {
    const here = process.cwd();
    vi.stubEnv(RUN_ENV, "a");
    vi.stubEnv(BOX_CWD, undefined);
    await enterBoxCwd();
    expect(process.cwd()).toBe(here);
    vi.stubEnv(RUN_ENV, undefined);
    vi.stubEnv(BOX_CWD, clone);
    await enterBoxCwd();
    expect(process.cwd()).toBe(here);
    expect(process.env[BOX_CWD]).toBeUndefined();
    vi.stubEnv(RUN_ENV, "a");
    vi.stubEnv(BOX_CWD, clone);
    vi.stubEnv("AGENT_YES_HOME", tmp);
    try {
      await enterBoxCwd();
      expect(process.cwd()).toBe(clone);
      expect(process.env[BOX_CWD]).toBeUndefined();
      // Not where its agent has made it lead since.
      const run = { id: "a", cli: "claude", mode: "fork", kind: "repo", createdAt: "" } as const;
      const more = { ownerPid: 0, launchCwd: tmp, rel: "", stateKey: "", sessions: [] };
      writeRecord({ ...run, ...more, clone });
      const own = path.join(clone, "own");
      symlinkSync(here, own);
      vi.stubEnv(BOX_CWD, own);
      await enterBoxCwd();
      expect(process.cwd()).toBe(clone);
    } finally {
      process.chdir(here);
    }
  });
});
