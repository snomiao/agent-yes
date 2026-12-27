import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  _setCacheBinRootsForTesting,
  _setDevCheckoutForTesting,
  binaryVersion,
  cacheBinRoots,
  ensureAyrsBinary,
  findAyrsBinary,
  findRustBinary,
  gcOldBinaryDirs,
  getBinaryName,
  getBinDir,
  isDevCheckout,
} from "./rustBinary.ts";
import { runClean } from "./ownEnv.ts";
import { _setInstalledPackageForTesting } from "./versionChecker.ts";

// The download runs in a process of its own; here it is only looked at.
vi.mock("./ownEnv.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ownEnv.ts")>()),
  runClean: vi.fn(),
}));

// An ayrs on PATH (`~/.cargo/bin`, or a build from another worktree) must only
// run when it is exactly this version, unless this package is a dev checkout.
// Otherwise the lookup passes it over and ensureAyrsBinary fetches the
// matching release. An old ayrs that ignores AY_WEBRTC_URL and never stamps
// the serve heartbeat would host the wrong room and restart-loop forever.
describe("ayrs on PATH: only this version", () => {
  const isWin = process.platform === "win32";
  const repo = path.resolve(import.meta.dirname, "..");
  const localBuild = ["release", "debug"].some((p) =>
    existsSync(path.join(repo, "rs", "target", p, "ayrs")),
  );
  const repoBin = existsSync(path.join(repo, "bin"));
  // A POSIX shell script stands in for ayrs; Windows can't exec one directly.
  const skip = isWin || localBuild || repoBin;

  let tmp: string;
  let fakeDir: string;
  const prevPath = process.env.PATH;

  function fakeAyrs(prints: string): string {
    const p = path.join(fakeDir, "ayrs");
    // A new name each time: binaryVersion memoizes per (path, size, mtime).
    rmSync(p, { force: true });
    writeFileSync(p, `#!/bin/sh\necho "${prints}"\n`, { mode: 0o755 });
    return p;
  }

  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ay-gate-"));
    fakeDir = path.join(tmp, "path-bin");
    mkdirSync(fakeDir, { recursive: true });
    process.env.PATH = `${fakeDir}${path.delimiter}${prevPath ?? ""}`;
    _setCacheBinRootsForTesting([path.join(tmp, "cache", "bin")]);
    _setInstalledPackageForTesting({ name: "agent-yes", version: "1.309.0" });
  });
  afterEach(() => {
    _setDevCheckoutForTesting(null);
    vi.restoreAllMocks();
  });
  afterAll(() => {
    process.env.PATH = prevPath;
    _setCacheBinRootsForTesting(null);
    _setInstalledPackageForTesting(null);
    rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(skip)("passes over an ayrs on PATH of another version", () => {
    _setDevCheckoutForTesting(false);
    fakeAyrs("ayrs 1.300.0 (old build)");
    expect(findAyrsBinary()).toBeUndefined();
  });

  it.skipIf(skip)("compares the full version, pre-release included", () => {
    _setDevCheckoutForTesting(false);
    _setInstalledPackageForTesting({ name: "agent-yes", version: "1.309.0-ci.5" });
    try {
      fakeAyrs("ayrs 1.309.0");
      expect(findAyrsBinary()).toBeUndefined();
      const p = fakeAyrs("ayrs 1.309.0-ci.5 ");
      expect(findAyrsBinary()).toBe(p);
    } finally {
      _setInstalledPackageForTesting({ name: "agent-yes", version: "1.309.0" });
    }
  });

  it.skipIf(skip || !supported())(
    "then fetches this version's release instead, and says which ayrs it skipped",
    async () => {
      _setDevCheckoutForTesting(false);
      const stale = fakeAyrs("ayrs 1.300.0");
      vi.mocked(runClean).mockRejectedValueOnce(new Error("404 Not Found"));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      expect(await ensureAyrsBinary()).toBeUndefined();
      expect(runClean).toHaveBeenCalledTimes(1);
      const [url] = vi.mocked(runClean).mock.calls[0]![1];
      expect(url).toContain("/releases/download/v1.309.0/");
      const said = stderr.mock.calls.map((c) => String(c[0])).join("");
      expect(said).toContain(`not using ${stale} (version 1.300.0, this is 1.309.0)`);
    },
  );

  it.skipIf(skip || !supported())(
    "says why it fetches none that was refused just now",
    async () => {
      _setDevCheckoutForTesting(false);
      fakeAyrs("ayrs 1.300.0");
      mkdirSync(getBinDir(), { recursive: true });
      const refused = path.join(getBinDir(), "download-refused");
      writeFileSync(refused, "the download is another");
      try {
        vi.mocked(runClean).mockClear();
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        expect(await ensureAyrsBinary()).toBeUndefined();
        expect(runClean).not.toHaveBeenCalled();
        expect(stderr.mock.calls).toEqual([
          ["ay serve: no Rust daemon (ayrs): the download is another\n"],
        ]);
      } finally {
        rmSync(refused);
      }
    },
  );

  it.skipIf(skip)("uses an ayrs on PATH of exactly this version", () => {
    _setDevCheckoutForTesting(false);
    const p = fakeAyrs("ayrs 1.309.0");
    expect(findAyrsBinary()).toBe(p);
  });

  it.skipIf(skip)("passes over one that a project may have put on PATH", () => {
    fakeAyrs("ayrs 1.309.0");
    const bin = path.join(tmp, "project", "node_modules", ".bin");
    mkdirSync(path.dirname(bin), { recursive: true });
    renameSync(fakeDir, bin);
    const { PATH } = process.env;
    try {
      for (const entry of [bin, path.relative(process.cwd(), bin)]) {
        process.env.PATH = `${entry}${path.delimiter}${prevPath}`;
        for (const dev of [true, false]) {
          _setDevCheckoutForTesting(dev);
          expect(findAyrsBinary(), entry).toBeUndefined();
        }
      }
    } finally {
      process.env.PATH = PATH;
      renameSync(bin, fakeDir);
    }
  });

  it.skipIf(skip)("in a dev checkout, uses the local build whatever its version", () => {
    _setDevCheckoutForTesting(true);
    const p = fakeAyrs("ayrs 1.300.0");
    expect(findAyrsBinary()).toBe(p);
  });

  it.skipIf(skip)("treats a binary without a version as another version", () => {
    _setDevCheckoutForTesting(false);
    const p = fakeAyrs("no version here");
    expect(binaryVersion(p)).toBeNull();
    expect(findAyrsBinary()).toBeUndefined();
  });

  it("detects this repo as a dev checkout", () => {
    expect(isDevCheckout()).toBe(existsSync(path.join(repo, ".git")));
  });
});

