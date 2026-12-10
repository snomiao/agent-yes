import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  _setPlatformPackageFromForTesting,
  _setRunFromCopyForTesting,
  agentRuntime,
  cachedCopy,
  chmodExtractedBinaries,
  devBuildInfo,
  ensureExecutable,
  findInPlatformPackage,
  findRustBinary,
  gcOldBinaryDirs,
  getBinaryName,
  getBinDir,
  getDownloadUrl,
  getPlatformPackageBinDir,
  hasValidMacSignature,
  NATIVE_RUNNER,
  platformKey,
  runnerOrNothing,
} from "./rustBinary.ts";
import { isCommandPlace } from "./ayScript.ts";
import { _setInstalledPackageForTesting } from "./versionChecker.ts";

// Startup GC for the versioned binary download cache (PERFORMANCE-EVENT
// 2026-08-13): each release pins ~/.cache/agent-yes/bin/<version>/, and
// nothing used to delete the old ones. GC must remove ONLY strict x.y.z dirs
// strictly below the current version, and report the freed byte count.

const root = mkdtempSync(path.join(os.tmpdir(), "ay-gc-"));
const prevCacheDir = process.env.AGENT_YES_CACHE_DIR;

function seed(name: string, bytes: number): string {
  const dir = path.join(root, "agent-yes", "bin", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "agent-yes-darwin-arm64"), "x".repeat(bytes));
  return dir;
}

beforeAll(() => {
  process.env.AGENT_YES_CACHE_DIR = path.join(root, "agent-yes");
  _setInstalledPackageForTesting({ name: "agent-yes", version: "1.272.0" });
});

afterAll(() => {
  if (prevCacheDir === undefined) delete process.env.AGENT_YES_CACHE_DIR;
  else process.env.AGENT_YES_CACHE_DIR = prevCacheDir;
  _setInstalledPackageForTesting(null);
  rmSync(root, { recursive: true, force: true });
});

describe("gcOldBinaryDirs", () => {
  it("removes only strict x.y.z dirs strictly below the current version", () => {
    const oldA = seed("1.271.0", 10);
    const oldB = seed("1.256.1", 20);
    const current = seed("1.272.0", 5);
    const newer = seed("1.273.0", 7);
    const prerelease = seed("1.270.0-beta.0", 9);
    const junk = seed("temp", 3);

    const res = gcOldBinaryDirs();

    expect(res.removed.sort()).toEqual(["1.256.1", "1.271.0"]);
    expect(res.freedBytes).toBe(30);
    expect(existsSync(oldA)).toBe(false);
    expect(existsSync(oldB)).toBe(false);
    for (const keep of [current, newer, prerelease, junk]) {
      expect(existsSync(keep), `should keep ${keep}`).toBe(true);
    }
  });

  it("is idempotent — a second run removes nothing", () => {
    const res = gcOldBinaryDirs();
    expect(res.removed).toEqual([]);
    expect(res.freedBytes).toBe(0);
  });

  // rustify's launcher keeps the native `ay` of an install in this same cache,
  // in <version>/commands-<hash>/, and a package manager's shim starts it from
  // there. An older install that is still in use (bun's beside npm's) would
  // lose its command, and on Windows bun cannot repair a shim whose target is
  // gone. Those directories are the launcher's to remove.
  it("leaves the launcher's commands directories, and removes the runner files beside them", () => {
    const old = seed("1.270.5", 12);
    const commands = path.join(old, "commands-abc");
    mkdirSync(commands);
    writeFileSync(path.join(commands, "ay"), "y".repeat(100));
    writeFileSync(path.join(commands, "package-root"), "/x/node_modules/agent-yes");
    mkdirSync(path.join(old, "extracted"));
    writeFileSync(path.join(old, "extracted", "ayrs"), "zz");

    const res = gcOldBinaryDirs();

    expect(res.removed).toEqual([]); // the version dir stays, for what it still holds
    expect(res.freedBytes).toBe(14); // the runner file and the extracted one, not the launcher's
    expect(readdirSync(old)).toEqual(["commands-abc"]);
    expect(readdirSync(commands).sort()).toEqual(["ay", "package-root"]);
    expect(readFileSync(path.join(commands, "ay"), "utf8")).toBe("y".repeat(100));
    expect(gcOldBinaryDirs()).toEqual({ removed: [], freedBytes: 0 });

    // Once the launcher has removed its directory, the empty version dir goes.
    rmSync(commands, { recursive: true });
    expect(gcOldBinaryDirs()).toEqual({ removed: ["1.270.5"], freedBytes: 0 });
    expect(existsSync(old)).toBe(false);
  });

  it("does nothing when the cache dir does not exist", () => {
    const prev = process.env.AGENT_YES_CACHE_DIR;
    process.env.AGENT_YES_CACHE_DIR = path.join(root, "does-not-exist");
    try {
      expect(gcOldBinaryDirs()).toEqual({ removed: [], freedBytes: 0 });
    } finally {
      process.env.AGENT_YES_CACHE_DIR = prev;
    }
  });

  it("does nothing when the current version is a pre-release", () => {
    _setInstalledPackageForTesting({ name: "agent-yes", version: "1.272.0-beta.0" });
    try {
      const res = gcOldBinaryDirs();
      expect(res.removed).toEqual([]);
      expect(res.freedBytes).toBe(0);
    } finally {
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.272.0" });
    }
  });
});

