import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ayScript, ayScriptOnPath } from "./ayScript.ts";
import { cacheBinRoots, isPackageCommand } from "./rustBinary.ts";

type Env = Record<string, string | undefined>;
const require = createRequire(import.meta.url);
const launcher = require("./nativeLauncher.cjs") as {
  COMMANDS: Record<string, { native: string; entry: string }>;
  ROOT_MARKER: string;
  BUNX_VERSION: number;
  platformKey(platform?: string, arch?: string): string;
  platformBinDir(root: string, version: string, key: string): string | null;
  jsEntry(root: string, command: string): string;
  commandDirs(root: string, env?: Env, platform?: string): string[];
  isScript(file: string): boolean;
  linkNative(opts: { root: string; binDir: string; nativeDir: string; env?: Env }): string[];
  cacheBinRoot(env?: Env, platform?: string): string;
  commandCopyDir(cacheRoot: string, version: string, root: string): string;
  bunxTarget(buf: Buffer): { path: string; shebang: boolean } | null;
  directBunx(relPath: string): Buffer;
  retargetBun(shimDir: string, command: string, launcher: string, exe: string): boolean;
  npmShims(shimDir: string, command: string, exe: string): Record<string, string>;
  retargetNpm(shimDir: string, command: string, launcher: string, exe: string): boolean;
  retargetWindows(opts: {
    root: string;
    binDir: string;
    nativeDir: string;
    version: string;
    env?: Env;
  }): string[];
};

const repo = path.join(import.meta.dirname, "..");
const LAUNCHER = readFileSync(path.join(import.meta.dirname, "nativeLauncher.cjs"), "utf8");
const VERSION = "1.2.3";
const KEY = launcher.platformKey();
const unix = process.platform !== "win32";