function supported(): boolean {
  try {
    getBinaryName();
    return true;
  } catch {
    return false;
  }
}

// The download cache root. A Windows service has no HOME, so it used to cache
// under \tmp\.cache, apart from a shell whose HOME is the user profile.
describe("cacheBinRoots", () => {
  const bin = (...p: string[]) => path.join(...p, "agent-yes", "bin");
  const legacy = bin("/tmp", ".cache");

  it("keeps AGENT_YES_CACHE_DIR, XDG_CACHE_HOME and HOME first, as before", () => {
    const all = {
      AGENT_YES_CACHE_DIR: "/x/ay",
      XDG_CACHE_HOME: "/x/xdg",
      HOME: "/x/home",
      USERPROFILE: "/x/profile",
    };
    expect(cacheBinRoots(all, "win32")).toEqual([path.join("/x/ay", "bin")]);
    expect(cacheBinRoots({ ...all, AGENT_YES_CACHE_DIR: "" }, "win32")).toEqual([bin("/x/xdg")]);
    expect(cacheBinRoots({ HOME: "/x/home", USERPROFILE: "/x/profile" }, "win32")).toEqual([
      bin("/x/home", ".cache"),
    ]);
  });

  it("passes over a relative one, which would be a place in the current directory", () => {
    const env = { AGENT_YES_CACHE_DIR: "cache", XDG_CACHE_HOME: "./xdg", HOME: "/x/home" };
    expect(cacheBinRoots(env, "linux")).toEqual([bin("/x/home", ".cache")]);
    const home = { HOME: "home", USERPROFILE: "/x/profile" };
    expect(cacheBinRoots(home, "win32")).toEqual([bin("/x/profile", ".cache"), legacy]);
  });

  it("on Windows without HOME, uses the user profile and still reads \\tmp\\.cache", () => {
    expect(cacheBinRoots({ USERPROFILE: "/x/profile", LOCALAPPDATA: "/x/local" }, "win32")).toEqual(
      [bin("/x/profile", ".cache"), legacy],
    );
    expect(cacheBinRoots({ LOCALAPPDATA: "/x/local" }, "win32")).toEqual([bin("/x/local"), legacy]);
    expect(cacheBinRoots({}, "win32")).toEqual([legacy]);
  });

  it("agrees between a service without HOME and a shell whose HOME is the profile", () => {
    const service = cacheBinRoots({ USERPROFILE: "/x/profile" }, "win32");
    const shell = cacheBinRoots({ HOME: "/x/profile", USERPROFILE: "/x/profile" }, "win32");
    expect(service[0]).toBe(shell[0]);
  });

  it("leaves other platforms without HOME on /tmp/.cache", () => {
    expect(cacheBinRoots({ USERPROFILE: "/x/profile" }, "linux")).toEqual([legacy]);
    expect(cacheBinRoots({}, "darwin")).toEqual([legacy]);
  });
});

