#!/usr/bin/env bun
// Launcher of agent-yes's native commands, `ay` and `ayrs`. ts/postbuild.ts
// copies this file to dist/bin/ay and dist/bin/ayrs, and package.json `bin`
// points there. (`agent-yes`, `cy` and the `*-yes` commands are the
// TypeScript wrapper and point straight at dist/*.js.)
//
// `ay` and `ayrs` are the Rust build. This file only matters until they run
// it directly. It runs the command's JavaScript (dist/agent-yes.js for `ay`,
// dist/ayrs.js for `ayrs`) in this process. Before that, when this version's
// npm platform package (agent-yes-<platform>, an optional dependency) is
// installed, it rewires both commands, so that from the next run on they start
// the platform package's binary (`agent-yes-native` for `ay`, `ayrs`) with no
// JavaScript runtime in front:
//
//   Linux, macOS  replaces each launcher that the package manager linked as a
//                 command (a symbolic link in a bin dir of bun or npm) with a
//                 hard link to the binary. A running binary never blocks
//                 replacing its file, so upgrades are not affected.
//   Windows       copies the binary to this version's cache dir
//                 (<cache>/agent-yes/bin/<version>/commands-<hash>/ay.exe) and
//                 points the package manager's shim at that copy: bun's
//                 <command>.bunx, npm's <command>.cmd / .ps1 / sh script. The
//                 package manager's shim is bound to this file, so this file
//                 stays. The copy lives outside the package dir: a running
//                 .exe cannot be removed, and one inside the package would
//                 block every upgrade (#583's cachedCopy, for the same reason).
//
// The native `ay` answers what it has ported and hands everything else back
// to dist/agent-yes.js (rs/src/front_door.rs).
//
// No install script is involved: bun skips the lifecycle scripts of a package
// installed with `bun i -g` unless it is trusted, and `--ignore-scripts` skips
// them everywhere. The first run does what a postinstall would have done.
//
// Nothing is rewired, and the JavaScript simply runs, when:
//   - the platform package is missing (an unsupported platform, optional
//     dependencies left out, a release without platform packages, a dev
//     checkout) or is not of exactly this version;
//   - the command is reached through a shim this file does not know (pnpm's
//     and yarn's scripts hand this file to a runtime, which could not run a
//     binary in its place);
//   - AGENT_YES_NO_NATIVE_LINK=1 is set;
//   - anything fails or looks unfamiliar.
//
// A reinstall or upgrade puts the launchers and shims back, and the first run
// after it rewires the commands to the new version's binary.
"use strict";

const fs = require("fs");
const path = require("path");

const PACKAGE = "agent-yes";

/** The native commands: their binary in the platform package, and their JavaScript. */
const COMMANDS = {
  ay: { native: "agent-yes-native", entry: "agent-yes.js" },
  ayrs: { native: "ayrs", entry: "ayrs.js" },
};

/** Beside a Windows command copy: the package root it belongs to (rs/src/front_door.rs). */
const ROOT_MARKER = "package-root";

