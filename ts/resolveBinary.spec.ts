import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isExecutableFile,
  resolveOnPath,
  resolveOnWindowsPath,
  splitWindowsPath,
  resolveProgram,
} from "./resolveBinary.ts";

// Issue #138: a cwd entry named like the agent CLI used to shadow the real
// binary inside portable-pty (reached via bun-pty), killing the forked child
// with "fatal runtime error: assertion failed: output.write(&bytes).is_ok()".
// Resolution must consult PATH only, and only accept runnable files.

const isWindows = process.platform === "win32";
const root = mkdtempSync(path.join(os.tmpdir(), "ay-resolve-"));

// resolveOnPath takes an injected probe, so these run on every platform —
// including the Windows CI leg, where resolveProgram itself short-circuits.
describe("resolveOnPath", () => {
  const binDir = path.join(root, "bin");
  const real = path.join(binDir, "ayfake");
  // Only `real` is runnable; anything else the walk considers must be rejected.
  const isExec = (candidate: string) => candidate === real;

  it("returns the PATH entry that is actually runnable", () => {
    expect(resolveOnPath("ayfake", binDir, isExec)).toBe(real);
  });

  it("skips PATH entries that are not runnable and keeps walking", () => {
    const decoys = [path.join(root, "a"), path.join(root, "b")].join(path.delimiter);
    expect(resolveOnPath("ayfake", `${decoys}${path.delimiter}${binDir}`, isExec)).toBe(real);
  });

  it("does not treat an empty PATH entry as the cwd", () => {
    expect(resolveOnPath("ayfake", `${path.delimiter}${binDir}`, isExec)).toBe(real);
  });

  it("passes through a name that already contains a separator", () => {
    expect(resolveOnPath(`.${path.sep}ayfake`, binDir, isExec)).toBe(`.${path.sep}ayfake`);
    expect(resolveOnPath("/usr/bin/env", binDir, isExec)).toBe("/usr/bin/env");
  });

  it("throws a command-not-found error the auto-install path recognises", () => {
    // ts/core/spawner.ts isCommandNotFoundError() keys off these substrings.
    expect(() => resolveOnPath("ay-nope", binDir, isExec)).toThrow(/ENOENT/);
    expect(() => resolveOnPath("ay-nope", binDir, isExec)).toThrow(/command not found/);
  });
});

describe("isExecutableFile", () => {
  const dir = path.join(root, "probe");
  mkdirSync(dir, { recursive: true });

  it("accepts a runnable file", () => {
    // Windows has no exec bit — access(X_OK) succeeds for any existing file
    // there, which is the intended behaviour (PATHEXT decides executability).
    const exe = path.join(dir, "ayexe");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    expect(isExecutableFile(exe)).toBe(true);
  });

  it("rejects a directory named like the CLI", () => {
    const asDir = path.join(dir, "aydir");
    mkdirSync(asDir, { recursive: true });
    expect(isExecutableFile(asDir)).toBe(false);
  });

  it("rejects a path that does not exist", () => {
    expect(isExecutableFile(path.join(dir, "ay-missing"))).toBe(false);
  });

  // Symlink creation needs elevation on Windows, and there is no exec bit there.
  it.skipIf(isWindows)("rejects a symlink pointing at a directory", () => {
    const target = path.join(dir, "aydir");
    const link = path.join(dir, "aylink");
    symlinkSync(target, link);
    expect(isExecutableFile(link)).toBe(false);
  });

  it.skipIf(isWindows)("rejects a non-executable file", () => {
    const dud = path.join(dir, "aydud");
    writeFileSync(dud, "not executable");
    chmodSync(dud, 0o644);
    expect(isExecutableFile(dud)).toBe(false);
  });
});