// The dev-build auto-rebuild used a `/`-only path match, so on Windows (where
// path.resolve yields backslashes) it never recognised target/release and a
// stale exe kept shipping bugs already fixed on main. Both separators must work.
describe("devBuildInfo", () => {
  it("recognises a POSIX dev build path", () => {
    expect(devBuildInfo("/repo/alpha/rs/target/release/agent-yes")).toEqual({
      rsDir: "/repo/alpha/rs",
      isRelease: true,
    });
    expect(devBuildInfo("/repo/alpha/rs/target/debug/agent-yes")).toEqual({
      rsDir: "/repo/alpha/rs",
      isRelease: false,
    });
  });

  it("recognises a Windows dev build path with backslashes and .exe", () => {
    expect(devBuildInfo(String.raw`C:\x\alpha\rs\target\release\agent-yes.exe`)).toEqual({
      rsDir: String.raw`C:\x\alpha\rs`,
      isRelease: true,
    });
    expect(devBuildInfo(String.raw`C:\x\alpha\rs\target\debug\agent-yes.exe`)).toEqual({
      rsDir: String.raw`C:\x\alpha\rs`,
      isRelease: false,
    });
  });

  it("returns undefined for a downloaded/cached binary", () => {
    expect(
      devBuildInfo("/home/alice/.cache/agent-yes/bin/1.2.3/agent-yes-linux-x64"),
    ).toBeUndefined();
    expect(
      devBuildInfo(String.raw`C:\x\.cache\agent-yes\bin\1.2.3\agent-yes-win32-x64.exe`),
    ).toBeUndefined();
  });
});

// A cached download that lost its code signature is SIGKILLed by macOS at exec
// (silent exit 137), so getRustBinary() must spot it and re-download.
describe("hasValidMacSignature", () => {
  it.skipIf(process.platform !== "darwin")("accepts a signed system binary", () => {
    const signed = path.join(root, "signed-ls");
    copyFileSync("/bin/ls", signed);
    expect(hasValidMacSignature(signed)).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")("rejects an unsigned file", () => {
    const unsigned = path.join(root, "agent-yes-darwin-arm64-unsigned");
    writeFileSync(unsigned, "not a mach-o");
    expect(hasValidMacSignature(unsigned)).toBe(false);
  });

  it.skipIf(process.platform === "darwin")("always reports valid off macOS", () => {
    expect(hasValidMacSignature(path.join(root, "does-not-exist"))).toBe(true);
  });
});