/** This machine's platform key, as the platform packages name it (`linux-x64`). */
function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform === "android" ? "linux" : platform}-${arch}`;
}

/**
 * The `bin/` dir of the platform package installed for this version, or null.
 * Looked up the way a dependency resolves, from the package's own dir upwards
 * (nested and hoisted layouts); the nearest one counts, and only when it is
 * exactly `${version}-${key}`. Mirrors getPlatformPackageBinDir in
 * ts/rustBinary.ts.
 */
function platformBinDir(root, version, key) {
  const name = `${PACKAGE}-${key}`;
  for (let dir = root; ; ) {
    if (path.basename(dir) !== "node_modules") {
      const manifest = path.join(dir, "node_modules", name, "package.json");
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
      } catch {}
      if (pkg) return pkg.version === `${version}-${key}` ? path.join(path.dirname(manifest), "bin") : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The command's JavaScript, `<root>/dist/<entry>`. Mirrors js_entry in rs/src/front_door.rs. */
function jsEntry(root, command) {
  return path.join(root, "dist", (COMMANDS[command] || COMMANDS.ay).entry);
}

/**
 * The dirs where bun or npm put the package's commands: bun's global
 * `<BUN_INSTALL>/bin` (or BUN_INSTALL_BIN), npm's global bin dir
 * (`<prefix>/bin`; on Windows the prefix itself), and the `node_modules/.bin`
 * of a local install. Empty when the package is not inside a node_modules dir
 * (a checkout).
 */
function commandDirs(root, env = process.env, platform = process.platform) {
  let modules = path.dirname(root);
  if (path.basename(modules).startsWith("@")) modules = path.dirname(modules);
  if (path.basename(modules) !== "node_modules") return [];
  return [
    env.BUN_INSTALL_BIN,
    path.resolve(modules, "..", "..", "..", "bin"),
    platform === "win32" ? path.dirname(modules) : path.resolve(modules, "..", "..", "bin"),
    path.join(modules, ".bin"),
  ].filter(Boolean);
}

/** Whether `file` is a script (starts with `#!`), as a launcher is and a binary is not. */
function isScript(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Writes `content` to `file` in one step (temp file, then rename). */
function replaceFile(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

// ─────────────────────────── Linux and macOS ───────────────────────────────

/**
 * Puts `src` at `dest` in one step: a hard link where the filesystem allows,
 * a copy otherwise, renamed over `dest`. Renaming leaves the file `dest` was
 * alone, which may be shared with the package manager's cache.
 */
function place(src, dest) {
  const mode = fs.statSync(src).mode;
  if ((mode & 0o111) !== 0o111) fs.chmodSync(src, mode | 0o755);
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    fs.linkSync(src, tmp);
  } catch {
    fs.copyFileSync(src, tmp);
    fs.chmodSync(tmp, 0o755);
  }
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/** Whether one of `dirs` holds `command` as a symbolic link to `target`. */
function linkedAsCommand(dirs, command, target) {
  return dirs.some((dir) => {
    const file = path.join(dir, command);
    try {
      return fs.lstatSync(file).isSymbolicLink() && fs.realpathSync(file) === target;
    } catch {
      return false;
    }
  });
}

/**
 * Replaces each launcher in `binDir` that is linked as a command (see
 * commandDirs) with its binary from `nativeDir`. Returns the commands
 * replaced. A launcher reached through another shim stays a launcher.
 */
function linkNative({ root, binDir, nativeDir, env = process.env }) {
  const dirs = commandDirs(root, env);
  if (!dirs.length) return [];
  const done = [];
  for (const [command, { native }] of Object.entries(COMMANDS)) {
    const launcher = path.join(binDir, command);
    const binary = path.join(nativeDir, native);
    if (!fs.existsSync(binary) || !isScript(launcher)) continue; // no binary, or already linked
    if (!linkedAsCommand(dirs, command, launcher)) continue;
    try {
      place(binary, launcher);
      done.push(command);
    } catch {}
  }
  return done;
}

// ─────────────────────────────── Windows ───────────────────────────────────

/**
 * The root of the binary cache, `<cache>/agent-yes/bin`. Mirrors the first
 * entry of cacheBinRoots() in ts/rustBinary.ts, so the version dirs this file
 * writes are the ones gcOldBinaryDirs() removes once they are old.
 */
function cacheBinRoot(env = process.env, platform = process.platform) {
  const under = (cacheHome) => path.join(cacheHome, "agent-yes", "bin");
  if (env.AGENT_YES_CACHE_DIR) return path.join(env.AGENT_YES_CACHE_DIR, "bin");
  if (env.XDG_CACHE_HOME) return under(env.XDG_CACHE_HOME);
  if (env.HOME) return under(path.join(env.HOME, ".cache"));
  if (platform === "win32") {
    if (env.USERPROFILE) return under(path.join(env.USERPROFILE, ".cache"));
    if (env.LOCALAPPDATA) return under(env.LOCALAPPDATA);
  }
  return under(path.join("/tmp", ".cache"));
}

/**
 * Where this install's command copies go: one dir per version and package
 * root, so an npm and a bun install of the same version keep their own
 * `package-root`.
 */
function commandCopyDir(cacheRoot, version, root) {
  const hash = require("crypto")
    .createHash("sha256")
    .update(path.resolve(root).toLowerCase())
    .digest("hex")
    .slice(0, 12);
  return path.join(cacheRoot, version, `commands-${hash}`);
}

/**
 * `src` copied to `dest`, unless a file of the same size is already there
 * (an earlier run's copy of the same build, which may be running and then
 * cannot be replaced). Temp file, then rename: a concurrent run never sees a
 * partial binary. Throws when no copy can be made.
 */
function copyCurrent(src, dest) {
  const size = fs.statSync(src).size;
  try {
    if (fs.statSync(dest).size === size) return;
  } catch {}
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/** Case-insensitive path equality, as Windows compares paths. */
function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// bun's `<command>.bunx` (UTF-16LE), as bun's BinLinkingShim writes it:
//
//   with a shebang:  bin_path '"' NUL  program NUL args  u32 bin_path_bytes
//                    u32 args_bytes  u16 flags
//   direct:          bin_path '"' NUL  u16 flags
//
// bin_path is relative to the parent of the shim's dir. flags: bit0
// is_node_or_bun, bit1 is_node, bit2 has_shebang, bit3 is_absolute_target,
// bits 4.. the format version. Only version 5 (2739) with a relative target
// is touched: every bun shim since that format accepts it, while an absolute
// target is rejected by older shims.
const BUNX_VERSION = 2739;

/** The target a `.bunx` names and whether it has a shebang, or null when the format is not known. */
function bunxTarget(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.length % 2) return null;
  const flags = buf.readUInt16LE(buf.length - 2);
  if (flags >> 4 !== BUNX_VERSION || flags & 0b1000) return null;
  const shebang = Boolean(flags & 0b100);
  const pathBytes = shebang ? buf.readUInt32LE(buf.length - 10) : buf.length - 6;
  if (pathBytes <= 0 || pathBytes % 2 || pathBytes + 4 > buf.length) return null;
  if (buf.readUInt16LE(pathBytes) !== 0x22 || buf.readUInt16LE(pathBytes + 2) !== 0) return null;
  if (!shebang && pathBytes + 6 !== buf.length) return null;
  return { path: buf.subarray(0, pathBytes).toString("utf16le"), shebang };
}

/** A direct `.bunx`: the shim starts `relPath` (relative to the parent of its dir) itself. */
function directBunx(relPath) {
  const tail = Buffer.alloc(6);
  tail.writeUInt16LE(0x22, 0);
  tail.writeUInt16LE(0, 2);
  tail.writeUInt16LE(BUNX_VERSION << 4, 4);
  return Buffer.concat([Buffer.from(relPath, "utf16le"), tail]);
}

/**
 * bun: points `<shimDir>/<command>.bunx` at `exe` when it starts `launcher`
 * now. The target must be reachable relative to the parent of the shim's dir
 * (the same drive). Returns whether the shim now starts `exe`.
 */
function retargetBun(shimDir, command, launcher, exe) {
  const file = path.join(shimDir, `${command}.bunx`);
  let target;
  try {
    target = bunxTarget(fs.readFileSync(file));
  } catch {
    return false;
  }
  if (!target) return false;
  const base = path.dirname(shimDir);
  const current = path.resolve(base, target.path);
  if (!target.shebang && samePath(current, exe)) return true;
  if (!samePath(current, launcher)) return false;
  const rel = path.relative(base, exe);
  if (!rel || path.isAbsolute(rel)) return false;
  replaceFile(file, directBunx(rel));
  return true;
}

/**
 * npm's shims (cmd-shim), rewritten to start `exe`: `.cmd` with npm's own
 * ending (the failed `goto` ends the batch file without the "Terminate batch
 * job (Y/N)?" question after Ctrl+C), `.ps1`, and the sh script for Git Bash,
 * which only gets one when `exe` is on the shim dir's drive. The values are
 * the files' new contents.
 */
function npmShims(shimDir, command, exe) {
  const shims = {
    [`${command}.cmd`]:
      "@ECHO off\r\n" +
      "SETLOCAL\r\n" +
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "${exe.replace(/%/g, "%%")}" %*\r\n`,
    [`${command}.ps1`]:
      "#!/usr/bin/env pwsh\n" +
      `$exe = '${exe.replace(/'/g, "''")}'\n` +
      "if ($MyInvocation.ExpectingInput) { $input | & $exe $args } else { & $exe $args }\n" +
      "exit $LASTEXITCODE\n",
  };
  const rel = path.relative(shimDir, exe);
  if (rel && !path.isAbsolute(rel)) {
    shims[command] =
      "#!/bin/sh\n" +
      `basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\n` +
      `exec "$basedir/${rel.split(path.sep).join("/")}" "$@"\n`;
  }
  return shims;
}

