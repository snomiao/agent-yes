/**
 * Rust binary helper - finds or downloads the appropriate prebuilt binary
 */

import { execFileSync, spawnSync } from "child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import path from "path";
import { isCommandPlace } from "./ayScript.ts";
import { HASHES_FILE, type NativeHashes, sha256 } from "./nativeHashes.ts";
import { ownEnv, ownSearchPath, ownWhich, runClean } from "./ownEnv.ts";
import { compareVersions, getInstalledPackage } from "./versionChecker.ts";

// Platform/arch to binary name mapping: the name of the runner and of the
// GitHub release archive it comes in (rust-build.yml's `artifact` of the build
// leg whose `npm` is the key). Every platform of package.json's
// rustify.platforms has one (ts/rustBinary.spec.ts holds the three together).
const PLATFORM_MAP: Record<string, string> = {
  "linux-x64": "agent-yes-linux-x64-musl", // Use musl for better compatibility
  "linux-arm64": "agent-yes-linux-arm64-musl",
  "darwin-x64": "agent-yes-darwin-x64",
  "darwin-arm64": "agent-yes-darwin-arm64",
  "win32-x64": "agent-yes-win32-x64",
  "win32-arm64": "agent-yes-win32-arm64",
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

function sameContent(a: string, b: string): boolean {
  try {
    return statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * `src` copied to `<this version's cache dir>/<name>`, returning the copy's
 * path. The same file already there is reused: an earlier run's copy, or this
 * version's own download.
 *
 * The copy is written to a temp file and renamed into place, so a concurrent
 * run never sees a partial binary. Returns `src` when no copy can be made
 * (e.g. a read-only cache), which means running from the package as before.
 */
export function cachedCopy(src: string, name: string): string {
  const dir = path.join(getCacheBinRoot(), getInstalledPackage().version);
  const dest = path.join(dir, name);
  try {
    if (sameContent(src, dest)) return ensureExecutable(dest);
    mkdirSync(dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    copyFileSync(src, tmp);
    try {
      renameSync(tmp, dest);
    } catch {
      // Another run got there first, or a different file sits there and is
      // running (Windows will not replace it).
      rmSync(tmp, { force: true });
      if (!sameContent(src, dest)) return src;
    }
    return ensureExecutable(dest);
  } catch {
    return src;
  }
}

/**
 * The download cache roots (`~/.cache/agent-yes/bin/`), WITHOUT the version
 * segment. New downloads go to the first one. Any after it are older
 * locations that are still read, so a host that already cached a version
 * there does not fetch it again or break mid-upgrade.
 *
 * Windows without HOME: a service (an oxmgr or Task Scheduler daemon) has no
 * HOME, so its root used to fall to `/tmp/.cache`, i.e. `C:\tmp\.cache`. A
 * shell with HOME set (Git Bash, an ssh session) used `%HOME%\.cache`, so the
 * daemon and the shell kept separate caches. Without HOME, Windows now uses
 * the user profile (`%USERPROFILE%\.cache`, where HOME normally points) and
 * keeps reading `\tmp\.cache`. Everything else is as before.
 *
 * What is in them is run, so the environment has a say only as the user set it
 * (ownEnv), and a relative path, which names a directory of wherever `ay` is
 * started, has none.
 */
export function cacheBinRoots(
  env: NodeJS.ProcessEnv = ownEnv(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const under = (cacheHome: string) => path.join(cacheHome, "agent-yes", "bin");
  const { AGENT_YES_CACHE_DIR: dir = "", XDG_CACHE_HOME: xdg = "" } = env;
  if (path.isAbsolute(dir)) return [path.join(dir, "bin")];
  if (path.isAbsolute(xdg)) return [under(xdg)];
  if (path.isAbsolute(env.HOME ?? "")) return [under(path.join(env.HOME!, ".cache"))];
  const legacy = under(path.join("/tmp", ".cache"));
  if (platform === "win32") {
    if (env.USERPROFILE) return [under(path.join(env.USERPROFILE, ".cache")), legacy];
    if (env.LOCALAPPDATA) return [under(env.LOCALAPPDATA), legacy];
  }
  return [legacy];
}

let cacheBinRootsOverride: string[] | null = null;

/** Test-only: use these cache roots instead of the ones the environment gives. */
export function _setCacheBinRootsForTesting(roots: string[] | null): void {
  cacheBinRootsOverride = roots;
}

function allCacheBinRoots(): string[] {
  return cacheBinRootsOverride ?? cacheBinRoots();
}

/**
 * The root new downloads go to. Independent of `getBinDir()`'s npm-package
 * shortcut: older versions are removed from the user cache only.
 */
function getCacheBinRoot(): string {
  return allCacheBinRoots()[0]!;
}

/**
 * Every dir where this version's binaries may sit: getBinDir() (where
 * downloads go) first, then this version's dir under each older cache root.
 */
function getBinDirs(): string[] {
  const version = getInstalledPackage().version;
  return [
    getBinDir(),
    ...allCacheBinRoots()
      .slice(1)
      .map((root) => path.join(root, version)),
  ];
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

/**
 * How rustify's launcher names the commands directories it keeps in a version
 * dir of this cache (`<version>/commands-<hash>/`, see ts/ayScript.ts). They
 * hold the native file that a package manager's shim for `ay` starts. They
 * are the launcher's to remove, when their install is gone: never ours.
 */
const COMMANDS_DIR_PREFIX = "commands-";

/** The bytes under `dir`; with `ownOnly`, without the launcher's commands directories in it. */
function dirSizeBytes(dir: string, ownOnly = false): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ownOnly && entry.name.startsWith(COMMANDS_DIR_PREFIX)) continue;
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
 *
 * A version dir is emptied of everything but the launcher's commands
 * directories (COMMANDS_DIR_PREFIX), and removed only when it is empty then.
 * An older install can still be in use beside this one (bun's and npm's, say),
 * and on Windows bun's shim for its `ay` points into such a directory: bun
 * cannot repair a shim whose target was deleted under it.
 *
 * Also deletes what launches of this version left that were killed while they
 * downloaded the runner.
 */
export function gcOldBinaryDirs(): BinaryGcResult {
  removeLeftDownloads(getBinDir());
  const result: BinaryGcResult = { removed: [], freedBytes: 0 };
  const current = getInstalledPackage().version;
  if (!STRICT_SEMVER.test(current)) return result; // dev/pre-release current — do nothing

  // Every root, the older ones too: nothing else would ever clean those.
  for (const root of allCacheBinRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue; // no cache dir there — nothing to collect
    }

    for (const name of entries) {
      if (!STRICT_SEMVER.test(name)) continue;
      if (compareVersions(name, current) >= 0) continue;
      const dir = path.join(root, name);
      const size = dirSizeBytes(dir, true);
      try {
        for (const entry of readdirSync(dir)) {
          if (entry.startsWith(COMMANDS_DIR_PREFIX)) continue;
          rmSync(path.join(dir, entry), { recursive: true, force: true });
        }
        result.freedBytes += size;
      } catch {
        // locked/in-use dir — leave it for the next run
        continue;
      }
      try {
        rmdirSync(dir);
        result.removed.push(name);
      } catch {
        // not empty: a commands directory stays in it
      }
    }
  }
  return result;
}

/**
 * Find the Rust binary, checking multiple locations. With `lookOnly`, nothing
 * is copied or made executable: the platform package's binary is returned as
 * it is (for `--version`, which only names it).
 */
export function findRustBinary(
  verbose = false,
  { lookOnly = false }: { lookOnly?: boolean } = {},
): string | undefined {
  const binaryName = getBinaryName();

  const ext = process.platform === "win32" ? ".exe" : "";
  const platformBinDir = getPlatformPackageBinDir();
  const packaged = platformBinDir && path.join(platformBinDir, `${NATIVE_RUNNER}${ext}`);
  // On Windows the runner runs from its copy in the cache dir, named the way a
  // download names it (see runFromCopy).
  const platformRunner =
    packaged && existsSync(packaged)
      ? runFromCopy() && !lookOnly
        ? cachedCopy(packaged, binaryName)
        : packaged
      : undefined;
  const searchPaths = [
    // 1. Check relative to this script (in the repo during development)
    path.resolve(import.meta.dirname ?? import.meta.dir, `../rs/target/release/agent-yes${ext}`),
    path.resolve(import.meta.dirname ?? import.meta.dir, `../rs/target/debug/agent-yes${ext}`),

    // 2. This version's npm platform package, installed with the package
    ...(platformRunner ? [platformRunner] : []),

    // 3. The npm package's bin dir, or this version's download cache dir (and
    //    the same version under an older cache root)
    ...getBinDirs().map((d) => path.join(d, binaryName)),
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
    const found = existsSync(p);
    // A file at a command's place is the npm command `ay`, not the runner (see
    // runnerOrNothing). None of the paths above is one.
    const command = found && isCommandPlace(p);
    if (verbose) {
      console.log(
        `[rust]   - ${p}: ${command ? "skipped, it is a command's place" : found ? "FOUND" : "not found"}`,
      );
    }
    if (found && !command) {
      return p === platformRunner && !lookOnly ? ensureExecutable(p) : p;
    }
  }

  return undefined;
}

/**
 * `binary` when it may be started as the agent runner, else undefined.
 *
 * In the packed native package the npm command `ay` is this same Rust binary,
 * at a command's place (ts/ayScript.ts). Started there it is the command: it
 * hands an agent start back to the JavaScript, which would start it again. So
 * the JavaScript starts the runner only by a path that is no command's place,
 * and treats any other as no runner at all: the start then falls to the
 * TypeScript loop, as it does when the binary is missing.
 */
export function runnerOrNothing(binary: string, verbose = false): string | undefined {
  if (!isCommandPlace(binary)) return binary;
  if (verbose) console.error(`[rust] refusing to start a command file as the runner: ${binary}`);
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
    // 3. npm package bin / version-scoped download cache (getBinDirs), where the
    //    win32 release zip extracts it beside agent-yes-win32-x64.exe.
    ...getBinDirs().map((d) => path.join(d, "ay-spawn-hidden.exe")),
    // 4. cargo-installed (`bun run build:rs`) → on PATH.
    ownWhich("ay-spawn-hidden") ?? "",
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
    ...getBinDirs().map((d) => path.join(d, exe)),
    ownWhich("agent-yes-tray") ?? "",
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
 * predates it) — callers fall back to the TS server, or fetch this version's
 * (ensureAyrsBinary).
 *
 * An ayrs on PATH counts only when its `--version` is exactly this package's,
 * or when this package is a dev checkout (see isDevCheckout). After an upgrade
 * the new version has no cache dir yet. If the lookup then took any ayrs on
 * PATH (an old `~/.cargo/bin` build, or one from another worktree), the daemon
 * would run that build: one that predates AY_WEBRTC_URL hosts the wrong room,
 * and one that never stamps `.serve-heartbeat` fails every healthcheck, so the
 * supervisor restarts it forever. Passing it over makes ensureAyrsBinary fetch
 * the matching release instead.
 */
export function findAyrsBinary(): string | undefined {
  const exe = process.platform === "win32" ? "ayrs.exe" : "ayrs";
  const dir = import.meta.dirname ?? import.meta.dir;
  const searchPaths = [
    path.resolve(dir, `../rs/target/release/${exe}`),
    path.resolve(dir, `../rs/target/debug/${exe}`),
    findInPlatformPackage("ayrs") ?? "",
    ...getBinDirs().map((d) => path.join(d, exe)),
  ];
  for (const p of searchPaths) {
    if (p && existsSync(p)) return ensureExecutable(p);
  }
  const onPath = whichOnPath("ayrs");
  if (onPath && existsSync(onPath)) {
    ensureExecutable(onPath);
    if (isDevCheckout()) return onPath;
    const version = binaryVersion(onPath);
    if (version === getInstalledPackage().version) {
      skippedAyrsOnPath = undefined;
      return onPath;
    }
    skippedAyrsOnPath = { path: onPath, version };
  }
  return undefined;
}

/** The ayrs on PATH that findAyrsBinary last passed over, with its version. */
let skippedAyrsOnPath: { path: string; version: string | null } | undefined;

let devCheckoutOverride: boolean | null = null;

/** Test-only: treat this package as a dev checkout or not (null = detect). */
export function _setDevCheckoutForTesting(on: boolean | null): void {
  devCheckoutOverride = on;
}

/**
 * Whether this package is a git checkout (a dev clone, or the worktree a
 * global `ay` is `bun link`ed to) rather than an installed release. There, a
 * local build on PATH (`bun run build:rs`) is the point, whatever version it
 * reports.
 */
export function isDevCheckout(): boolean {
  if (devCheckoutOverride !== null) return devCheckoutOverride;
  return existsSync(path.resolve(import.meta.dirname ?? import.meta.dir, "../.git"));
}

const binaryVersions = new Map<string, string | null>();

/**
 * The version a binary reports with `--version`: the first `x.y.z[-pre]` it
 * prints, or null when it prints none, fails or hangs. Memoized per file (path,
 * size and mtime), so a lookup runs it at most once per build.
 */
export function binaryVersion(p: string): string | null {
  let key: string;
  try {
    const st = statSync(p);
    key = `${p}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return null;
  }
  const known = binaryVersions.get(key);
  if (known !== undefined) return known;
  let version: string | null = null;
  try {
    const out = execFileSync(p, ["--version"], {
      timeout: 5000,
      env: ownEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    version = out.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null;
  } catch {
    /* not runnable, or no --version: unknown */
  }
  binaryVersions.set(key, version);
  return version;
}

/** ownWhich (with PATHEXT on Windows), under bun or node. */
function whichOnPath(name: string): string | undefined {
  if (typeof Bun !== "undefined") return ownWhich(name) ?? undefined;
  const exts =
    process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of ownSearchPath().split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext.toLowerCase());
      if (existsSync(p)) return p;
    }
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

/** A file of its own: a link leads to one that is not from the archive. */
const isFile = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

/**
 * What a release bundle has extracted into `dir`: the runner, and ayrs (and
 * friends) next to it.
 */
export function extractedBinaries(dir: string): string[] {
  return readdirSync(dir).filter(
    (name) => isFile(path.join(dir, name)) && !/\.(tar\.gz|zip|json|txt|md)$/i.test(name),
  );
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

/** Where Windows keeps its own programs. */
const system32 = () =>
  path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32");

/**
 * Extract a release .zip on Windows.
 *
 * Prefers the bsdtar that ships in System32 (Windows 10 1803+), which reads
 * zips natively. Falls back to Windows PowerShell's Expand-Archive with
 * PSModulePath cleared: when `ay` runs from a PowerShell 7 session the
 * inherited PSModulePath makes powershell.exe 5.1 load PS7's Archive module,
 * whose Expand-Archive throws "ExtractToDirectory ... argument count 3" and
 * extracts nothing (while still exiting 0).
 *
 * Nothing in the archive has been checked yet. Windows looks for a program without a
 * path, and for some libraries, in the current directory first: so both have a path,
 * and neither starts where the archive is unpacked.
 */
export async function extractZipWindows(
  zipPath: string,
  destDir: string,
  // Overridable so tests can exercise the Expand-Archive fallback.
  tarExe = path.join(system32(), "tar.exe"),
): Promise<void> {
  const run = (command: string, args: string[], env = ownEnv()) => {
    const cwd = system32();
    const done = spawnSync(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    if (done.error) throw done.error;
    return { code: done.status, stderr: done.stderr.toString().trim() };
  };
  const errors: string[] = [];

  if (existsSync(tarExe)) {
    try {
      const r = run(tarExe, ["-xf", zipPath, "-C", destDir]);
      if (r.code === 0) return;
      errors.push(`tar exited ${r.code}: ${r.stderr}`);
    } catch (err) {
      errors.push(`tar: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const env = ownEnv();
  for (const k of Object.keys(env)) if (k.toLowerCase() === "psmodulepath") delete env[k];
  const quote = (p: string) => `'${p.replace(/'/g, "''")}'`;
  const r = run(
    path.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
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

/** Writes what the URL it is given holds to the file it is given. */
const DOWNLOAD = `fetch(process.argv[1])
  .then((response) => {
    if (!response.ok) throw new Error(response.status + " " + response.statusText);
    return response.arrayBuffer();
  })
  .then((body) => require("node:fs").writeFileSync(process.argv[2], new Uint8Array(body)))
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  });`;

/** Downloads `url` into `file`, in a process of its own: see runClean. */
export async function fetchFile(url: string, file: string): Promise<void> {
  await runClean(DOWNLOAD, [url, file]);
}

let hashesFrom: string | null = null;

/** Test-only: read the list of hashes from `dir` instead of this module's own dir. */
export function _setHashesFromForTesting(dir: string | null): void {
  hashesFrom = dir;
}

/** What the files of this machine's release archive hash to; undefined in a build without the list. */
function publishedHashes(): Record<string, string | undefined> | undefined {
  const file = path.join(hashesFrom ?? import.meta.dirname ?? import.meta.dir, HASHES_FILE);
  if (!existsSync(file)) return undefined;
  const hashes = (JSON.parse(readFileSync(file, "utf8")) as NativeHashes)[platformKey()] ?? {};
  // There the runner has the archive's name.
  const runner = getBinaryName();
  const { [NATIVE_RUNNER + path.extname(runner)]: hash, ...helpers } = hashes;
  return { [runner]: hash, ...helpers };
}

/** Why a download was not installed, which is worth telling, and not trying again soon. */
class RefusedDownload extends Error {}

/**
 * The binaries of a release archive, which lies in a directory of its own, put
 * into `binDir`: each in one step, so that a run that starts meanwhile never
 * sees half of one, and none of them unless they are the ones this version was
 * published with. What else is in the archive is left alone.
 */
export async function installArchive(archive: string, binDir: string): Promise<void> {
  const dir = path.dirname(archive);
  if (process.platform === "win32") {
    await extractZipWindows(archive, dir);
  } else {
    // -o: for root they would otherwise belong to a user of the machine that packed them.
    // -m: and `dir` would be as old as the release, for others to remove: see gcOldBinaryDirs.
    execFileSync("tar", ["-xozmf", archive, "-C", dir], { cwd: dir, env: ownEnv(), stdio: "pipe" });
  }
  const published = publishedHashes();
  const names = published ? Object.keys(published) : extractedBinaries(dir);
  const isRight = (name: string) =>
    isFile(path.join(dir, name)) && sha256(path.join(dir, name)) === published?.[name];
  const wrong = published ? names.filter((name) => !isRight(name)) : [];
  if (wrong.length > 0)
    throw new RefusedDownload(
      `the download is not what agent-yes ${getInstalledPackage().version} was published with (SHA-256 of ${wrong.join(", ")})`,
    );
  for (const name of names) {
    const [from, to] = [path.join(dir, name), path.join(binDir, name)];
    // The modes they arrive with are whatever the packaging pipeline preserved,
    // which has been "none" (CI artifacts drop Unix permissions).
    chmodSync(from, 0o755);
    try {
      renameSync(from, to);
    } catch (err) {
      // Windows does not replace a file that is running.
      if (!sameContent(from, to)) throw err;
    }
  }
}

const DAY = 24 * 60 * 60 * 1000;

const refusalFile = () => path.join(getBinDir(), "download-refused");

/** Why this version's download was refused, for a day: most likely it is still the same, and it is some 20 MB. */
function refusal(): string | null {
  try {
    const isRecent = Math.abs(Date.now() - statSync(refusalFile()).mtimeMs) < DAY;
    return isRecent ? readFileSync(refusalFile(), "utf8") : null;
  } catch {
    return null;
  }
}

/** Downloads that were killed leave what they had by then. One that goes on now is not a day old. */
function removeLeftDownloads(binDir: string): void {
  let names: string[];
  try {
    names = readdirSync(binDir);
  } catch {
    return; // Nothing was downloaded, or it is somebody else's.
  }
  // Those of downloadBinary: a package's own bin/ can have others.
  for (const name of names.filter((name) => /^download-(refused|\w{6})$/.test(name))) {
    const left = path.join(binDir, name);
    try {
      if (Date.now() - statSync(left).mtimeMs > DAY) rmSync(left, { recursive: true, force: true });
    } catch {} // Another launch was quicker, or it cannot be removed.
  }
}

/**
 * Download and extract the binary (`download` is replaceable in tests)
 */
export async function downloadBinary(verbose = false, download = fetchFile): Promise<string> {
  const binDir = getBinDir();
  const binaryPath = path.join(binDir, getBinaryName());

  // Create bin directory if needed
  mkdirSync(binDir, { recursive: true });

  const refused = refusal();
  if (refused) throw new Error(refused);

  // Pin the download to THIS package's version, not "latest". The shim is
  // version-pinned by bunx/npm, so its binary must match — pulling "latest"
  // could fetch a newer binary than the shim expects, and is incoherent with
  // the version-scoped cache dir above. The release flow guarantees vX's
  // binaries are uploaded before agent-yes@X is published.
  const url = getDownloadUrl(getInstalledPackage().version);
  if (verbose) {
    console.log(`[rust] Downloading binary from: ${url}`);
  }

  const dir = mkdtempSync(path.join(binDir, "download-"));
  try {
    const archive = path.join(dir, process.platform === "win32" ? "temp.zip" : "temp.tar.gz");
    try {
      await download(url, archive);
    } catch (err) {
      throw new Error(`Failed to download binary: ${err instanceof Error ? err.message : err}`);
    }
    await installArchive(archive, binDir);
    rmSync(refusalFile(), { force: true });
  } catch (err) {
    if (err instanceof RefusedDownload) {
      writeFileSync(refusalFile(), err.message);
      process.stderr.write(`\x1b[33m[rust] not used: ${err.message}\x1b[0m\n`);
    }
    throw err;
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
      env: ownEnv(),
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
 * What runs the agents `ay <cli>` starts, for `--version`. `launch` is what
 * the command line itself decides (launchRuntime in ts/launchRuntime.ts): the
 * TypeScript stream runner, the TypeScript loop (--no-rust), or the Rust
 * runner. For the Rust runner this names the binary getRustBinary would use:
 * a dev build is debug or release by its target dir; the platform package's
 * and the downloaded ones are release builds; with no binary yet, the first
 * agent run downloads this version's, unless that was refused just now.
 *
 * A launch that cannot get a Rust runner falls back to the TypeScript loop
 * (ts/cli.ts), and so does the answer here: on a platform no runner is built
 * for (freebsd-x64 for one), where the lookup throws, and when it fails for
 * any other reason. It never throws itself, since `--version` is asked on
 * exactly the machines where something is wrong. Only looks: nothing is
 * copied, downloaded or rebuilt. (`lookup` is the look, replaceable in tests.)
 */
export function agentRuntime(
  launch: "rust" | "ts" | "stream" = "rust",
  lookup: () => string | undefined = () => findRustBinary(false, { lookOnly: true }),
): string {
  if (launch === "stream") return "ts (stream)";
  if (launch === "ts") return "ts";
  let found: string | undefined;
  try {
    found = lookup();
    if (!found && refusal()) return "ts (rust download refused)";
  } catch {
    const key = `${process.platform}-${process.arch}`;
    return PLATFORM_MAP[key] ? "ts (rust lookup failed)" : `ts (no rust build for ${key})`;
  }
  if (!found) return "rust (release, downloaded on first run)";
  return devBuildInfo(found)?.isRelease === false ? "rust (debug)" : "rust (release)";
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
  const refused = refusal();
  if (refused) {
    process.stderr.write(`ay serve: no Rust daemon (ayrs): ${refused}\n`);
    return undefined;
  }
  const skipped = skippedAyrsOnPath;
  try {
    process.stderr.write(
      skipped
        ? `ay serve: not using ${skipped.path} (${skipped.version ? `version ${skipped.version}` : "unknown version"}, this is ${getInstalledPackage().version}); fetching this version's Rust daemon (ayrs)…\n`
        : `ay serve: fetching the Rust daemon (ayrs) for this version…\n`,
    );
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
      env: ownEnv(),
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
 * binaries are signed ad hoc (arm64 by the linker, x64 by rcodesign in
 * rust-build.yml, which checks both with .github/scripts/macho-signed.mjs), so
 * `codesign --verify` passing is the cheap "will this even start" check. Off
 * macOS, or when `codesign` itself is unavailable, report valid: never block a
 * run on the probe.
 */
export function hasValidMacSignature(binaryPath: string): boolean {
  if (process.platform !== "darwin") return true;
  try {
    execFileSync("codesign", ["--verify", binaryPath], {
      timeout: 10_000,
      stdio: "ignore",
      env: ownEnv(),
    });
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
