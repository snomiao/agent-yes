/**
 * Rust binary helper - finds or downloads the appropriate prebuilt binary
 */

import { execFileSync } from "child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "fs";
import { chmod, copyFile } from "fs/promises";
import path from "path";
import { compareVersions, getInstalledPackage } from "./versionChecker.ts";

// Platform/arch to binary name mapping
const PLATFORM_MAP: Record<string, string> = {
  "linux-x64": "agent-yes-linux-x64-musl", // Use musl for better compatibility
  "linux-arm64": "agent-yes-linux-arm64-musl",
  "darwin-x64": "agent-yes-darwin-x64",
  "darwin-arm64": "agent-yes-darwin-arm64",
  "win32-x64": "agent-yes-win32-x64",
};

/**
 * Get the binary name for the current platform
 */
export function getBinaryName(): string {
  const platform = process.platform;
  const arch = process.arch;
  const key = `${platform}-${arch}`;

  const binaryName = PLATFORM_MAP[key];
  if (!binaryName) {
    throw new Error(
      `Unsupported platform: ${platform}-${arch}. ` +
        `Supported: ${Object.keys(PLATFORM_MAP).join(", ")}`,
    );
  }

  return binaryName + (platform === "win32" ? ".exe" : "");
}

/**
 * npm platform packages. A release can carry this version's native binaries
 * as `agent-yes@<version>-<platform>` packages, which the main package pulls
 * in as optional dependencies named `agent-yes-<platform>` (rustify's packer,
 * `rustify` in package.json). The package manager then installs the one for
 * this machine, so nothing has to be downloaded on the first run.
 *
 * Its binaries sit in its `bin/` under fixed names: the runner as
 * `agent-yes-native`, plus `ayrs` and (Windows) `ay-spawn-hidden.exe`. The
 * runner is deliberately NOT called `agent-yes`: ayrs uses a sibling named
 * `agent-yes` as the `ay` command (rs/src/serve/control.rs `ay_bin`), and here
 * that command must stay the JavaScript one on PATH, as it is for a download.
 */
export const PLATFORM_PACKAGE = "agent-yes";
export const NATIVE_RUNNER = "agent-yes-native";

/** This machine's platform key as the platform packages name it (`darwin-arm64`). */
export function platformKey(): string {
  const os = process.platform === "android" ? "linux" : process.platform;
  return `${os}-${process.arch}`;
}

let platformPackageFrom: string | null = null;

/** Test-only: search for the platform package from `dir` instead of this module's own dir. */
export function _setPlatformPackageFromForTesting(dir: string | null): void {
  platformPackageFrom = dir;
}

/**
 * The `bin/` dir of the platform package installed for this machine, or
 * undefined when there is none: a release that predates the platform
 * packages, optional dependencies left out (`--omit=optional`), a platform
 * without a build, or a dev checkout. Only a package of exactly this version
 * counts — a stale one elsewhere on the lookup path must never be run.
 *
 * Looks the package up the way Node resolves a dependency: `node_modules/`
 * in this module's dir and in every dir above it. That covers the nested
 * (`agent-yes/node_modules/agent-yes-<platform>`) and the hoisted layout.
 */