/**
 * npm: rewrites `<shimDir>/<command>.cmd` (and its `.ps1` and sh siblings)
 * to start `exe`, each only while it starts `launcher`. Returns whether the
 * `.cmd` starts `exe` now.
 */
function retargetNpm(shimDir, command, launcher, exe) {
  const relLauncher = path.relative(shimDir, launcher).toLowerCase();
  const mentions = (text, sep) => text.toLowerCase().includes(`${sep}${relLauncher.split(path.sep).join(sep)}"`);
  const shims = npmShims(shimDir, command, exe);
  let cmd;
  try {
    cmd = fs.readFileSync(path.join(shimDir, `${command}.cmd`), "utf8");
  } catch {
    return false;
  }
  if (cmd === shims[`${command}.cmd`]) return true;
  if (!mentions(cmd, "\\")) return false;
  for (const [name, content] of Object.entries(shims)) {
    const file = path.join(shimDir, name);
    try {
      const current = fs.readFileSync(file, "utf8");
      if (name.endsWith(".cmd") || mentions(current, "/")) replaceFile(file, content);
    } catch {}
  }
  return true;
}

/**
 * Windows: copies each command's binary to this install's command dir in the
 * cache and points the shims that start its launcher at the copy. Returns the
 * commands whose shim now starts the copy.
 */
