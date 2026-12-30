import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { HASHES_FILE, hashNatives } from "./nativeHashes.ts";
import {
  _setHashesFromForTesting,
  _setPlatformPackageFromForTesting,
  _setRunFromCopyForTesting,
  agentRuntime,
  cachedCopy,
  devBuildInfo,
  downloadBinary,
  ensureExecutable,
  extractedBinaries,
  extractZipWindows,
  findInPlatformPackage,
  findRustBinary,
  gcOldBinaryDirs,
  getBinaryName,
  getBinDir,
  getDownloadUrl,
  getPlatformPackageBinDir,
  hasValidMacSignature,
  installArchive,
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
// getBinDir() is the checkout's own bin/ when that exists (it holds real
// downloaded binaries there); a test that writes to getBinDir() only runs when
// that is the temp cache set up below.
const repoBinDirPresent = existsSync(path.resolve(import.meta.dirname, "../bin"));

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

  it.skipIf(repoBinDirPresent)("removes what a killed download left, after a day", () => {
    const current = seed("1.272.0", 5);
    const left = {
      "download-0ld3rA": 25,
      "download-n3w3rB": 23,
      "download-refused": 25,
      // A package's own bin/ can have others with such a name.
      "download-models.sh": 25,
    };
    for (const [name, hours] of Object.entries(left)) {
      mkdirSync(path.join(current, name));
      writeFileSync(path.join(current, name, "temp"), "");
      const then = new Date(Date.now() - hours * 60 * 60 * 1000);
      utimesSync(path.join(current, name), then, then);
    }
    const kept = ["agent-yes-darwin-arm64", "download-models.sh", "download-n3w3rB"];
    gcOldBinaryDirs();
    expect(readdirSync(current).sort()).toEqual(kept);
    // A beta removes no version, but these.
    utimesSync(path.join(current, "download-n3w3rB"), 0, 0);
    _setInstalledPackageForTesting({ name: "agent-yes", version: "1.272.0-beta.1" });
    try {
      gcOldBinaryDirs(); // Nothing was downloaded for it yet.
      renameSync(current, `${current}-beta.1`);
      gcOldBinaryDirs();
      expect(readdirSync(`${current}-beta.1`).sort()).toEqual(kept.slice(0, 2));
    } finally {
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.272.0" });
      rmSync(`${current}-beta.1`, { recursive: true, force: true });
    }
  });

  // Root can read it all the same.
  it.skipIf(repoBinDirPresent || process.platform === "win32" || process.getuid?.() === 0)(
    "removes the older ones when it may not read this version's",
    () => {
      const old = seed("1.271.0", 10);
      const current = seed("1.272.0", 5);
      chmodSync(current, 0);
      try {
        expect(gcOldBinaryDirs().removed).toEqual(["1.271.0"]);
        expect(existsSync(old)).toBe(false);
      } finally {
        chmodSync(current, 0o755);
      }
    },
  );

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

/** Whether this machine has a published binary. */
const supported = (() => {
  try {
    getBinaryName();
    return true;
  } catch {
    return false;
  }
})();

describe("installArchive", () => {
  const windows = process.platform === "win32";
  const ext = windows ? ".exe" : "";
  const dir = mkdtempSync(path.join(os.tmpdir(), "ay-archive-"));
  const binDir = path.join(dir, "bin");
  afterAll(() => {
    _setHashesFromForTesting(null);
    rmSync(dir, { recursive: true, force: true });
  });

  /** What a release has for this machine, in the directory it is downloaded to. */
  function download(files: Record<string, string>): string {
    const from = mkdtempSync(path.join(dir, "release-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(from, name), text);
    const to = mkdtempSync(path.join(dir, "download-"));
    const archive = path.join(to, windows ? "temp.zip" : "temp.tar.gz");
    const tar = windows
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
    // They belong to whoever packed them, a user this machine need not have: root
    // of a container cannot always give a file to one (bsdtar has no such option).
    const owner = process.platform === "linux" ? ["--owner=1001", "--group=1001"] : [];
    const args = [windows ? "-acf" : "-czf", archive, ...owner, "-C", from, ...Object.keys(files)];
    execFileSync(tar, args, { stdio: "pipe" });
    return archive;
  }
  /** The list a package has for those binaries. */
  function publishedWith(files: Record<string, string> | null): void {
    const list = path.join(dir, HASHES_FILE);
    rmSync(list, { force: true });
    _setHashesFromForTesting(dir);
    if (!files) return;
    const natives = mkdtempSync(path.join(dir, "natives-"));
    mkdirSync(path.join(natives, platformKey()));
    for (const [name, text] of Object.entries(files))
      writeFileSync(path.join(natives, platformKey(), name), text);
    writeFileSync(list, JSON.stringify(hashNatives(natives, [NATIVE_RUNNER, "ayrs"])));
  }
  const installed = () =>
    Object.fromEntries(
      readdirSync(binDir).map((name) => [name, readFileSync(path.join(binDir, name), "utf8")]),
    );
  const packed = { [NATIVE_RUNNER + ext]: "runner", ["ayrs" + ext]: "daemon" };
  const randomText = (length: number) => randomBytes(length / 2).toString("hex");

  const runner = supported ? getBinaryName() : "";
  const release = { [runner]: "runner", ["ayrs" + ext]: "daemon" };
  beforeEach(() => {
    rmSync(binDir, { recursive: true, force: true });
    mkdirSync(binDir);
    writeFileSync(path.join(binDir, runner || "x"), "older");
    publishedWith(packed);
  });

  it.skipIf(!supported)("takes what this version was published with", async () => {
    // What else is in there is nothing of agent-yes's.
    await installArchive(download({ ...release, ["more" + ext]: "", LICENSE: "" }), binDir);
    expect(installed()).toEqual(release);
    // A release bundle arrives with whatever modes the packaging pipeline kept, in
    // practice none. ayrs was left non-executable once, and the daemon died with
    // EACCES on every supervisor restart.
    if (!windows)
      for (const name of Object.keys(release))
        expect(statSync(path.join(binDir, name)).mode & 0o111).toBe(0o111);
  });

  it.skipIf(!supported)("takes nothing when any of it is something else", async () => {
    const { [runner]: _, ...helper } = release;
    for (const other of [
      { ...release, [runner]: "runneR" },
      { ...release, ["ayrs" + ext]: "" },
      { [runner]: "runner" },
      helper,
    ])
      await expect(installArchive(download(other), binDir)).rejects.toThrow("SHA-256 of ");
    // A list without this machine's binaries vouches for none.
    writeFileSync(path.join(dir, HASHES_FILE), "{}");
    await expect(installArchive(download(release), binDir)).rejects.toThrow("SHA-256 of ");
    expect(installed()).toEqual({ [runner]: "older" });
  });

  it.skipIf(!supported || windows)("never looks like one that was left behind", async () => {
    // rust-build.yml packs the directory itself too, with the date it has there.
    const from = mkdtempSync(path.join(dir, "release-"));
    writeFileSync(path.join(from, runner), "other");
    utimesSync(from, 0, 0);
    const to = mkdtempSync(path.join(dir, "download-"));
    execFileSync("tar", ["-czf", path.join(to, "temp.tar.gz"), "-C", from, "."]);
    await expect(installArchive(path.join(to, "temp.tar.gz"), binDir)).rejects.toThrow("SHA-256");
    // With that date, another launch would remove it before the binaries are moved out.
    expect(Date.now() - statSync(to).mtimeMs).toBeLessThan(60 * 60 * 1000);
  });

  it.skipIf(!supported)("takes what comes when the build has no list, as a beta", async () => {
    publishedWith(null);
    await installArchive(download({ [runner]: "next", "notes.md": "" }), binDir);
    expect(installed()).toEqual({ [runner]: "next" });
  });

  it.skipIf(!supported || windows)("follows no link, and changes nothing behind one", async () => {
    const secret = path.join(dir, "secret");
    writeFileSync(secret, "daemon", { mode: 0o600 });
    const from = mkdtempSync(path.join(dir, "release-"));
    writeFileSync(path.join(from, runner), "runner");
    symlinkSync(secret, path.join(from, "ayrs"));
    const archive = path.join(mkdtempSync(path.join(dir, "download-")), "temp.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", from, runner, "ayrs"], { stdio: "pipe" });
    await expect(installArchive(archive, binDir)).rejects.toThrow("SHA-256 of ayrs");
    publishedWith(null);
    await installArchive(archive, binDir);
    expect(installed()).toEqual({ [runner]: "runner" });
    expect(statSync(secret).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!supported || windows)(
    "can leave a file in its place only if it is right",
    async () => {
      await installArchive(download(release), binDir);
      // As Windows does with a program that is running. (Root can replace these.)
      chmodSync(binDir, 0o555);
      try {
        await installArchive(download(release), binDir);
        publishedWith(null);
        const next = installArchive(download({ [runner]: "next" }), binDir);
        if (process.getuid!() === 0) await next;
        else await expect(next).rejects.toThrow("EACCES");
      } finally {
        chmodSync(binDir, 0o755);
      }
    },
  );

  it.skipIf(!supported)("says when an archive cannot be unpacked", async () => {
    const archive = download(release);
    writeFileSync(archive, "not an archive");
    await expect(installArchive(archive, binDir)).rejects.toThrow();
    // Cut off, after some of it has come out.
    publishedWith(null);
    const large = download({ [runner]: "x".repeat(100), ["ayrs" + ext]: randomText(200_000) });
    writeFileSync(large, readFileSync(large).subarray(0, 100_000));
    await expect(installArchive(large, binDir)).rejects.toThrow();
    expect(installed()).toEqual({ [runner]: "older" });
  });

  it.skipIf(!supported || repoBinDirPresent)(
    "leaves nothing of a download behind, and does not fetch what was refused again",
    async () => {
      const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const to = getBinDir();
      rmSync(to, { recursive: true, force: true });
      const fetched: string[] = [];
      const get = (files: Record<string, string>) =>
        downloadBinary(false, async (url, file) => {
          fetched.push(url);
          copyFileSync(download(files), file);
        });
      try {
        await expect(get({ ...release, [runner]: "other" })).rejects.toThrow("SHA-256 of ");
        expect(readdirSync(to)).toEqual(["download-refused"]);
        await expect(get(release)).rejects.toThrow("SHA-256 of ");
        expect(fetched).toHaveLength(1);
        expect(said).toHaveBeenCalledTimes(1);
        expect(agentRuntime("rust", () => undefined)).toBe("ts (rust download refused)");

        // It is a day later, or the clock was wrong.
        const touch = (name: string, hours: number) => {
          const then = new Date(Date.now() + hours * 60 * 60 * 1000);
          utimesSync(path.join(to, name), then, then);
        };
        for (const [hours, fetches] of [
          [-23, 1],
          [23, 1],
          [-25, 2],
          [25, 3],
        ]) {
          touch("download-refused", hours!);
          await expect(get({ ...release, [runner]: "other" })).rejects.toThrow("SHA-256 of ");
          expect(fetched, `${hours} h`).toHaveLength(fetches!);
        }

        touch("download-refused", -25);
        expect(await get(release)).toBe(path.join(to, runner));
        // What fails for another reason is tried again.
        const offline = () => Promise.reject(new Error("offline"));
        for (let i = 0; i < 2; i++)
          await expect(downloadBinary(false, offline)).rejects.toThrow("offline");
        expect(readdirSync(to).sort()).toEqual(Object.keys(release).sort());
      } finally {
        said.mockRestore();
        rmSync(to, { recursive: true, force: true });
      }
    },
  );
});

// Windows release bundles are .zip. Run from a PowerShell 7 session, the
// inherited PSModulePath made powershell.exe 5.1 load PS7's Archive module,
// whose Expand-Archive threw and extracted nothing while exiting 0 — so the
// download "succeeded" and the spawn then died with "Rust binary not found".
describe.skipIf(process.platform !== "win32")("extractZipWindows", () => {
  const sysRoot = process.env.SystemRoot || String.raw`C:\Windows`;
  const tarExe = path.join(sysRoot, "System32", "tar.exe");

  function makeZip(dir: string): string {
    const src = path.join(dir, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(path.join(src, "agent-yes-win32-x64.exe"), "bin");
    writeFileSync(path.join(src, "ayrs.exe"), "ayrs");
    const zip = path.join(dir, "bundle.zip");
    execFileSync(tarExe, ["-a", "-cf", zip, "-C", src, "."]);
    return zip;
  }

  const poisonedModulePath = [
    String.raw`C:\Program Files\PowerShell\7\Modules`,
    String.raw`C:\Windows\system32\WindowsPowerShell\v1.0\Modules`,
  ].join(";");

  for (const via of ["tar", "Expand-Archive fallback"] as const) {
    it(`extracts every file via ${via} despite a PS7 PSModulePath`, async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "ay-zip-"));
      const prev = process.env.PSModulePath;
      try {
        const zip = makeZip(dir);
        const out = path.join(dir, "out");
        mkdirSync(out);
        process.env.PSModulePath = poisonedModulePath;
        // A tar.exe that doesn't exist forces the Expand-Archive fallback.
        await extractZipWindows(zip, out, via === "tar" ? undefined : path.join(dir, "no-tar.exe"));
        expect(existsSync(path.join(out, "agent-yes-win32-x64.exe"))).toBe(true);
        expect(existsSync(path.join(out, "ayrs.exe"))).toBe(true);
      } finally {
        if (prev === undefined) delete process.env.PSModulePath;
        else process.env.PSModulePath = prev;
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("runs nothing that was in the archive", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-zip-"));
    try {
      const zip = makeZip(dir);
      const out = path.join(dir, "out");
      mkdirSync(out);
      // It fails with these arguments, and nothing is unpacked then.
      const other = path.join(sysRoot, "System32", "whoami.exe");
      for (const name of ["powershell.exe", "tar.exe"]) copyFileSync(other, path.join(out, name));
      await extractZipWindows(zip, out, path.join(dir, "no-tar.exe"));
      expect(existsSync(path.join(out, "ayrs.exe"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes paths from the current directory on", async () => {
    const dir = mkdtempSync("ay-zip-");
    try {
      const zip = makeZip(dir);
      const out = path.join(dir, "out");
      mkdirSync(out);
      await extractZipWindows(zip, out);
      expect(existsSync(path.join(out, "ayrs.exe"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws instead of returning silently on a corrupt zip", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-zip-"));
    try {
      const zip = path.join(dir, "bad.zip");
      writeFileSync(zip, "not a zip");
      await expect(extractZipWindows(zip, dir)).rejects.toThrow(/Failed to extract/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("extractedBinaries", () => {
  it("names every extracted regular file, but archives and texts", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ay-bin-"));
    try {
      for (const name of ["agent-yes-linux-x64", "ayrs", "temp.tar.gz", "notes.md"])
        writeFileSync(path.join(dir, name), "x");
      mkdirSync(path.join(dir, "sub"));
      expect(extractedBinaries(dir).sort()).toEqual(["agent-yes-linux-x64", "ayrs"]);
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

    it("reuses the same file and replaces any other", () => {
      const dist = install("nested", `1.272.0-${key}`, ["ayrs"]);
      const packaged = path.join(path.dirname(dist), "node_modules", pkgName, "bin", "ayrs" + ext);
      const copy = path.join(versionDir(), "ayrs" + ext);
      mkdirSync(versionDir(), { recursive: true });
      for (const other of ["BIN", "a partial download"]) {
        writeFileSync(copy, other);
        expect(cachedCopy(packaged, "ayrs" + ext)).toBe(copy);
        expect(readFileSync(copy, "utf8")).toBe("bin");
      }
      const { ino } = statSync(copy);
      expect(cachedCopy(packaged, "ayrs" + ext)).toBe(copy);
      expect(statSync(copy).ino).toBe(ino);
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