// A release bundle arrives with whatever modes the packaging pipeline kept —
// in practice none. Only the main binary used to be chmod'ed, so ayrs was left
// non-executable and the daemon died with EACCES on every supervisor restart.
describe("chmodExtractedBinaries", () => {
  it("marks every extracted regular file executable and skips archives and dirs", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-bin-"));
    try {
      writeFileSync(path.join(dir, "agent-yes-linux-x64"), "#!/bin/sh\n", { mode: 0o644 });
      writeFileSync(path.join(dir, "ayrs"), "#!/bin/sh\n", { mode: 0o644 });
      writeFileSync(path.join(dir, "temp.tar.gz"), "x");
      mkdirSync(path.join(dir, "sub"));
      const fixed = await chmodExtractedBinaries(dir);
      expect(fixed.sort()).toEqual(["agent-yes-linux-x64", "ayrs"]);
      if (process.platform !== "win32") {
        expect(statSync(path.join(dir, "ayrs")).mode & 0o111).toBe(0o111);
        expect(statSync(path.join(dir, "temp.tar.gz")).mode & 0o111).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensureExecutable", () => {
  it("repairs a present-but-not-executable binary and returns its path", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-bin-"));
    try {
      const p = path.join(dir, "ayrs");
      writeFileSync(p, "#!/bin/sh\n", { mode: 0o644 });
      expect(ensureExecutable(p)).toBe(p);
      if (process.platform !== "win32") expect(statSync(p).mode & 0o111).toBe(0o111);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A release can ship this version's binaries as npm platform packages
// (agent-yes@<version>-<platform>, installed as the optional dependency
// agent-yes-<platform>). The launcher must take them from there before it
// considers the download cache, and only when the version matches exactly.
describe("npm platform package", () => {
  const ext = process.platform === "win32" ? ".exe" : "";
  const key = platformKey();
  const pkgName = `agent-yes-${key}`;
  const devBuildPresent = ["release", "debug"].some((p) =>
    existsSync(path.resolve(import.meta.dirname, `../rs/target/${p}/agent-yes${ext}`)),
  );
  // getBinDir() is the checkout's own bin/ when that exists (it holds real
  // downloaded binaries there); the test below writes a stand-in into
  // getBinDir(), so it only runs when that is the temp cache set up above.
  const repoBinDirPresent = existsSync(path.resolve(import.meta.dirname, "../bin"));
  const supported = (() => {
    try {
      getBinaryName();
      return true;
    } catch {
      return false;
    }
  })();

  let base: string;
  // An installed agent-yes's dist/ dir, with the platform package at `layout`
  // ("native": nested too, in a tree of its own for the packed native package).
  function install(
    layout: "nested" | "hoisted" | "native",
    version: string,
    bins: string[],
  ): string {
    const prefix = path.join(base, layout, "node_modules");
    const main = path.join(prefix, "agent-yes");
    mkdirSync(path.join(main, "dist"), { recursive: true });
    const platformDir =
      layout === "hoisted" ? path.join(prefix, pkgName) : path.join(main, "node_modules", pkgName);
    mkdirSync(path.join(platformDir, "bin"), { recursive: true });
    writeFileSync(
      path.join(platformDir, "package.json"),
      JSON.stringify({ name: "agent-yes", version }),
    );
    for (const b of bins)
      writeFileSync(path.join(platformDir, "bin", b + ext), "bin", { mode: 0o755 });
    return path.join(main, "dist");
  }

  beforeAll(() => {
    base = mkdtempSync(path.join(os.tmpdir(), "ay-platform-"));
    // These cases are about where the package is found; the Windows copy is
    // covered below, on every OS.
    _setRunFromCopyForTesting(false);
  });
  afterAll(() => {
    _setPlatformPackageFromForTesting(null);
    _setRunFromCopyForTesting(null);
    rmSync(base, { recursive: true, force: true });
  });

  it("names the platform the way the packages do", () => {
    expect(key).toMatch(/^(linux|darwin|win32|freebsd|openbsd|sunos|aix)-[a-z0-9]+$/);
  });

  it("finds a nested platform package of this version", () => {
    const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER, "ayrs"]);
    _setPlatformPackageFromForTesting(dist);
    expect(getPlatformPackageBinDir()).toBe(
      path.join(path.dirname(dist), "node_modules", pkgName, "bin"),
    );
    expect(findInPlatformPackage("ayrs")).toBe(
      path.join(path.dirname(dist), "node_modules", pkgName, "bin", "ayrs" + ext),
    );
    expect(findInPlatformPackage("ay-spawn-hidden")).toBeUndefined();
  });

  it("finds a hoisted platform package of this version", () => {
    const dist = install("hoisted", `1.272.0-${key}`, [NATIVE_RUNNER]);
    _setPlatformPackageFromForTesting(dist);
    expect(getPlatformPackageBinDir()).toBe(
      path.join(path.dirname(path.dirname(dist)), pkgName, "bin"),
    );
  });

  it("ignores a platform package of another version", () => {
    const dist = install("nested", `1.271.0-${key}`, [NATIVE_RUNNER, "ayrs"]);
    _setPlatformPackageFromForTesting(dist);
    expect(getPlatformPackageBinDir()).toBeUndefined();
    expect(findInPlatformPackage("ayrs")).toBeUndefined();
  });

  it("finds nothing when no platform package is installed", () => {
    const dist = path.join(base, "bare", "node_modules", "agent-yes", "dist");
    mkdirSync(dist, { recursive: true });
    _setPlatformPackageFromForTesting(dist);
    expect(getPlatformPackageBinDir()).toBeUndefined();
  });

  it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
    "findRustBinary takes the runner from the platform package before the download cache",
    () => {
      const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER]);
      _setPlatformPackageFromForTesting(dist);
      const cached = path.join(getBinDir(), getBinaryName());
      expect(cached.startsWith(root)).toBe(true);
      mkdirSync(path.dirname(cached), { recursive: true });
      writeFileSync(cached, "bin");
      try {
        expect(findRustBinary()).toBe(
          path.join(path.dirname(dist), "node_modules", pkgName, "bin", NATIVE_RUNNER + ext),
        );
        // Without the platform package, the lookup is what it was before.
        _setPlatformPackageFromForTesting(
          path.join(base, "bare", "node_modules", "agent-yes", "dist"),
        );
        expect(findRustBinary()).toBe(cached);
      } finally {
        rmSync(cached, { force: true });
      }
    },
  );

  // The packed native package: the same Rust binary is also the npm command
  // `ay`, in the package (Linux, macOS) and in a commands directory of the
  // cache (pnpm, Windows). Started from there it is the command, and hands an
  // agent start back to the JavaScript, which would start it again.
  it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
    "findRustBinary returns the platform package's runner in the native layout, never the command",
    () => {
      const dist = install("native", `1.272.0-${key}`, [NATIVE_RUNNER]);
      const pkg = path.dirname(dist);
      writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "agent-yes" }));
      mkdirSync(path.join(pkg, "rustify"), { recursive: true });
      writeFileSync(path.join(pkg, "rustify", "package.json"), "{}");
      const inPackage = path.join(pkg, "rustify", "ay" + ext);
      writeFileSync(inPackage, "bin");
      const commands = path.join(getBinDir(), "commands-0123456789ab");
      mkdirSync(commands, { recursive: true });
      writeFileSync(path.join(commands, "package-root"), pkg);
      const inCache = path.join(commands, "ay" + ext);
      writeFileSync(inCache, "bin");
      _setPlatformPackageFromForTesting(dist);
      try {
        const runner = path.join(pkg, "node_modules", pkgName, "bin", NATIVE_RUNNER + ext);
        expect(findRustBinary()).toBe(runner);
        expect(findRustBinary(false, { lookOnly: true })).toBe(runner);
        expect(runnerOrNothing(runner)).toBe(runner);
        for (const command of [inPackage, inCache]) {
          expect(isCommandPlace(command), command).toBe(true);
          expect(runnerOrNothing(command), command).toBeUndefined();
        }
      } finally {
        rmSync(commands, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
    "findRustBinary passes over a file at a command's place",
    () => {
      const dist = path.join(base, "bare", "node_modules", "agent-yes", "dist");
      mkdirSync(dist, { recursive: true });
      _setPlatformPackageFromForTesting(dist);
      const cached = path.join(getBinDir(), getBinaryName());
      const marker = path.join(path.dirname(cached), "package.json");
      mkdirSync(path.dirname(cached), { recursive: true });
      writeFileSync(cached, "bin");
      writeFileSync(marker, "{}");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(findRustBinary()).toBeUndefined();
        expect(findRustBinary(true)).toBeUndefined();
        expect(log.mock.calls.map((call) => String(call[0]))).toContain(
          `[rust]   - ${cached}: skipped, it is a command's place`,
        );
        // Nothing to start: --version then says what a start would do.
        expect(agentRuntime()).toBe("rust (release, downloaded on first run)");
        rmSync(marker);
        expect(findRustBinary()).toBe(cached);
      } finally {
        log.mockRestore();
        rmSync(marker, { force: true });
        rmSync(cached, { force: true });
      }
    },
  );

  // Windows: a package-manager upgrade cannot finish while one of the
  // package's own files is running (bun spins until it exits), so there the
  // binaries run from a copy in this version's cache dir. Forced on here so
  // every OS checks it.
  describe("run from a copy (the Windows default)", () => {
    const versionDir = () => path.join(root, "agent-yes", "bin", "1.272.0");
    beforeAll(() => _setRunFromCopyForTesting(true));
    afterAll(() => {
      _setRunFromCopyForTesting(false);
      rmSync(versionDir(), { recursive: true, force: true });
    });

    it("copies a binary into this version's cache dir and returns the copy", () => {
      const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER, "ayrs"]);
      _setPlatformPackageFromForTesting(dist);
      const packaged = path.join(path.dirname(dist), "node_modules", pkgName, "bin", "ayrs" + ext);
      const copy = path.join(versionDir(), "ayrs" + ext);
      rmSync(copy, { force: true });
      expect(findInPlatformPackage("ayrs")).toBe(copy);
      expect(readFileSync(copy, "utf8")).toBe("bin");
      expect(existsSync(packaged)).toBe(true);
      // No temp file is left next to it.
      expect(readdirSync(versionDir()).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    });

    it("reuses a copy of the same size and replaces one of another size", () => {
      const dist = install("nested", `1.272.0-${key}`, ["ayrs"]);
      const packaged = path.join(path.dirname(dist), "node_modules", pkgName, "bin", "ayrs" + ext);
      const copy = path.join(versionDir(), "ayrs" + ext);
      mkdirSync(versionDir(), { recursive: true });
      writeFileSync(copy, "BIN"); // same size: left as it is
      expect(cachedCopy(packaged, "ayrs" + ext)).toBe(copy);
      expect(readFileSync(copy, "utf8")).toBe("BIN");
      writeFileSync(copy, "a partial download"); // another size: replaced
      expect(cachedCopy(packaged, "ayrs" + ext)).toBe(copy);
      expect(readFileSync(copy, "utf8")).toBe("bin");
    });

    it("runs from the package when no copy can be made", () => {
      const dist = install("nested", `1.272.0-${key}`, ["ayrs"]);
      const packaged = path.join(path.dirname(dist), "node_modules", pkgName, "bin", "ayrs" + ext);
      const prev = process.env.AGENT_YES_CACHE_DIR;
      const blocker = path.join(base, "a-file");
      writeFileSync(blocker, "");
      process.env.AGENT_YES_CACHE_DIR = path.join(blocker, "cache"); // a dir under a file
      try {
        expect(cachedCopy(packaged, "ayrs" + ext)).toBe(packaged);
      } finally {
        process.env.AGENT_YES_CACHE_DIR = prev;
      }
    });

    it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
      "findRustBinary runs the runner's copy, named the way a download names it",
      () => {
        const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER]);
        _setPlatformPackageFromForTesting(dist);
        const copy = path.join(versionDir(), getBinaryName());
        rmSync(copy, { force: true });
        expect(findRustBinary()).toBe(copy);
        expect(copy).toBe(path.join(getBinDir(), getBinaryName()));
        expect(readFileSync(copy, "utf8")).toBe("bin");
      },
    );

    it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
      "--version only looks: findRustBinary with lookOnly names the packaged runner and copies nothing",
      () => {
        const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER]);
        _setPlatformPackageFromForTesting(dist);
        const copy = path.join(versionDir(), getBinaryName());
        rmSync(copy, { force: true });
        expect(findRustBinary(false, { lookOnly: true })).toBe(
          path.join(path.dirname(dist), "node_modules", pkgName, "bin", NATIVE_RUNNER + ext),
        );
        expect(agentRuntime()).toBe("rust (release)");
        expect(existsSync(copy)).toBe(false);
      },
    );
  });

  // `ay --version` says what runs the agents.
  describe("agentRuntime", () => {
    it("is ts for the TypeScript loop and for the stream runner, whatever is installed", () => {
      const never = () => {
        throw new Error("a launch that does not use Rust does not look for it");
      };
      expect(agentRuntime("ts", never)).toBe("ts");
      expect(agentRuntime("stream", never)).toBe("ts (stream)");
    });

    // `ay --version` crashed on such a platform from 1.320.0 on: getBinaryName
    // throws there, and the version fast path called it unguarded. A launch
    // there runs the TypeScript loop, so that is the answer. (Windows arm64 was
    // such a platform until its build was added.)
    it("is ts, and does not throw, on a platform no runner is built for", () => {
      const real = { platform: process.platform, arch: process.arch };
      Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
      Object.defineProperty(process, "arch", { value: "x64", configurable: true });
      try {
        expect(() => getBinaryName()).toThrow("Unsupported platform: freebsd-x64");
        expect(() => findRustBinary(false, { lookOnly: true })).toThrow("Unsupported platform");
        expect(agentRuntime()).toBe("ts (no rust build for freebsd-x64)");
        expect(agentRuntime("rust")).toBe("ts (no rust build for freebsd-x64)");
      } finally {
        Object.defineProperty(process, "platform", { value: real.platform, configurable: true });
        Object.defineProperty(process, "arch", { value: real.arch, configurable: true });
      }
    });

    it.skipIf(!supported)("is ts when the lookup fails on a platform that has a runner", () => {
      const broken = () => {
        throw new Error("EACCES: permission denied, scandir");
      };
      expect(agentRuntime("rust", broken)).toBe("ts (rust lookup failed)");
    });

    it("names what the lookup finds", () => {
      expect(agentRuntime("rust", () => undefined)).toBe("rust (release, downloaded on first run)");
      expect(agentRuntime("rust", () => "/x/rs/target/debug/agent-yes")).toBe("rust (debug)");
      expect(agentRuntime("rust", () => "/x/rs/target/release/agent-yes")).toBe("rust (release)");
      expect(
        agentRuntime("rust", () => "/home/u/.cache/agent-yes/bin/1.2.3/agent-yes-linux-x64-musl"),
      ).toBe("rust (release)");
    });

    it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
      "is a release build from the platform package",
      () => {
        _setPlatformPackageFromForTesting(install("nested", `1.272.0-${key}`, [NATIVE_RUNNER]));
        expect(agentRuntime()).toBe("rust (release)");
      },
    );

    it.skipIf(!supported || devBuildPresent || repoBinDirPresent)(
      "says the first agent run downloads it when there is none yet",
      () => {
        const dist = path.join(base, "bare", "node_modules", "agent-yes", "dist");
        mkdirSync(dist, { recursive: true });
        _setPlatformPackageFromForTesting(dist);
        expect(agentRuntime()).toBe("rust (release, downloaded on first run)");
      },
    );

    // A checkout's own build comes first; its target dir names its profile.
    it.runIf(devBuildPresent)("names a dev build's profile by its target dir", () => {
      const release = existsSync(
        path.resolve(import.meta.dirname, `../rs/target/release/agent-yes${ext}`),
      );
      expect(agentRuntime()).toBe(release ? "rust (release)" : "rust (debug)");
    });
  });
});