describe("resolveProgram", () => {
  // Both platform arms matter on both CI legs, so drive process.platform
  // directly rather than skipping half the behaviour on each OS.
  function withPlatform(value: string, fn: () => void) {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...original, value });
    try {
      fn();
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  }

  it("passes a name it cannot find through on Windows", () => {
    withPlatform("win32", () => {
      expect(resolveProgram("ay-definitely-missing", `C:\\nonexistent`)).toBe(
        "ay-definitely-missing",
      );
    });
  });

  it("resolves against the real filesystem via PATH elsewhere", () => {
    const binDir = path.join(root, "realbin");
    mkdirSync(binDir, { recursive: true });
    const exe = path.join(binDir, "ayreal");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    // A same-named directory next to it must NOT win: only PATH is consulted.
    mkdirSync(path.join(root, "ayreal"), { recursive: true });
    withPlatform("linux", () => {
      expect(resolveProgram("ayreal", binDir)).toBe(exe);
    });
  });

  it("falls back to the process PATH, and to none at all", () => {
    const original = process.env.PATH;
    try {
      withPlatform("linux", () => {
        expect(() => resolveProgram("ay-definitely-missing")).toThrow(/command not found/);
        delete process.env.PATH;
        expect(() => resolveProgram("ay-definitely-missing")).toThrow(/command not found/);
      });
    } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
    }
  });
});

// The win32-arm64 hand check: npm's bin directory holds an extensionless sh
// shim `claude` next to `claude.cmd` (and a test's bin held `claude` next to
// `claude.exe`). portable-pty took the extensionless file and every agent start
// failed with "PTY spawn failed"; the lookup must skip it, as cmd.exe does.
describe("resolveOnWindowsPath", () => {
  const files =
    (...names: string[]) =>
    (candidate: string) =>
      names.includes(candidate);

  it("skips an extensionless file for the program next to it", () => {
    const exists = files("C:\\bin\\claude", "C:\\bin\\claude.exe");
    expect(resolveOnWindowsPath("claude", "C:\\bin", undefined, exists)).toBe(
      "C:\\bin\\claude.exe",
    );
  });

  it("takes npm's .cmd shim over its sh shim", () => {
    const exists = files("C:\\npm\\claude", "C:\\npm\\claude.cmd", "C:\\npm\\claude.ps1");
    expect(resolveOnWindowsPath("claude", "C:\\npm", ".COM;.EXE;.BAT;.CMD", exists)).toBe(
      "C:\\npm\\claude.cmd",
    );
  });

  it("goes by PATH order first, then PATHEXT order", () => {
    const exists = files("C:\\a\\claude.cmd", "C:\\b\\claude.exe", "C:\\a\\claude.exe");
    expect(resolveOnWindowsPath("claude", ";C:\\a;C:\\b", ".COM;.EXE;.BAT;.CMD", exists)).toBe(
      "C:\\a\\claude.exe",
    );
  });

  it("takes a name spelled with its extension as it is", () => {
    const exists = files("C:\\bin\\claude.exe");
    expect(resolveOnWindowsPath("claude.exe", "C:\\bin", undefined, exists)).toBe(
      "C:\\bin\\claude.exe",
    );
  });

  it("reads a quoted PATH directory, spaces and semicolons included, as Rust does", () => {
    const exists = files("C:\\Program Files\\tools\\claude.cmd", "C:\\odd;dir\\claude.exe");
    expect(resolveOnWindowsPath("claude", '"C:\\Program Files\\tools"', undefined, exists)).toBe(
      "C:\\Program Files\\tools\\claude.cmd",
    );
    expect(resolveOnWindowsPath("claude", 'C:\\x;"C:\\odd;dir";C:\\y', undefined, exists)).toBe(
      "C:\\odd;dir\\claude.exe",
    );
    // PATH before PATHEXT, and the extensionless file skipped, inside quotes too.
    const both = files("C:\\q d\\claude", "C:\\q d\\claude.cmd", "C:\\later\\claude.exe");
    expect(resolveOnWindowsPath("claude", '"C:\\q d";C:\\later', undefined, both)).toBe(
      "C:\\q d\\claude.cmd",
    );
  });

  it("splits PATH on semicolons outside quotes and drops the quotes", () => {
    expect(splitWindowsPath('C:\\a;"C:\\b c";"C:\\d;e";;C:\\f')).toEqual([
      "C:\\a",
      "C:\\b c",
      "C:\\d;e",
      "",
      "C:\\f",
    ]);
    expect(splitWindowsPath("")).toEqual([""]);
  });

  it("passes a path through and finds nothing for a missing name", () => {
    expect(resolveOnWindowsPath("C:\\x\\claude", "C:\\bin", undefined, () => false)).toBe(
      "C:\\x\\claude",
    );
    expect(resolveOnWindowsPath("claude", "C:\\bin", undefined, () => false)).toBeUndefined();
  });
});
