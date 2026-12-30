import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import { isSubcommand } from "./subcommands.ts";
import {
  SLOW_START,
  cmdWake,
  parseWakeArgs,
  startDetached,
  wakeExit,
  type WakeDeps,
} from "./wake.ts";

let home: string;
let dir: string;
let stderr: string;
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ay-wake-")));
  dir = path.join(home, "alpha");
  mkdirSync(dir);
  vi.stubEnv("AGENT_YES_HOME", path.join(home, "ay"));
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((stderr += String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const agent = (pid: number, cwd: string, cli = "claude") => ({ pid, cwd, cli }) as GlobalPidRecord;

function world(live: GlobalPidRecord[] = [], over: Partial<WakeDeps> = {}) {
  const sent: [number, string][] = [];
  const started: { dir: string; args: string[] }[] = [];
  const deps: WakeDeps = {
    known: { claude: {}, codex: {}, bash: {} },
    isAgent: (cli) => cli !== "bash",
    live: async () => live,
    self: async () => null,
    send: async (r, prompt) => (sent.push([r.pid, prompt]), 0),
    start: async (dir, args) => {
      started.push({ dir, args });
      live.push(agent(9000 + started.length, dir, args[1]));
      return 0;
    },
    readStdin: async () => "from stdin",
    ...over,
  };
  return { sent, started, deps };
}

describe("parseWakeArgs", () => {
  it("joins the words after the cli into the prompt", () => {
    expect(parseWakeArgs([".", "claude", "run", "the tests"])).toEqual({
      dir: ".",
      cli: "claude",
      args: [],
      prompt: "run the tests",
    });
  });

  it("gives the cli what stands before --", () => {
    expect(parseWakeArgs([".", "codex", "--model", "m", "--", "--fix", "it"])).toEqual({
      dir: ".",
      cli: "codex",
      args: ["--model", "m"],
      prompt: "--fix it",
    });
  });

  it("refuses what it can't read safely", () => {
    expect(() => parseWakeArgs(["."])).toThrow("needs a directory and a cli");
    expect(() => parseWakeArgs([".", "claude"])).toThrow("needs a prompt");
    expect(() => parseWakeArgs([".", "claude", "--", " "])).toThrow("needs a prompt");
    expect(() => parseWakeArgs(["--cwd", "x", "claude", "hi"])).toThrow("come first");
    expect(() => parseWakeArgs([".", "claude", "--model", "m", "hi"])).toThrow("after --");
  });
});

describe("cmdWake", () => {
  it("starts one in the directory when none is running, passing the cli's args", async () => {
    const w = world([agent(1111, path.join(home, "beta")), agent(2222, dir, "codex")]);
    expect(await cmdWake([dir, "claude", "--model", "m", "--", "hi"], w.deps)).toBe(0);
    expect(w.started).toEqual([{ dir, args: ["--detach", "claude", "--model", "m", "--", "hi"] }]);
    expect(w.sent).toEqual([]);
  });

  it("'.' is the current directory", async () => {
    const w = world([agent(1111, realpathSync.native(process.cwd()))]);
    await cmdWake([".", "claude", "hi"], w.deps);
    expect(w.sent).toEqual([[1111, "hi"]]);
  });

  it("sends to every match, but not to subdirectories or itself", async () => {
    const w = world(
      [agent(1111, dir), agent(2222, dir), agent(3333, path.join(dir, "sub")), agent(4444, dir)],
      { self: async () => ({ pid: 4444 }) },
    );
    expect(await cmdWake([dir, "claude", "--model", "m", "--", "hi"], w.deps)).toBe(0);
    expect(w.sent).toEqual([
      [1111, "hi"],
      [2222, "hi"],
    ]);
    expect(w.started).toEqual([]);
    expect(stderr).toContain("not using: --model m");
  });

  it.skipIf(process.platform === "win32")("sees through a symlinked directory", async () => {
    const link = path.join(home, "link");
    symlinkSync(dir, link);
    const w = world([agent(1111, dir)]);
    await cmdWake([link, "claude", "hi"], w.deps);
    const v = world([agent(2222, link)]);
    await cmdWake([dir, "claude", "hi"], v.deps);
    expect([w.sent, v.sent]).toEqual([[[1111, "hi"]], [[2222, "hi"]]]);
  });

  it("two at once start one agent, and the second one's prompt still arrives", async () => {
    const live: GlobalPidRecord[] = [];
    const w = world(live);
    const start = w.deps.start;
    w.deps.start = async (...a) => {
      await new Promise((r) => setTimeout(r, 300));
      return start(...a);
    };
    const codes = await Promise.all([
      cmdWake([dir, "claude", "one"], w.deps),
      cmdWake([dir, "claude", "two"], w.deps),
    ]);
    expect(codes).toEqual([0, 0]);
    expect(w.started).toHaveLength(1);
    expect([w.started[0]!.args.at(-1), w.sent[0]![1]].sort()).toEqual(["one", "two"]);
  });

  it("one failed send doesn't stop the others, and shows in the exit code", async () => {
    const w = world([agent(1111, dir), agent(2222, dir)], {
      send: async (r) => {
        if (r.pid === 1111) throw new Error("gone");
        return 4;
      },
    });
    expect(await cmdWake([dir, "claude", "hi"], w.deps)).toBe(1);
    expect(stderr).toContain("pid 1111: gone");
    expect([wakeExit([0, 4]), wakeExit([4, 3]), wakeExit([0, 0])]).toEqual([4, 3, 0]);
  });

  it("reads the prompt from stdin for -", async () => {
    const w = world([agent(1111, dir)]);
    await cmdWake([dir, "claude", "-"], w.deps);
    expect(w.sent).toEqual([[1111, "from stdin"]]);
    w.deps.readStdin = async () => "";
    await expect(cmdWake([dir, "claude", "-"], w.deps)).rejects.toThrow("empty prompt");
  });

  it("refuses a missing directory, an unknown cli, a shell, and only itself", async () => {
    const w = world([agent(1111, dir)], { self: async () => ({ pid: 1111 }) });
    const run = (...a: string[]) => cmdWake(a, w.deps);
    await expect(run(path.join(home, "no"), "claude", "hi")).rejects.toThrow("not a directory");
    await expect(run(dir, "clod", "hi")).rejects.toThrow("not an agent cli (one of claude, codex)");
    await expect(run(dir, "bash", "hi")).rejects.toThrow("not an agent cli");
    await expect(run(dir, "claude", "hi")).rejects.toThrow("the one running this command");
    expect([w.sent, w.started]).toEqual([[], []]);
  });

  it("shows help", async () => {
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(await cmdWake(["--help"], world().deps)).toBe(0);
    expect(String(out.mock.calls[0]![0])).toContain("Usage: ay wake");
  });
});

describe("startDetached", () => {
  const run = (code: string, up = false) =>
    startDetached([process.execPath, "-e", code], dir, process.env, async () => up);
  const slow = `console.error("Agent pid 1111 spawned but never became addressable"); process.exit(1)`;

  it("passes the exit code on, and outwaits an agent that registers late", async () => {
    expect(await run("process.exit(0)")).toBe(0);
    expect(await run("process.exit(7)", true)).toBe(7);
    expect(await run(slow)).toBe(1);
    expect(await run(slow, true)).toBe(0);
  });

  it("knows the launcher's words for a slow start", () => {
    const cli = readFileSync(path.join(import.meta.dirname, "cli.ts"), "utf8");
    expect(SLOW_START.test(cli.replaceAll("${forkedPid}", "1111"))).toBe(true);
  });
});

it("is a manager command: `cy wake …` stays a prompt", () => {
  expect([isSubcommand("wake"), isSubcommand("wake", false)]).toEqual([true, false]);
});