const tmps: string[] = [];
afterEach(() => {
  for (const dir of tmps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ay-launcher-"));
  tmps.push(dir);
  return dir;
}

function write(file: string, content: string | Buffer, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
}

function placeFile(src: string, dest: string) {
  mkdirSync(path.dirname(dest), { recursive: true });
  try {
    linkSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    chmodSync(dest, 0o755);
  }
}

/** Stand-in JavaScript that prints what it was started with. */
const PROBE = `console.log(JSON.stringify({ entry: process.argv[1], args: process.argv.slice(2) }));\n`;

/**
 * A bun global install on Linux/macOS, as `bun i -g agent-yes` lays it out:
 *   <home>/.bun/install/global/node_modules/agent-yes          the package
 *   <home>/.bun/install/global/node_modules/agent-yes-<key>    its platform package
 *   <home>/.bun/bin/ay -> ../install/global/node_modules/agent-yes/dist/bin/ay   (and ayrs)
 */
function bunGlobal(opts: { binary?: string; ayrs?: string; platformVersion?: string } = {}) {
  const home = tmp();
  const modules = path.join(home, ".bun/install/global/node_modules");
  const root = path.join(modules, "agent-yes");
  const binDir = path.join(root, "dist/bin");
  write(path.join(root, "package.json"), JSON.stringify({ name: "agent-yes", version: VERSION }));
  write(path.join(binDir, "package.json"), JSON.stringify({ type: "commonjs" }));
  write(path.join(root, "dist/agent-yes.js"), PROBE);
  write(path.join(root, "dist/ayrs.js"), PROBE);
  const bunBin = path.join(home, ".bun/bin");
  mkdirSync(bunBin, { recursive: true });
  for (const command of ["ay", "ayrs"]) {
    write(path.join(binDir, command), LAUNCHER, 0o755);
    if (unix) symlinkSync(path.join(binDir, command), path.join(bunBin, command));
  }
  const nativeDir = path.join(modules, `agent-yes-${KEY}`, "bin");
  if (opts.binary) {
    write(
      path.join(nativeDir, "..", "package.json"),
      JSON.stringify({ name: "agent-yes", version: opts.platformVersion ?? `${VERSION}-${KEY}` }),
    );
    placeFile(opts.binary, path.join(nativeDir, "agent-yes-native"));
    if (opts.ayrs) placeFile(opts.ayrs, path.join(nativeDir, "ayrs"));
  }
  return {
    home,
    root,
    binDir,
    bunBin,
    nativeDir,
    native: path.join(nativeDir, "agent-yes-native"),
  };
}

describe("nativeLauncher helpers", () => {
  it("names platforms the way the platform packages do", () => {
    expect(launcher.platformKey("linux", "x64")).toBe("linux-x64");
    expect(launcher.platformKey("android", "arm64")).toBe("linux-arm64");
    expect(launcher.platformKey("win32", "x64")).toBe("win32-x64");
  });

  it("is the launcher of ay and ayrs only", () => {
    expect(launcher.COMMANDS).toEqual({
      ay: { native: "agent-yes-native", entry: "agent-yes.js" },
      ayrs: { native: "ayrs", entry: "ayrs.js" },
    });
    const { root } = bunGlobal();
    expect(launcher.jsEntry(root, "ay")).toBe(path.join(root, "dist/agent-yes.js"));
    expect(launcher.jsEntry(root, "ayrs")).toBe(path.join(root, "dist/ayrs.js"));
  });

  it("is where package.json `bin` points ay and ayrs, and nothing else", () => {
    const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")) as {
      bin: Record<string, string>;
    };
    const launched = Object.keys(pkg.bin).filter((c) => pkg.bin[c] === `./dist/bin/${c}`);
    expect(launched.sort()).toEqual(Object.keys(launcher.COMMANDS).sort());
    // agent-yes, cy and the *-yes commands are the TypeScript wrapper.
    expect(pkg.bin["agent-yes"]).toBe("./dist/agent-yes.js");
    expect(pkg.bin.cy).toBe("./dist/cy.js");
    expect(pkg.bin["claude-yes"]).toBe("./dist/claude-yes.js");
  });

  it("takes only a platform package of exactly this version", () => {
    const fake = path.join(tmp(), "fake-binary");
    write(fake, "\x7fELF", 0o755);
    const g = bunGlobal({ binary: fake });
    expect(launcher.platformBinDir(g.root, VERSION, KEY)).toBe(g.nativeDir);
    const stale = bunGlobal({ binary: fake, platformVersion: `1.2.2-${KEY}` });
    expect(launcher.platformBinDir(stale.root, VERSION, KEY)).toBeNull();
    expect(launcher.platformBinDir(bunGlobal().root, VERSION, KEY)).toBeNull();
  });

  it("finds bun's and npm's command dirs", () => {
    const bun = path.resolve("/h/.bun/install/global/node_modules/agent-yes");
    expect(launcher.commandDirs(bun, {})).toContain(path.resolve("/h/.bun/bin"));
    const npm = path.resolve("/usr/local/lib/node_modules/agent-yes");
    expect(launcher.commandDirs(npm, {}, "linux")).toContain(path.resolve("/usr/local/bin"));
    // npm on Windows puts the shims in the prefix itself: <prefix>\node_modules\agent-yes.
    const winNpm = path.resolve("/x/AppData/Roaming/npm/node_modules/agent-yes");
    expect(launcher.commandDirs(winNpm, {}, "win32")).toContain(
      path.resolve("/x/AppData/Roaming/npm"),
    );
    expect(launcher.commandDirs(path.resolve("/repo/alpha"), {})).toEqual([]);
  });

  it.skipIf(!unix)("replaces only launchers that are linked as commands", () => {
    const fake = path.join(tmp(), "fake-binary");
    write(fake, "\x7fELF not a script", 0o755);
    const fakeAyrs = path.join(tmp(), "fake-ayrs");
    write(fakeAyrs, "\x7fELF ayrs", 0o755);
    const g = bunGlobal({ binary: fake, ayrs: fakeAyrs });
    // ayrs reached through a shell-script shim (as pnpm writes it): it must stay a script.
    rmSync(path.join(g.bunBin, "ayrs"));
    write(path.join(g.bunBin, "ayrs"), `#!/bin/sh\nexec bun "${g.binDir}/ayrs" "$@"\n`);
    const opts = { root: g.root, binDir: g.binDir, nativeDir: g.nativeDir, env: {} };
    expect(launcher.linkNative(opts)).toEqual(["ay"]);
    expect(statSync(path.join(g.binDir, "ay")).ino).toBe(statSync(g.native).ino);
    expect(launcher.isScript(path.join(g.binDir, "ayrs"))).toBe(true);
    // Run again: nothing left to do.
    expect(launcher.linkNative(opts)).toEqual([]);
  });

  it.skipIf(!unix)("links ayrs to the platform package's ayrs", () => {
    const fake = path.join(tmp(), "fake-binary");
    write(fake, "\x7fELF runner", 0o755);
    const fakeAyrs = path.join(tmp(), "fake-ayrs");
    write(fakeAyrs, "\x7fELF ayrs", 0o755);
    const g = bunGlobal({ binary: fake, ayrs: fakeAyrs });
    const opts = { root: g.root, binDir: g.binDir, nativeDir: g.nativeDir, env: {} };
    expect(launcher.linkNative(opts).sort()).toEqual(["ay", "ayrs"]);
    expect(readFileSync(path.join(g.binDir, "ayrs"), "utf8")).toBe("\x7fELF ayrs");
  });
});

describe("Windows command copies", () => {
  it("use the cache root ts/rustBinary.ts uses, so old versions are collected", () => {
    const envs: Env[] = [
      { AGENT_YES_CACHE_DIR: "/c/ay", HOME: "/h" },
      { XDG_CACHE_HOME: "/x", HOME: "/h" },
      { HOME: "/h", USERPROFILE: "/u" },
      { USERPROFILE: "/u", LOCALAPPDATA: "/l" },
      { LOCALAPPDATA: "/l" },
      {},
    ];
    for (const env of envs) {
      for (const platform of ["win32", "linux"] as const) {
        expect(launcher.cacheBinRoot(env, platform)).toBe(
          cacheBinRoots(env as NodeJS.ProcessEnv, platform)[0],
        );
      }
    }
  });

  it("keep one dir per version and install", () => {
    const root = path.resolve("/x/npm/node_modules/agent-yes");
    const dir = launcher.commandCopyDir("/cache", VERSION, root);
    expect(path.dirname(dir)).toBe(path.join("/cache", VERSION));
    expect(path.basename(dir)).toMatch(/^commands-[0-9a-f]{12}$/);
    // Windows paths compare without case.
    expect(launcher.commandCopyDir("/cache", VERSION, root.toUpperCase())).toBe(dir);
    const other = path.resolve("/x/.bun/install/global/node_modules/agent-yes");
    expect(launcher.commandCopyDir("/cache", VERSION, other)).not.toBe(dir);
    expect(launcher.commandCopyDir("/cache", "1.2.4", root)).not.toBe(dir);
  });
});

/** A `.bunx` with a shebang, encoded as bun's BinLinkingShim does (format version 5). */
function shebangBunx(binPath: string, program: string, args = ""): Buffer {
  const lead = Buffer.from(binPath, "utf16le");
  const quote = Buffer.from('"\0', "utf16le");
  const prog = Buffer.from(program, "utf16le");
  const nul = Buffer.from("\0", "utf16le");
  const rest = Buffer.from(`${args} `, "utf16le");
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32LE(lead.length, 0);
  lengths.writeUInt32LE(prog.length + 2 + rest.length, 4);
  const flags = Buffer.alloc(2);
  // is_node_or_bun, has_shebang, version 5.
  flags.writeUInt16LE(0b101 | (launcher.BUNX_VERSION << 4), 0);
  return Buffer.concat([lead, quote, prog, nul, rest, lengths, flags]);
}

describe("bun's .bunx shims", () => {
  const rel = path.join("install", "global", "node_modules", "agent-yes", "dist", "bin", "ay");

  it("read the target of a shebang and of a direct shim", () => {
    expect(launcher.bunxTarget(shebangBunx(rel, "bun"))).toEqual({ path: rel, shebang: true });
    const direct = launcher.directBunx(path.join("..", "cache", "ay.exe"));
    expect(launcher.bunxTarget(direct)).toEqual({
      path: path.join("..", "cache", "ay.exe"),
      shebang: false,
    });
    // The direct form: target, '"', NUL, then flags with no shebang bit.
    expect(direct.readUInt16LE(direct.length - 2)).toBe(launcher.BUNX_VERSION << 4);
  });

  it("leave a format they do not know alone", () => {
    const other = shebangBunx(rel, "bun");
    other.writeUInt16LE(0b101 | (2738 << 4), other.length - 2);
    expect(launcher.bunxTarget(other)).toBeNull();
    // An absolute target: older shims reject it, so it is never written or read.
    const absolute = launcher.directBunx("C:\\x\\ay.exe");
    absolute.writeUInt16LE((launcher.BUNX_VERSION << 4) | 0b1000, absolute.length - 2);
    expect(launcher.bunxTarget(absolute)).toBeNull();
    expect(launcher.bunxTarget(Buffer.from("garbage"))).toBeNull();
  });

  it("point a shim that starts the launcher at the copy, relative to its parent dir", () => {
    const home = tmp();
    const shimDir = path.join(home, ".bun", "bin");
    const launcherFile = path.join(home, ".bun", rel);
    const exe = path.join(home, ".cache", "agent-yes", "bin", VERSION, "commands-x", "ay.exe");
    write(path.join(shimDir, "ay.bunx"), shebangBunx(rel, "bun"));
    expect(launcher.retargetBun(shimDir, "ay", launcherFile, exe)).toBe(true);
    const target = launcher.bunxTarget(readFileSync(path.join(shimDir, "ay.bunx")))!;
    expect(target.shebang).toBe(false);
    expect(path.isAbsolute(target.path)).toBe(false);
    expect(path.resolve(path.join(home, ".bun"), target.path)).toBe(exe);
    // Already pointing there.
    expect(launcher.retargetBun(shimDir, "ay", launcherFile, exe)).toBe(true);
  });

  it("leave a shim of another program alone", () => {
    const home = tmp();
    const shimDir = path.join(home, ".bun", "bin");
    const otherRel = path.join("install", "global", "node_modules", "other", "cli.js");
    const original = shebangBunx(otherRel, "node");
    write(path.join(shimDir, "ay.bunx"), original);
    const exe = path.join(home, "cache", "ay.exe");
    expect(launcher.retargetBun(shimDir, "ay", path.join(home, ".bun", rel), exe)).toBe(false);
    expect(readFileSync(path.join(shimDir, "ay.bunx"))).toEqual(original);
    expect(launcher.retargetBun(shimDir, "ayrs", path.join(home, ".bun", rel), exe)).toBe(false);
  });
});

/** npm's cmd-shim output for `bun <target>`, abridged to what identifies the target. */
function cmdShim(target: string) {
  const win = target.split("/").join("\\");
  return {
    cmd:
      `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\n` +
      `CALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\bun.exe" (\r\n  SET "_prog=%dp0%\\bun.exe"\r\n) ELSE (\r\n` +
      `  SET "_prog=bun"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n` +
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${win}" %*\r\n`,
    ps1:
      `#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n` +
      `& "bun$exe"  "$basedir/${target}" $args\nexit $LASTEXITCODE\n`,
    sh: `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec bun  "$basedir/${target}" "$@"\n`,
  };
}

describe("npm's shims", () => {
  // Built with path.join, so the shim dir and the launcher use this OS's separator.
  function npmGlobal() {
    const prefix = tmp();
    const root = path.join(prefix, "node_modules", "agent-yes");
    const launcherFile = path.join(root, "dist", "bin", "ay");
    const shim = cmdShim("node_modules/agent-yes/dist/bin/ay");
    write(path.join(prefix, "ay.cmd"), shim.cmd);
    write(path.join(prefix, "ay.ps1"), shim.ps1);
    write(path.join(prefix, "ay"), shim.sh);
    return { prefix, root, launcherFile };
  }

  it("end the batch file the way npm's do, so Ctrl+C asks nothing", () => {
    const shimDir = path.join(tmp(), "npm");
    const exe = path.join(shimDir, "..", "cache 100%", "ay.exe");
    const shims = launcher.npmShims(shimDir, "ay", exe);
    expect(shims["ay.cmd"]).toContain(
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "${exe.replace("%", "%%")}" %*\r\n`,
    );
    expect(shims["ay.ps1"]).toContain(`$exe = '${exe}'`);
    expect(shims["ay.ps1"]).toContain("exit $LASTEXITCODE");
    expect(shims.ay).toContain(`exec "$basedir/../cache 100%/ay.exe" "$@"`);
    // A quote in a PowerShell literal is doubled.
    expect(launcher.npmShims(shimDir, "ay", path.join(shimDir, "o'brien.exe"))["ay.ps1"]).toContain(
      "o''brien.exe'",
    );
  });

  it("rewrite the .cmd, .ps1 and sh shims that start the launcher", () => {
    const { prefix, launcherFile } = npmGlobal();
    const exe = path.join(path.dirname(prefix), "cache", "ay.exe");
    expect(launcher.retargetNpm(prefix, "ay", launcherFile, exe)).toBe(true);
    const shims = launcher.npmShims(prefix, "ay", exe);
    expect(readFileSync(path.join(prefix, "ay.cmd"), "utf8")).toBe(shims["ay.cmd"]);
    expect(readFileSync(path.join(prefix, "ay.ps1"), "utf8")).toBe(shims["ay.ps1"]);
    expect(readFileSync(path.join(prefix, "ay"), "utf8")).toBe(shims.ay);
    expect(launcher.retargetNpm(prefix, "ay", launcherFile, exe)).toBe(true);
  });

  it("leave shims of other packages alone", () => {
    const prefix = tmp();
    const shim = cmdShim("node_modules/other/cli.js");
    write(path.join(prefix, "ay.cmd"), shim.cmd);
    const launcherFile = path.join(prefix, "node_modules", "agent-yes", "dist", "bin", "ay");
    const exe = path.join(prefix, "x.exe");
    expect(launcher.retargetNpm(prefix, "ay", launcherFile, exe)).toBe(false);
    expect(readFileSync(path.join(prefix, "ay.cmd"), "utf8")).toBe(shim.cmd);
    expect(launcher.retargetNpm(prefix, "ayrs", launcherFile, exe)).toBe(false);
  });

  it("start copies of the binaries outside the package", () => {
    const { prefix, root, launcherFile } = npmGlobal();
    write(path.join(prefix, "ayrs.cmd"), cmdShim("node_modules/agent-yes/dist/bin/ayrs").cmd);
    write(path.join(root, "package.json"), JSON.stringify({ name: "agent-yes", version: VERSION }));
    const nativeDir = path.join(prefix, "node_modules", "agent-yes-win32-x64", "bin");
    write(path.join(nativeDir, "agent-yes-native.exe"), "MZ runner");
    write(path.join(nativeDir, "ayrs.exe"), "MZ ayrs");
    const cache = path.join(tmp(), "cache");
    const env = { AGENT_YES_CACHE_DIR: cache };
    const opts = { root, binDir: path.dirname(launcherFile), nativeDir, version: VERSION, env };

    expect(launcher.retargetWindows(opts).sort()).toEqual(["ay", "ayrs"]);
    const copies = launcher.commandCopyDir(path.join(cache, "bin"), VERSION, root);
    expect(copies.startsWith(path.join(cache, "bin", VERSION))).toBe(true);
    expect(readFileSync(path.join(copies, "ay.exe"), "utf8")).toBe("MZ runner");
    expect(readFileSync(path.join(copies, "ayrs.exe"), "utf8")).toBe("MZ ayrs");
    // The native ay finds its package through this file (rs/src/front_door.rs).
    expect(readFileSync(path.join(copies, launcher.ROOT_MARKER), "utf8")).toBe(root);
    expect(readFileSync(path.join(prefix, "ay.cmd"), "utf8")).toContain(
      `"${path.join(copies, "ay.exe")}" %*`,
    );
    expect(readFileSync(path.join(prefix, "ayrs.cmd"), "utf8")).toContain(
      `"${path.join(copies, "ayrs.exe")}" %*`,
    );
    // Nothing of the binary is left inside the package.
    expect(existsSync(path.join(path.dirname(launcherFile), "ay.exe"))).toBe(false);

    // The next run (a reinstall put the launcher back) reuses the copy.
    write(path.join(prefix, "ay.cmd"), cmdShim("node_modules/agent-yes/dist/bin/ay").cmd);
    const before = statSync(path.join(copies, "ay.exe")).mtimeMs;
    expect(launcher.retargetWindows(opts).sort()).toEqual(["ay", "ayrs"]);
    expect(statSync(path.join(copies, "ay.exe")).mtimeMs).toBe(before);
  });

  it("are left alone when no shim is known", () => {
    const prefix = tmp();
    const root = path.join(prefix, "node_modules", "agent-yes");
    const nativeDir = path.join(prefix, "node_modules", "agent-yes-win32-x64", "bin");
    write(path.join(nativeDir, "agent-yes-native.exe"), "MZ runner");
    const env = { AGENT_YES_CACHE_DIR: path.join(tmp(), "cache") };
    const binDir = path.join(root, "dist", "bin");
    expect(launcher.retargetWindows({ root, binDir, nativeDir, version: VERSION, env })).toEqual(
      [],
    );
  });
});

describe("isPackageCommand", () => {
  it("tells the npm ayrs command from an ayrs binary", () => {
    const g = bunGlobal();
    expect(isPackageCommand(path.join(g.binDir, "ayrs"))).toBe(true);
    if (unix) expect(isPackageCommand(path.join(g.bunBin, "ayrs"))).toBe(true);
    // Windows shims.
    expect(isPackageCommand(path.join(g.home, "npm", "ayrs.cmd"))).toBe(true);
    const shimDir = path.join(g.home, "bunbin");
    write(path.join(shimDir, "ayrs.exe"), "MZ shim");
    write(path.join(shimDir, "ayrs.bunx"), "");
    expect(isPackageCommand(path.join(shimDir, "ayrs.exe"))).toBe(true);
    // A cargo install.
    const cargo = path.join(g.home, ".cargo", "bin", "ayrs");
    write(cargo, "\x7fELF", 0o755);
    expect(isPackageCommand(cargo)).toBe(false);
  });
});

describe("ayScript", () => {
  it("maps a command in dist/bin to its JavaScript", () => {
    const { root, binDir } = bunGlobal();
    expect(ayScript(path.join(binDir, "ay"))).toBe(path.join(root, "dist/agent-yes.js"));
    expect(ayScript(path.join(binDir, "ayrs"))).toBe(path.join(root, "dist/ayrs.js"));
  });

  it.skipIf(!unix)("resolves `ay` on PATH, or falls back", () => {
    const { root, bunBin } = bunGlobal();
    vi.stubGlobal("Bun", { which: () => path.join(bunBin, "ay") });
    try {
      expect(ayScriptOnPath()).toBe(path.join(root, "dist/agent-yes.js"));
      vi.stubGlobal("Bun", { which: () => null });
      expect(ayScriptOnPath("/repo/alpha/dist/agent-yes.js")).toBe("/repo/alpha/dist/agent-yes.js");
      expect(ayScriptOnPath()).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves anything else alone", () => {
    expect(ayScript("/nowhere/ay")).toBe("/nowhere/ay");
    const id = (p: string) => p;
    expect(ayScript("C:/Users/alice/.bun/bin/ay.exe", id)).toBe("C:/Users/alice/.bun/bin/ay.exe");
    expect(ayScript("/repo/alpha/dist/agent-yes.js", id)).toBe("/repo/alpha/dist/agent-yes.js");
  });
});

// End to end with the real binary: the first run of `ay` links `ay` and
// `ayrs`, and later runs are the native binaries; `ay` answers --version and
// hands the rest back to the same JavaScript. Needs bun on PATH (the
// launcher's #! line) and a built runner (CI builds rs/target/release before
// the tests).
const builtBinary = [
  process.env.AGENT_YES_TEST_NATIVE_BIN,
  path.join(repo, "rs/target/release/agent-yes"),
  path.join(repo, "rs/target/debug/agent-yes"),
].find((p): p is string => Boolean(p && existsSync(p)));
const hasBun = (() => {
  try {
    execFileSync("bun", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!unix || !builtBinary || !hasBun)("installed commands (native binary)", () => {
  const env = (extra: NodeJS.ProcessEnv) => ({
    ...process.env,
    AGENT_YES_NO_UPDATE: "1",
    ...extra,
  });
  const run = (file: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    execFileSync(file, args, { encoding: "utf8", env: env(extra) });
  const runAll = (file: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(file, args, { encoding: "utf8", env: env(extra) });
  function fakeAyrs() {
    // A binary that prints its arguments (not a #! script, which the launcher
    // would take for one of its own files).
    const file = path.join(tmp(), "ayrs");
    copyFileSync("/bin/echo", file);
    chmodSync(file, 0o755);
    return file;
  }

  it("becomes the native binary after the first run and hands back to the same JavaScript", () => {
    const g = bunGlobal({ binary: builtBinary, ayrs: fakeAyrs() });
    const ay = path.join(g.bunBin, "ay");
    const entry = path.join(g.root, "dist/agent-yes.js");
    expect(launcher.isScript(path.join(g.binDir, "ay"))).toBe(true);

    // First run: the launcher links, then runs the JavaScript itself.
    expect(JSON.parse(run(ay, ["ls", "x"]))).toEqual({ entry, args: ["ls", "x"] });
    expect(launcher.isScript(path.join(g.binDir, "ay"))).toBe(false);
    expect(statSync(path.join(g.binDir, "ay")).ino).toBe(statSync(g.native).ino);
    expect(lstatSync(ay).isSymbolicLink()).toBe(true);
    // ayrs was linked in the same run, to the platform package's ayrs.
    expect(launcher.isScript(path.join(g.binDir, "ayrs"))).toBe(false);
    expect(run(path.join(g.bunBin, "ayrs"), ["serve", "--port", "0"]).trim()).toBe(
      "serve --port 0",
    );

    // Later runs: the binary hands back to the same file, with the same args.
    expect(JSON.parse(run(ay, ["ls", "x"]))).toEqual({ entry, args: ["ls", "x"] });
    expect(JSON.parse(run(ay, ["claude", "--", "hi there"]))).toEqual({
      entry,
      args: ["claude", "--", "hi there"],
    });
    // --version is answered natively, as versionString() prints it.
    expect(run(ay, ["--version"]).trim()).toBe(`agent-yes v${VERSION} (bun)`);
    expect(run(ay, ["-v"]).trim()).toBe(`agent-yes v${VERSION} (bun)`);
    // ...unless turned off.
    expect(JSON.parse(run(ay, ["--version"], { AGENT_YES_NO_NATIVE_FRONT: "1" }))).toEqual({
      entry,
      args: ["--version"],
    });
    // The trace says who answered.
    const trace = { AGENT_YES_NATIVE_TRACE: "1" };
    expect(runAll(ay, ["--version"], trace).stderr).toBe("agent-yes-native: answered\n");
    expect(runAll(ay, ["ls"], trace).stderr).toBe(`agent-yes-native: handing back to ${entry}\n`);
  });

  it("finds its package through a package-root file, as the Windows copy does", () => {
    const g = bunGlobal({ binary: builtBinary });
    // The Windows layout on this OS: the binary in a cache dir, the package named beside it.
    const copies = path.join(g.home, "cache", "agent-yes", "bin", VERSION, "commands-x");
    placeFile(builtBinary!, path.join(copies, "ay"));
    write(path.join(copies, launcher.ROOT_MARKER), g.root);
    const ay = path.join(copies, "ay");
    expect(run(ay, ["--version"]).trim()).toMatch(new RegExp(`^agent-yes v${VERSION} \\(`));
    expect(JSON.parse(run(ay, ["ls"]))).toEqual({
      entry: path.join(g.root, "dist/agent-yes.js"),
      args: ["ls"],
    });
  });

  it("keeps the exit code of the JavaScript", () => {
    const g = bunGlobal({ binary: builtBinary });
    write(path.join(g.root, "dist/agent-yes.js"), "process.exit(7);\n");
    const ay = path.join(g.bunBin, "ay");
    for (let i = 0; i < 2; i++) expect(runAll(ay, ["ls"]).status).toBe(7);
    expect(launcher.isScript(path.join(g.binDir, "ay"))).toBe(false);
  });

  it("stays JavaScript without a platform package of this version, or when told to", () => {
    for (const g of [
      bunGlobal(),
      bunGlobal({ binary: builtBinary, platformVersion: `0.0.1-${KEY}` }),
    ]) {
      const ay = path.join(g.bunBin, "ay");
      run(ay, ["ls"]);
      run(ay, ["ls"]);
      expect(launcher.isScript(path.join(g.binDir, "ay"))).toBe(true);
    }
    const g = bunGlobal({ binary: builtBinary });
    run(path.join(g.bunBin, "ay"), ["ls"], { AGENT_YES_NO_NATIVE_LINK: "1" });
    expect(launcher.isScript(path.join(g.binDir, "ay"))).toBe(true);
  });
});