// A host that cached this version under the old root keeps using it: no
// re-download, nothing missing mid-upgrade. New downloads go to the new root.
describe("reading an older cache root", () => {
  const repo = path.resolve(import.meta.dirname, "..");
  const repoBin = existsSync(path.join(repo, "bin"));
  // findRustBinary prefers the checkout's own build, so skip when one exists —
  // with the `.exe` the lookup itself uses, or a Windows build never matches.
  const localBuild = ["release", "debug"].some((p) =>
    existsSync(
      path.join(
        repo,
        "rs",
        "target",
        p,
        "agent-yes" + (process.platform === "win32" ? ".exe" : ""),
      ),
    ),
  );
  let tmp: string;
  let primary: string;
  let older: string;

  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ay-roots-"));
    primary = path.join(tmp, "new", "bin");
    older = path.join(tmp, "old", "bin");
    _setCacheBinRootsForTesting([primary, older]);
    _setInstalledPackageForTesting({ name: "agent-yes", version: "1.309.0" });
  });
  afterAll(() => {
    _setCacheBinRootsForTesting(null);
    _setInstalledPackageForTesting(null);
    rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(repoBin || localBuild || !supported())(
    "finds this version's binaries under the older root, preferring the new one",
    () => {
      const exe = process.platform === "win32" ? ".exe" : "";
      const oldDir = path.join(older, "1.309.0");
      mkdirSync(oldDir, { recursive: true });
      writeFileSync(path.join(oldDir, getBinaryName()), "bin", { mode: 0o755 });
      writeFileSync(path.join(oldDir, "ayrs" + exe), "bin", { mode: 0o755 });
      _setDevCheckoutForTesting(false);
      try {
        expect(findRustBinary()).toBe(path.join(oldDir, getBinaryName()));
        expect(findAyrsBinary()).toBe(path.join(oldDir, "ayrs" + exe));
        const newDir = path.join(primary, "1.309.0");
        mkdirSync(newDir, { recursive: true });
        writeFileSync(path.join(newDir, "ayrs" + exe), "bin", { mode: 0o755 });
        expect(findAyrsBinary()).toBe(path.join(newDir, "ayrs" + exe));
      } finally {
        _setDevCheckoutForTesting(null);
      }
    },
  );

  it("collects old versions under every root", () => {
    for (const root of [primary, older]) {
      mkdirSync(path.join(root, "1.300.0"), { recursive: true });
      writeFileSync(path.join(root, "1.300.0", "ayrs"), "x");
    }
    // This version's dir stays, whichever root it is under.
    mkdirSync(path.join(older, "1.309.0"), { recursive: true });
    const r = gcOldBinaryDirs();
    expect(r.removed).toEqual(["1.300.0", "1.300.0"]);
    expect(existsSync(path.join(primary, "1.300.0"))).toBe(false);
    expect(existsSync(path.join(older, "1.300.0"))).toBe(false);
    expect(existsSync(path.join(older, "1.309.0"))).toBe(true);
  });
});