export function getPlatformPackageBinDir(): string | undefined {
  const key = platformKey();
  const name = `${PLATFORM_PACKAGE}-${key}`;
  const want = `${getInstalledPackage().version}-${key}`;
  let dir = platformPackageFrom ?? import.meta.dirname ?? import.meta.dir;
  for (;;) {
    if (path.basename(dir) !== "node_modules") {
      const manifest = path.join(dir, "node_modules", name, "package.json");
      try {
        const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { version?: string };
        // The nearest one is the one Node would load; if it is not this
        // version's, do not look further for one that is.
        return pkg.version === want ? path.join(path.dirname(manifest), "bin") : undefined;
      } catch {
        /* not here (or unreadable) — keep walking up */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * `name` (no extension) from this machine's platform package, or undefined
 * when the package is not installed or did not ship it. On Windows this is
 * the copy in this version's cache dir (see runFromCopy).
 */
export function findInPlatformPackage(name: string): string | undefined {
  const dir = getPlatformPackageBinDir();
  if (!dir) return undefined;
  const file = name + (process.platform === "win32" ? ".exe" : "");
  const p = path.join(dir, file);
  if (!existsSync(p)) return undefined;
  return runFromCopy() ? cachedCopy(p, file) : ensureExecutable(p);
}

/**
 * Windows: run the platform package's binaries from a copy, never from the
 * package itself. A running .exe keeps its file in use, and upgrading the
 * package means removing that file. npm then leaves the old package dir behind
 * (EPERM on cleanup). bun, when the running file has no other name (its cache
 * was cleared, or lives on another volume), swaps the files and then spins a
 * CPU core until every old binary has exited. An upgrade, `ay`'s own
 * auto-update included, would hang for as long as the serve daemon or any
 * agent runs. The copy sits in this version's cache dir under the names a
 * download uses, so the package manager never has to replace a running image.
 * Elsewhere a running binary does not block replacing its file, so the
 * package's own file runs.
 */
let runFromCopyOverride: boolean | null = null;

/** Test-only: force copy mode on or off (null = the platform default). */
export function _setRunFromCopyForTesting(on: boolean | null): void {
  runFromCopyOverride = on;
}

function runFromCopy(): boolean {
  return runFromCopyOverride ?? process.platform === "win32";
}

/**
 * `src` copied to `<this version's cache dir>/<name>`, returning the copy's
 * path. A copy of the same size already there is reused: an earlier run's, or
 * this version's own download, which is the same build.
 *
 * The copy is written to a temp file and renamed into place, so a concurrent
 * run never sees a partial binary. Returns `src` when no copy can be made
 * (e.g. a read-only cache), which means running from the package as before.
 */
export function cachedCopy(src: string, name: string): string {
  const dir = path.join(getCacheBinRoot(), getInstalledPackage().version);
  const dest = path.join(dir, name);
  try {
    const size = statSync(src).size;
    const sameSize = () => {
      try {
        return statSync(dest).size === size;
      } catch {
        return false;
      }
    };
    if (sameSize()) return ensureExecutable(dest);
    mkdirSync(dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    copyFileSync(src, tmp);
    try {
      renameSync(tmp, dest);
    } catch {
      // Another run got there first, or a different file sits there and is
      // running (Windows will not replace it).
      rmSync(tmp, { force: true });
      if (!sameSize()) return src;
    }
    return ensureExecutable(dest);
  } catch {
    return src;
  }
}

/**
 * The version-scoped download cache root (`~/.cache/agent-yes/bin/`) WITHOUT
 * the version segment. Independent of `getBinDir()`'s npm-package shortcut:
 * GC only ever touches the user cache, never a packaged bin dir.
 */
function getCacheBinRoot(): string {
  const cacheDir =
    process.env.AGENT_YES_CACHE_DIR ||
    path.join(
      process.env.XDG_CACHE_HOME || path.join(process.env.HOME || "/tmp", ".cache"),
      "agent-yes",
    );

  return path.join(cacheDir, "bin");
}

/**
 * Get the directory where binaries are stored
 */
export function getBinDir(): string {
  // First check for binaries in the npm package
  const packageBinDir = path.resolve(import.meta.dirname ?? import.meta.dir, "../bin");
  if (existsSync(packageBinDir)) {
    return packageBinDir;
  }

  // Fall back to user's cache directory.
  //
  // IMPORTANT: scope the cache by package version. The download cache is shared
  // across every agent-yes version a user has ever run, but the binary filename
  // (e.g. agent-yes-win32-x64.exe) is NOT version-qualified — so without a
  // version segment, findRustBinary() would happily return a stale binary that a
  // previous (older) release downloaded, and a published binary fix would never
  // reach a machine that already has one cached. A version segment makes a new
  // release miss the path and re-download; old binaries sit harmlessly beside it.
  return path.join(getCacheBinRoot(), getInstalledPackage().version);
}

// Only a strict `x.y.z` release version is ever eligible for GC. A pre-release
// or dev suffix (e.g. `1.270.0-beta.0`) is never deleted, even if semver would
// order it below the current version — a user may still be running it.
const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;

export interface BinaryGcResult {
  /** Version dir names that were removed. */
  removed: string[];
  /** Total bytes of removed files. */
  freedBytes: number;
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) total += dirSizeBytes(p);
      else if (entry.isFile()) {
        try {
          total += statSync(p).size;
        } catch {
          /* raced with deletion — count what we can */
        }
      }
    }
  } catch {
    /* unreadable dir — best effort */
  }
  return total;
}

/**
 * Delete versioned binary cache dirs strictly older than the CURRENT package
 * version.
 *
 * `~/.cache/agent-yes/bin/<version>/` accumulates one dir per release a user
 * has ever run (PERFORMANCE-EVENT 2026-08-13), each holding a ~20-30 MiB
 * binary that nothing ever cleaned up. Keep the current version; delete only
 * dirs named `x.y.z` that compare strictly less than it (never pre-release /
 * dev, never anything newer or malformed). Idempotent and best-effort: a dir
 * that cannot be removed simply survives until the next run.
 */
export function gcOldBinaryDirs(): BinaryGcResult {
  const result: BinaryGcResult = { removed: [], freedBytes: 0 };
  const current = getInstalledPackage().version;
  if (!STRICT_SEMVER.test(current)) return result; // dev/pre-release current — do nothing

  const root = getCacheBinRoot();
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return result; // no cache dir at all — nothing to collect
  }

  for (const name of entries) {
    if (!STRICT_SEMVER.test(name)) continue;
    if (compareVersions(name, current) >= 0) continue;
    const dir = path.join(root, name);
    const size = dirSizeBytes(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
      result.removed.push(name);
      result.freedBytes += size;
    } catch {
      // locked/in-use dir — leave it for the next run
    }
  }
  return result;
}

/**
 * Find the Rust binary, checking multiple locations
 */
export function findRustBinary(verbose = false): string | undefined {
  const binaryName = getBinaryName();

  const ext = process.platform === "win32" ? ".exe" : "";
  const platformBinDir = getPlatformPackageBinDir();
  const packaged = platformBinDir && path.join(platformBinDir, `${NATIVE_RUNNER}${ext}`);
  // On Windows the runner runs from its copy in the cache dir, named the way a
  // download names it (see runFromCopy).
  const platformRunner =
    packaged && existsSync(packaged)
      ? runFromCopy()
        ? cachedCopy(packaged, binaryName)
        : packaged
      : undefined;
  const searchPaths = [
    // 1. Check relative to this script (in the repo during development)
    path.resolve(import.meta.dirname ?? import.meta.dir, `../rs/target/release/agent-yes${ext}`),
    path.resolve(import.meta.dirname ?? import.meta.dir, `../rs/target/debug/agent-yes${ext}`),

    // 2. This version's npm platform package, installed with the package
    ...(platformRunner ? [platformRunner] : []),

    // 3. Check in npm package bin directory
    path.join(getBinDir(), binaryName),

    // 4. Check in user's cache directory
    path.join(getBinDir(), binaryName),
  ];

  if (verbose) {
    console.log(`[rust] Looking for binary: ${binaryName}`);
    console.log(`[rust] Search paths:`);
    if (!platformRunner) {
      console.log(
        `[rust]   - npm platform package ${PLATFORM_PACKAGE}-${platformKey()}: not installed`,
      );
    }
  }

  for (const p of searchPaths) {
    if (verbose) {
      console.log(`[rust]   - ${p}: ${existsSync(p) ? "FOUND" : "not found"}`);
    }
    if (existsSync(p)) {
      return p === platformRunner ? ensureExecutable(p) : p;
    }
  }

  return undefined;
}

/**
 * Locate the `ay-spawn-hidden` launcher (Windows-only). Returns undefined off
 * Windows, or when the launcher isn't present — older installs, or a release
 * that predates it. Callers MUST fall back to spawning the program directly.
 *
 * The launcher is a second `[[bin]]` built alongside `agent-yes`, so it sits
 * next to the Rust binary in every install shape: the cargo `target/` build
 * dir, the downloaded release bin dir (getBinDir), and `~/.cargo/bin` on PATH.
 */
export function findSpawnHiddenLauncher(): string | undefined {
  if (process.platform !== "win32") return undefined;

  const dir = import.meta.dirname ?? import.meta.dir;
  const searchPaths = [
    // 1. Dev build, right next to the target/release agent-yes.exe
    path.resolve(dir, "../rs/target/release/ay-spawn-hidden.exe"),
    path.resolve(dir, "../rs/target/debug/ay-spawn-hidden.exe"),
    // 2. This version's npm platform package (the Windows ones carry it).
    findInPlatformPackage("ay-spawn-hidden") ?? "",
    // 3. npm package bin / version-scoped download cache (getBinDir), where the
    //    win32 release zip extracts it beside agent-yes-win32-x64.exe.
    path.join(getBinDir(), "ay-spawn-hidden.exe"),
    // 4. cargo-installed (`bun run build:rs`) → on PATH.
    Bun.which("ay-spawn-hidden") ?? "",
  ];

  for (const p of searchPaths) {
    if (p && existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Locate the `agent-yes-tray` binary (the system-tray companion). Returns
 * undefined when it isn't present (not built / not shipped for this platform —
 * Windows-first today). Unlike the spawn-hidden launcher this is NOT gated to
 * Windows, so macOS/Linux builds are found once they exist. Lives in its OWN
 * crate (rs-tray), so it sits under rs-tray/target rather than rs/target.
 */
export function findTrayLauncher(): string | undefined {
  const exe = process.platform === "win32" ? "agent-yes-tray.exe" : "agent-yes-tray";
  const dir = import.meta.dirname ?? import.meta.dir;
  const searchPaths = [
    path.resolve(dir, `../rs-tray/target/release/${exe}`),
    path.resolve(dir, `../rs-tray/target/debug/${exe}`),
    path.join(getBinDir(), exe),
    Bun.which("agent-yes-tray") ?? "",
  ];
  for (const p of searchPaths) {
    if (p && existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Locate the `ayrs` binary (the Rust `serve` daemon). Same install shapes as
 * the agent runtime — a dev `rs/target` build, this version's npm platform
 * package, the downloaded release bin dir (CI ships ayrs in every platform
 * bundle since #473), or `~/.cargo/bin` on PATH after `bun run build:rs`.
 * Undefined when absent (an older release, or a platform whose bundle
 * predates it) — callers fall back to the TS server.
 */
export function findAyrsBinary(): string | undefined {
  const exe = process.platform === "win32" ? "ayrs.exe" : "ayrs";
  const dir = import.meta.dirname ?? import.meta.dir;
  const searchPaths = [
    path.resolve(dir, `../rs/target/release/${exe}`),
    path.resolve(dir, `../rs/target/debug/${exe}`),
    findInPlatformPackage("ayrs") ?? "",
    path.join(getBinDir(), exe),
    Bun.which("ayrs") ?? "",
  ];
  for (const p of searchPaths) {
    if (p && existsSync(p)) return ensureExecutable(p);
  }
  return undefined;
}

/**
 * Repair a binary that is present but not executable (POSIX only; Windows has
 * no exec bit). A release bundle that lost its modes in transit, or a cache
 * written by an older fetcher that only chmod'ed the main binary, leaves
 * `ayrs` as a plain file: the daemon then dies with EACCES on every restart
 * and the supervisor loops forever. Best effort — a read-only cache keeps
 * failing, and the caller's spawn reports that.
 */
export function ensureExecutable(p: string): string {
  if (process.platform === "win32") return p;
  try {
    accessSync(p, fsConstants.X_OK);
  } catch {
    try {
      chmodSync(p, 0o755);
    } catch {
      /* read-only cache — leave the spawn to report it */
    }
  }
  return p;
}

/**
 * Mark every regular file a release bundle extracted into `dir` executable.
 * The tarball carries ayrs (and friends) next to the main binary; the modes
 * they arrive with are whatever the packaging pipeline preserved, which has
 * been "none" (CI artifacts drop Unix permissions). Chmod'ing the main binary
 * alone (the old behaviour) left ayrs non-executable — see ensureExecutable.
 */
export async function chmodExtractedBinaries(dir: string): Promise<string[]> {
  const fixed: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    let isFile = false;
    try {
      isFile = statSync(p).isFile();
    } catch {
      continue;
    }
    if (!isFile || /\.(tar\.gz|zip|json|txt|md)$/i.test(name)) continue;
    await chmod(p, 0o755);
    fixed.push(name);
  }
  return fixed;
}

/**
 * Get GitHub release download URL for the binary
 */
export function getDownloadUrl(version = "latest"): string {
  const binaryName = getBinaryName().replace(/\.exe$/, "");
  const isWindows = process.platform === "win32";
  const ext = isWindows ? ".zip" : ".tar.gz";

  if (version === "latest") {
    return `https://github.com/snomiao/agent-yes/releases/latest/download/${binaryName}${ext}`;
  }

  return `https://github.com/snomiao/agent-yes/releases/download/v${version}/${binaryName}${ext}`;
}

/**
 * Extract a release .zip on Windows.
 *
 * Prefers the bsdtar that ships in System32 (Windows 10 1803+), which reads
 * zips natively. Falls back to Windows PowerShell's Expand-Archive with
 * PSModulePath cleared: when `ay` runs from a PowerShell 7 session the
 * inherited PSModulePath makes powershell.exe 5.1 load PS7's Archive module,
 * whose Expand-Archive throws "ExtractToDirectory ... argument count 3" and
 * extracts nothing (while still exiting 0).
 */
export async function extractZipWindows(
  zipPath: string,
  destDir: string,
  // Overridable so tests can exercise the Expand-Archive fallback.
  tarExe = path.join(
    process.env.SystemRoot || process.env.windir || "C:\\Windows",
    "System32",
    "tar.exe",
  ),
): Promise<void> {
  const run = async (cmd: string[], env?: Record<string, string | undefined>) => {
    const proc = Bun.spawn(cmd, { cwd: destDir, env, stdio: ["ignore", "pipe", "pipe"] });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    return { code, stderr: stderr.trim() };
  };
  const errors: string[] = [];

  if (existsSync(tarExe)) {
    try {
      const r = await run([tarExe, "-xf", zipPath, "-C", destDir]);
      if (r.code === 0) return;
      errors.push(`tar exited ${r.code}: ${r.stderr}`);
    } catch (err) {
      errors.push(`tar: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === "psmodulepath") delete env[k];
  const quote = (p: string) => `'${p.replace(/'/g, "''")}'`;
  const r = await run(
    [
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(destDir)} -Force`,
    ],
    env,
  );
  if (r.code === 0) return;
  errors.push(`Expand-Archive exited ${r.code}: ${r.stderr}`);
  throw new Error(`Failed to extract ${zipPath}:\n${errors.join("\n")}`);
}

/**
 * Download and extract the binary
 */
export async function downloadBinary(verbose = false): Promise<string> {
  const binDir = getBinDir();
  const binaryName = getBinaryName();
  const binaryPath = path.join(binDir, binaryName);

  // Create bin directory if needed
  mkdirSync(binDir, { recursive: true });

  // Pin the download to THIS package's version, not "latest". The shim is
  // version-pinned by bunx/npm, so its binary must match — pulling "latest"
  // could fetch a newer binary than the shim expects, and is incoherent with
  // the version-scoped cache dir above. The release flow guarantees vX's
  // binaries are uploaded before agent-yes@X is published.
  const url = getDownloadUrl(getInstalledPackage().version);
  if (verbose) {
    console.log(`[rust] Downloading binary from: ${url}`);
  }

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download binary: ${response.status} ${response.statusText}`);
  }

  const isWindows = process.platform === "win32";

  if (isWindows) {
    // For Windows, download and extract zip
    const tempZipPath = path.join(binDir, "temp.zip");
    await Bun.write(tempZipPath, await response.arrayBuffer());

    await extractZipWindows(tempZipPath, binDir);

    // Clean up
    try {
      unlinkSync(tempZipPath);
    } catch {}
  } else {
    // For Unix, download and extract tar.gz
    const tarPath = path.join(binDir, "temp.tar.gz");
    await Bun.write(tarPath, await response.arrayBuffer());

    // Extract using tar command
    const proc = Bun.spawn(["tar", "-xzf", tarPath, "-C", binDir], {
      cwd: binDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await proc.exited;

    // The extracted file might have a different name, find and rename it
    const extractedName = binaryName.replace(/-musl$/, "").replace(/-gnu$/, "");
    const possibleNames = ["agent-yes", extractedName, binaryName];

    for (const name of possibleNames) {
      const extractedPath = path.join(binDir, name);
      if (existsSync(extractedPath) && extractedPath !== binaryPath) {
        try {
          await copyFile(extractedPath, binaryPath);
          unlinkSync(extractedPath);
        } catch {}
        break;
      }
    }

    // Clean up tar file
    try {
      unlinkSync(tarPath);
    } catch {}

    // Make everything the bundle shipped executable — ayrs and the other
    // helpers alongside the main binary, not just binaryPath.
    await chmodExtractedBinaries(binDir);
    await chmod(binaryPath, 0o755);
  }

  // Every extractor above can fail quietly (non-zero exit, error only on
  // stderr). Never hand back a path that isn't there — the caller would spawn
  // it and die with a misleading "Rust binary not found".
  if (!existsSync(binaryPath)) {
    throw new Error(`Downloaded ${url} but ${binaryPath} is missing after extraction`);
  }

  if (verbose) {
    console.log(`[rust] Binary downloaded to: ${binaryPath}`);
  }

  return binaryPath;
}

/**
 * Get the version of a Rust binary by running it with --version
 */
function getRustBinaryVersion(binaryPath: string): string | null {
  try {
    const output = execFileSync(binaryPath, ["--version"], {
      timeout: 5000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    // Output is like "agent-yes 1.72.3" or "agent-yes v1.72.3"
    const match = output.match(/(\d+\.\d+\.\d+)/);
    return match ? (match[1] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Locate a local dev build from its binary path: `<rsDir>/target/{release,debug}/agent-yes[.exe]`.
 * Accepts both `/` and `\` separators — `path.resolve` yields backslashes on
 * Windows, and a `/`-only match silently disabled the auto-rebuild there (the
 * stale `target/release` exe then kept shipping bugs already fixed on main).
 * Returns undefined for a downloaded/cached (non-dev) binary.
 */
export function devBuildInfo(
  binaryPath: string,
): { rsDir: string; isRelease: boolean } | undefined {
  const m = binaryPath.match(/^(.*)[\\/]target[\\/](release|debug)[\\/]agent-yes(?:\.exe)?$/);
  if (!m) return undefined;
  return { rsDir: m[1]!, isRelease: m[2] === "release" };
}

/**
 * findAyrsBinary, downloading this version's release bundle (which carries
 * ayrs) when it is missing. The bundle used to arrive only with the first
 * `ay <cli>` run, so on a fresh install `ay serve` either fell back to the
 * TypeScript server without saying why it had no ayrs, or — for what only
 * ayrs can do (`--join`, `join-secret`) — failed outright.
 */
export async function ensureAyrsBinary(verbose = false): Promise<string | undefined> {
  const found = findAyrsBinary();
  if (found) return found;
  try {
    process.stderr.write(`ay serve: fetching the Rust daemon (ayrs) for this version…\n`);
    await getRustBinary({ verbose, forceDownload: !!findRustBinary() });
  } catch (err) {
    if (verbose) console.error(`[rust] ${err instanceof Error ? err.message : String(err)}`);
  }
  return findAyrsBinary();
}

/**
 * Check if a binary path is inside a git repo (dev build), and rebuild if outdated.
 * Returns the same path if up-to-date or rebuilt, undefined if rebuild failed.
 */
function autoRebuildIfOutdated(binaryPath: string, verbose: boolean): boolean {
  // Only auto-rebuild for local dev builds (target/release or target/debug)
  const dev = devBuildInfo(binaryPath);
  if (!dev) {
    return true; // not a dev build, skip
  }

  const binaryVersion = getRustBinaryVersion(binaryPath);
  const pkgVersion = getInstalledPackage().version;
  if (verbose) {
    console.log(`[rust] Binary version: ${binaryVersion}, package version: ${pkgVersion}`);
  }

  if (binaryVersion === pkgVersion) {
    return true; // up to date
  }

  // Find the rs/ directory relative to the binary (binary is at rs/target/release/agent-yes)
  const { rsDir, isRelease } = dev;
  if (!existsSync(path.join(rsDir, "Cargo.toml"))) {
    if (verbose) console.log(`[rust] Cannot find Cargo.toml at ${rsDir}, skipping rebuild`);
    return true; // can't rebuild, use as-is
  }

  process.stderr.write(
    `\x1b[33m[rust] Binary outdated (${binaryVersion ?? "unknown"} → ${pkgVersion}), rebuilding…\x1b[0m\n`,
  );

  try {
    const args = ["build", ...(isRelease ? ["--release"] : [])];
    execFileSync("cargo", args, {
      cwd: rsDir,
      stdio: "inherit",
      timeout: 300_000, // 5 min max
    });
    // Only the target/ binary is rebuilt — we deliberately do NOT `cargo install`
    // a system-wide `agent-yes`. The launcher is the single global command (it's
    // what's linked onto PATH) and it spawns this binary from target/release via
    // findRustBinary(); a cargo-installed `agent-yes` would shadow that launcher.
    process.stderr.write(`\x1b[32m[rust] Rebuild complete\x1b[0m\n`);
    return true;
  } catch {
    process.stderr.write(`\x1b[31m[rust] Auto-rebuild failed, using outdated binary\x1b[0m\n`);
    return true; // still usable, just old
  }
}

/**
 * macOS only: does `binaryPath` carry a code signature the kernel will accept?
 *
 * On Apple Silicon an arm64 Mach-O with no (or a broken) signature is SIGKILLed
 * at exec — no stderr, just exit 137 — so a cached download damaged on disk
 * makes every `ay <cli>` die silently right after the version banner. Release
 * binaries are linker-signed (ad-hoc), so `codesign --verify` passing is the
 * cheap "will this even start" check. Off macOS, or when `codesign` itself is
 * unavailable, report valid: never block a run on the probe.
 */
export function hasValidMacSignature(binaryPath: string): boolean {
  if (process.platform !== "darwin") return true;
  try {
    execFileSync("codesign", ["--verify", binaryPath], { timeout: 10_000, stdio: "ignore" });
    return true;
  } catch (err) {
    // ENOENT → no codesign on this machine; can't tell, so don't block.
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

/**
 * Get or download the Rust binary
 */
export async function getRustBinary(
  options: {
    verbose?: boolean;
    forceDownload?: boolean;
  } = {},
): Promise<string> {
  const { verbose = false, forceDownload = false } = options;

  // Startup GC: collect cache dirs left behind by OLDER package versions (each
  // release pins its own <version>/ subdir; nothing ever deleted them — see
  // PERFORMANCE-EVENT 2026-08-13). Safe and idempotent: only strict x.y.z dirs
  // that are strictly below the current version are removed, never this
  // version's dir, and all failures are swallowed.
  try {
    const freed = gcOldBinaryDirs();
    if (verbose && freed.removed.length > 0) {
      console.log(
        `[rust] GC removed ${freed.removed.length} old binary cache dir(s): ${freed.removed.join(", ")}`,
      );
    }
  } catch {
    /* never block the agent run on cache GC */
  }

  // First try to find existing binary
  if (!forceDownload) {
    const existing = findRustBinary(verbose);
    if (existing && !devBuildInfo(existing) && !hasValidMacSignature(existing)) {
      // A downloaded binary macOS would SIGKILL on exec: drop it and fall
      // through to a fresh download instead of dying silently.
      process.stderr.write(
        `\x1b[33m[rust] Cached binary has an invalid code signature, re-downloading: ${existing}\x1b[0m\n`,
      );
      try {
        unlinkSync(existing);
      } catch {}
    } else if (existing) {
      if (verbose) {
        console.log(`[rust] Using existing binary: ${existing}`);
      }
      // Auto-rebuild if it's a dev build and version is outdated
      autoRebuildIfOutdated(existing, verbose);
      return existing;
    }
  }

  // Download if not found
  if (verbose) {
    console.log(`[rust] Binary not found, downloading...`);
  }

  try {
    return await downloadBinary(verbose);
  } catch (err) {
    throw new Error(
      `Failed to get Rust binary: ${err instanceof Error ? err.message : err}\n` +
        `You can build manually with: cd rs && cargo build --release`,
    );
  }
}
