import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { gitLook } from "./gitLook.ts";
import { programInPath, system32, windowsPowerShell } from "./windowsPrograms.ts";

afterEach(() => vi.unstubAllEnvs());

describe("windowsPowerShell", () => {
  it("is the one of Windows itself, whatever is in the current directory", () => {
    vi.stubEnv("SystemRoot", path.resolve("/windows"));
    const { file, args } = windowsPowerShell("exit 0");
    expect(system32()).toBe(path.resolve("/windows/System32"));
    expect(file).toBe(path.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(args.at(-1)).toBe("exit 0");
  });

  it("does not get the modules of another PowerShell", () => {
    vi.stubEnv("PSModulePath", "/modules/of/7");
    vi.stubEnv("KEPT", "1");
    const { env } = windowsPowerShell("exit 0");
    expect(env.KEPT).toBe("1");
    expect(Object.keys(env).filter((name) => /^psmodulepath$/i.test(name))).toEqual([]);
  });
});

it.skipIf(process.platform === "win32")("programInPath leaves a name as it is", () => {
  expect(programInPath("git")).toBe("git");
});

describe.runIf(process.platform === "win32")("programInPath on Windows", () => {
  /** A directory with a git.exe of its own, which is another program. */
  let dir: string;
  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "ay-programs-")));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    copyFileSync(path.join(system32(), "where.exe"), path.join(dir, "git.exe"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("finds the user's git, and not the one of the directory where it starts", async () => {
    const git = programInPath("git");
    expect(path.isAbsolute(git) && existsSync(git)).toBe(true);
    expect(path.dirname(git)).not.toBe(dir);
    const top = await gitLook(["rev-parse", "--show-toplevel"], dir, 20_000);
    expect(top && realpathSync.native(top.trim())).toBe(dir);
  });

  it("takes a directory of PATH that is in quotes", () => {
    vi.stubEnv("PATH", `tools;"${dir}"`);
    expect(programInPath("git")).toBe(path.join(dir, "git.exe"));
  });

  it("gives a path also where there is no such program", () => {
    vi.stubEnv("PATH", dir);
    expect(programInPath("nothing")).toBe(path.join(system32(), "nothing.exe"));
  });
});