// ts/cli.ts starts the runner in three places, all with the path this lets
// through. A file at a command's place is the npm command `ay` itself.
describe("runnerOrNothing", () => {
  it("lets a runner through, and nothing that lies at a command's place", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-runner-"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const runner = path.join(
        dir,
        "node_modules",
        "agent-yes-linux-x64",
        "bin",
        "agent-yes-native",
      );
      mkdirSync(path.dirname(runner), { recursive: true });
      writeFileSync(runner, "bin");
      const command = path.join(dir, "node_modules", "agent-yes", "rustify", "ay");
      mkdirSync(path.dirname(command), { recursive: true });
      writeFileSync(command, "bin");
      writeFileSync(path.join(path.dirname(command), "package.json"), "{}");

      expect(runnerOrNothing(runner)).toBe(runner);
      expect(runnerOrNothing(runner, true)).toBe(runner);
      // A path that is not there yet is no command's place: the caller's spawn reports it.
      expect(runnerOrNothing(path.join(dir, "missing", "agent-yes"))).toBe(
        path.join(dir, "missing", "agent-yes"),
      );
      expect(runnerOrNothing(command)).toBeUndefined();
      expect(errors).not.toHaveBeenCalled();

      expect(runnerOrNothing(command, true)).toBeUndefined();
      expect(errors.mock.calls).toEqual([
        [`[rust] refusing to start a command file as the runner: ${command}`],
      ]);
    } finally {
      errors.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The platforms the npm package is packed for (package.json rustify.platforms)
// are built by rust-build.yml, one leg each, which stages the binaries for the
// packer (`npm: <key>`) and names the GitHub release archive (`artifact`). The
// JavaScript starts a runner only on a platform PLATFORM_MAP names, and
// downloads it from the archive of that name. Windows arm64 was packed for by
// rustify but in none of these: its `ay` ran the TypeScript loop.
describe("the platforms agent-yes is built and packed for", () => {
  type Leg = { target: string; os: string; artifact: string; ext: string; npm?: string };
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const packed: string[] = pkg.rustify.platforms;
  const legs: Leg[] = YAML.parse(readFileSync(".github/workflows/rust-build.yml", "utf8")).jobs
    .build.strategy.matrix.include;
  const on = (key: string, fn: () => void) => {
    const real = { platform: process.platform, arch: process.arch };
    const [platform, arch] = key.split("-");
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    Object.defineProperty(process, "arch", { value: arch, configurable: true });
    try {
      fn();
    } finally {
      Object.defineProperty(process, "platform", { value: real.platform, configurable: true });
      Object.defineProperty(process, "arch", { value: real.arch, configurable: true });
    }
  };

  it("has a build leg for every packed platform, and for none other", () => {
    expect(packed).toContain("win32-arm64");
    const keys = legs.flatMap((leg) => (leg.npm ? [leg.npm] : []));
    expect([...keys].sort()).toEqual([...packed].sort());
  });

  it("builds each for its own target, and names its archive as the launcher downloads it", () => {
    const cpu: Record<string, string> = { x64: "x86_64", arm64: "aarch64" };
    const system: Record<string, string> = {
      linux: "unknown-linux-musl",
      darwin: "apple-darwin",
      win32: "pc-windows-msvc",
    };
    for (const key of packed) {
      const leg = legs.find((l) => l.npm === key)!;
      const [platform, arch] = key.split("-") as [string, string];
      expect(leg.target, key).toBe(`${cpu[arch]}-${system[platform]}`);
      expect(leg.ext, key).toBe(platform === "win32" ? ".exe" : "");
      on(key, () => {
        expect(platformKey()).toBe(key);
        expect(getBinaryName()).toBe(leg.artifact + leg.ext);
        expect(getDownloadUrl("1.2.3")).toBe(
          `https://github.com/snomiao/agent-yes/releases/download/v1.2.3/${leg.artifact}${platform === "win32" ? ".zip" : ".tar.gz"}`,
        );
      });
    }
  });

  it("ships ay-spawn-hidden on every Windows platform, and on Windows only", () => {
    expect([...pkg.rustify.extraPlatforms["ay-spawn-hidden"]].sort()).toEqual(
      packed.filter((key) => key.startsWith("win32-")).sort(),
    );
  });
});
