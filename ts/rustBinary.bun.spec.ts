import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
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
import { HASHES_FILE, hashNatives } from "./nativeHashes.ts";
import {
  _setHashesFromForTesting,
  _setPlatformPackageFromForTesting,
  _setRunFromCopyForTesting,
  ensureExecutable,
  findInPlatformPackage,
  gcOldBinaryDirs,
  getBinaryName,
  getPlatformPackageBinDir,
  installArchive,
  NATIVE_RUNNER,
  platformKey,
} from "./rustBinary.ts";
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

// The archive cases of rustBinary.spec.ts under bun, where the launcher runs. A
// release bundle arrives with whatever modes the packaging pipeline kept, in
// practice none: ayrs was left non-executable once, and the daemon died with
// EACCES on every supervisor restart.
describe.skipIf(process.platform === "win32")("installArchive", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "ay-archive-"));
    mkdirSync(path.join(dir, "bin"));
    const natives = path.join(dir, "natives", platformKey());
    mkdirSync(natives, { recursive: true });
    writeFileSync(path.join(natives, NATIVE_RUNNER), "runner");
    writeFileSync(path.join(natives, "ayrs"), "daemon");
    const list = hashNatives(path.join(dir, "natives"), [NATIVE_RUNNER, "ayrs"]);
    writeFileSync(path.join(dir, HASHES_FILE), JSON.stringify(list));
    _setHashesFromForTesting(dir);
  });
  afterAll(() => {
    _setHashesFromForTesting(null);
    rmSync(dir, { recursive: true, force: true });
  });

  function download(files: Record<string, string>): string {
    const from = mkdtempSync(path.join(dir, "release-"));
    for (const [name, text] of Object.entries(files))
      writeFileSync(path.join(from, name), text, { mode: 0o644 });
    const archive = path.join(mkdtempSync(path.join(dir, "download-")), "temp.tar.gz");
    expect(Bun.spawnSync(["tar", "-czf", archive, "-C", from, "."]).exitCode).toBe(0);
    return archive;
  }

  it("installs what this version was published with, executable, or nothing", async () => {
    const bin = path.join(dir, "bin");
    const files = { [getBinaryName()]: "runner", ayrs: "daemon" };
    const wrong = installArchive(download({ ...files, ayrs: "daemoN" }), bin);
    await expect(wrong).rejects.toThrow("SHA-256 of ayrs");
    expect(readdirSync(bin)).toEqual([]);
    await installArchive(download({ ...files, "notes.md": "" }), bin);
    expect(readdirSync(bin).sort()).toEqual(Object.keys(files).sort());
    for (const [name, text] of Object.entries(files)) {
      expect(readFileSync(path.join(bin, name), "utf8")).toBe(text);
      expect(statSync(path.join(bin, name)).mode & 0o111).toBe(0o111);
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

// bun:test port of the npm platform package cases in rustBinary.spec.ts: the
// launcher runs under bun, so the lookup is checked under bun as well.
describe("npm platform package", () => {
  const ext = process.platform === "win32" ? ".exe" : "";
  const key = platformKey();
  const pkgName = `agent-yes-${key}`;
  let base: string;
  function install(layout: "nested" | "hoisted", version: string, bins: string[]): string {
    const prefix = path.join(base, layout, "node_modules");
    const main = path.join(prefix, "agent-yes");
    mkdirSync(path.join(main, "dist"), { recursive: true });
    const platformDir =
      layout === "nested" ? path.join(main, "node_modules", pkgName) : path.join(prefix, pkgName);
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
    _setRunFromCopyForTesting(false); // the Windows copy has its own case below
  });
  afterAll(() => {
    _setPlatformPackageFromForTesting(null);
    _setRunFromCopyForTesting(null);
    rmSync(base, { recursive: true, force: true });
  });

  it("runs a copy in this version's cache dir when copy mode is on (Windows)", () => {
    const dist = install("nested", `1.272.0-${key}`, ["ayrs"]);
    _setPlatformPackageFromForTesting(dist);
    const copy = path.join(root, "agent-yes", "bin", "1.272.0", "ayrs" + ext);
    _setRunFromCopyForTesting(true);
    try {
      expect(findInPlatformPackage("ayrs")).toBe(copy);
      expect(readFileSync(copy, "utf8")).toBe("bin");
    } finally {
      _setRunFromCopyForTesting(false);
      rmSync(path.dirname(copy), { recursive: true, force: true });
    }
  });

  it("finds a nested platform package of this version", () => {
    const dist = install("nested", `1.272.0-${key}`, [NATIVE_RUNNER, "ayrs"]);
    _setPlatformPackageFromForTesting(dist);
    const bin = path.join(path.dirname(dist), "node_modules", pkgName, "bin");
    expect(getPlatformPackageBinDir()).toBe(bin);
    expect(findInPlatformPackage("ayrs")).toBe(path.join(bin, "ayrs" + ext));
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
});