function retargetWindows({ root, binDir, nativeDir, version, env = process.env }) {
  const dirs = commandDirs(root, env, "win32");
  if (!dirs.length) return [];
  const copies = commandCopyDir(cacheBinRoot(env, "win32"), version, root);
  const done = [];
  for (const [command, { native }] of Object.entries(COMMANDS)) {
    const binary = path.join(nativeDir, `${native}.exe`);
    if (!fs.existsSync(binary)) continue;
    const launcher = path.join(binDir, command);
    const exe = path.join(copies, `${command}.exe`);
    try {
      copyCurrent(binary, exe);
      const marker = path.join(copies, ROOT_MARKER);
      let written;
      try {
        written = fs.readFileSync(marker, "utf8");
      } catch {}
      if (written !== root) replaceFile(marker, root);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      try {
        if (retargetBun(dir, command, launcher, exe) || retargetNpm(dir, command, launcher, exe)) {
          done.push(command);
          break;
        }
      } catch {}
    }
  }
  return done;
}

// ─────────────────────────────── launcher ──────────────────────────────────

/** Rewires the commands where it can (see the top of this file). Never throws. */
function tryNative(root, binDir, env = process.env) {
  if (env.AGENT_YES_NO_NATIVE_LINK === "1" || process.versions.pnp) return [];
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const nativeDir = version && platformBinDir(root, version, platformKey());
    if (!nativeDir) return [];
    return process.platform === "win32"
      ? retargetWindows({ root, binDir, nativeDir, version, env })
      : linkNative({ root, binDir, nativeDir, env });
  } catch {
    return [];
  }
}

function main() {
  const self = fs.realpathSync(__filename);
  const binDir = path.dirname(self);
  const root = path.dirname(path.dirname(binDir));
  const entry = jsEntry(root, path.basename(self));
  tryNative(root, binDir);
  // The CLI reads the command from argv[1] (ts/invokedCli.ts) and re-runs
  // argv[1] under its runtime (auto-update, spawning itself). Point it at the
  // JavaScript, never at a file this run may just have replaced.
  process.argv[1] = entry;
  import(require("url").pathToFileURL(entry).href).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

if (require.main === module) main();
else
  module.exports = {
    COMMANDS,
    ROOT_MARKER,
    BUNX_VERSION,
    platformKey,
    platformBinDir,
    jsEntry,
    commandDirs,
    isScript,
    linkNative,
    cacheBinRoot,
    commandCopyDir,
    bunxTarget,
    directBunx,
    retargetBun,
    npmShims,
    retargetNpm,
    retargetWindows,
    tryNative,
  };
