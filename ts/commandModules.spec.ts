import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasRegistration,
  moduleArgs,
  requireCodexCloud,
  runModuleCommand,
} from "./commandModules.ts";
import { isSubcommand } from "./subcommands.ts";

const { launch, binary } = vi.hoisted(() => ({ launch: vi.fn(), binary: vi.fn() }));
vi.mock("node:child_process", async (actual) => ({
  ...(await actual<typeof import("node:child_process")>()),
  spawnSync: launch,
}));
vi.mock("./rustBinary.ts", async (actual) => ({
  ...(await actual<typeof import("./rustBinary.ts")>()),
  findRustBinary: binary,
}));

describe("trusted local commands", () => {
  let dir: string;
  const cwd = process.cwd();
  const ay = (...args: string[]) => moduleArgs(["bun", "agent-yes.js", ...args]);
  const register = (name: string) => writeFileSync(join(dir, "modules", name + ".json"), "{}");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ay-command-"));
    mkdirSync(join(dir, "modules"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("AGENT_YES_HOME", dir);
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("only recognizes a manager command in first position", async () => {
    expect(isSubcommand("mod", true)).toBe(true);
    expect(isSubcommand("mod", false)).toBe(false);
    expect(await ay()).toBeUndefined();
    expect(await ay("mod")).toEqual([]);
    const tail = ["--version", "--worktree=x", "--", "--help", "", "a b"];
    expect(await ay("mod", "run", "sample", ...tail)).toEqual(["run", "sample", ...tail]);
    expect(await ay("sample", ...tail)).toBeUndefined();
    register("sample");
    expect(await ay("sample", ...tail)).toEqual(["run", "sample", ...tail]);
    expect(await ay("--", "sample")).toBeUndefined();
    for (const alias of ["cy", "codex-yes.js"]) {
      expect(await moduleArgs(["bun", alias, "sample"])).toBeUndefined();
      expect(await moduleArgs(["bun", alias, "mod", "ls"])).toBeUndefined();
    }
  });

  it("routes the bundled Codex Cloud command without intercepting the native relay", async () => {
    expect(await ay("codex-cloud", "--help")).toEqual(["run", "codex-cloud", "--help"]);
    expect(() => requireCodexCloud()).not.toThrow();
    writeFileSync(join(dir, "modules", "codex-cloud.disabled"), "");
    expect(() => requireCodexCloud()).toThrow("ay mod add codex-cloud");
    rmSync(join(dir, "modules", "codex-cloud.disabled"));
    register("codex-cloud");
    expect(await ay("codex-cloud", "ls", "--json")).toEqual(["run", "codex-cloud", "ls", "--json"]);
    expect(await ay("--cli=codex-cloud", "--", "ls")).toBeUndefined();
    expect(await ay("--profile=dev", "codex-cloud", "--", "test")).toBeUndefined();
    expect(await ay("codex", "--", "codex-cloud")).toBeUndefined();
  });

  it("leaves built-ins, configured agents and legacy config to the existing dispatcher", async () => {
    for (const name of ["ls", "box", "codex", "sample"]) register(name);
    writeFileSync(".agent-yes.config.json", '{"clis":{"sample":{}}}');
    for (const name of ["ls", "box", "codex", "sample"]) expect(await ay(name)).toBeUndefined();
    register("extra");
    mkdirSync(".agent-yes");
    writeFileSync(".agent-yes/config.ts", 'throw Error("should never import")');
    expect(await ay("extra")).toBeUndefined();
    expect(await ay("mod", "run", "extra")).toEqual(["run", "extra"]);
  });

  it("ignores the repository and relative homes", async () => {
    register("sample");
    expect(hasRegistration("sample", dir, ".")).toBe(false);
    expect(hasRegistration("../sample")).toBe(false);
    expect(hasRegistration("sample", dir, join(dir, "absent"))).toBe(false);
    vi.stubEnv("AGENT_YES_HOME", undefined);
    expect(await ay("sample")).toBeUndefined();
    mkdirSync(join(dir, ".agent-yes", "modules"), { recursive: true });
    writeFileSync(join(dir, ".agent-yes", "modules", "sample.json"), "{}");
    expect(await ay("sample")).toEqual(["run", "sample"]);
  });

  it.skipIf(process.platform === "win32")(
    "uses only an installed runner with inherited stdio and propagates exits",
    async () => {
      const runner = join(dir, "runner");
      binary.mockReturnValue(runner);
      launch.mockReturnValueOnce({ status: 23 }).mockReturnValueOnce({ signal: "SIGTERM" });
      const args = ["run", "sample", "--version", "--"];
      expect(await runModuleCommand(args)).toBe(23);
      expect(binary).toHaveBeenCalledWith(false, { lookOnly: true });
      expect(launch).toHaveBeenCalledWith(
        runner,
        ["--cli=ay-mod-v1", "--", ...args],
        expect.objectContaining({ stdio: "inherit" }),
      );
      expect(await runModuleCommand(args)).toBe(143);
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves an explicit callback executable in charge",
    async () => {
      const launcher = join(dir, "custom launcher");
      vi.stubEnv("AGENT_YES_JS_CLI", launcher);
      vi.stubEnv("AGENT_YES_MOD_NODE", JSON.stringify(["/wrong/node", launcher]));
      binary.mockReturnValue(join(dir, "runner"));
      launch.mockReturnValueOnce({ status: 0 });
      expect(await runModuleCommand(["run", "sample"])).toBe(0);
      const { env } = launch.mock.calls[0]![2];
      expect(env.AGENT_YES_JS_CLI).toBe(launcher);
      expect(env.AGENT_YES_MOD_NODE).toBeUndefined();
    },
  );

  it("fails without a usable native worker, without treating arguments as prompts", async () => {
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    binary.mockReturnValue(undefined);
    expect(await runModuleCommand(["ls"])).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("ay mod:"));
    vi.stubEnv("AGENT_YES_HOME", ".");
    expect(await runModuleCommand(["ls"])).toBe(1);
    expect(launch).not.toHaveBeenCalled();
  });
});
