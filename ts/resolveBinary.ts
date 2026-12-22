import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/**
 * Decide whether a PATH candidate is a runnable program.
 *
 * Two checks, both load-bearing:
 * - `isFile()` rejects directories and symlinks-to-directories (statSync FOLLOWS
 *   symlinks), which is the case that used to abort the whole process — see
 *   {@link resolveProgram}.
 * - `access(X_OK)` rejects non-executables. Preferred over testing the raw mode
 *   bits because it accounts for the caller's uid/gid, and because Windows has
 *   no exec bit (there it succeeds for any existing file, which is correct —
 *   Windows executability is decided by PATHEXT, not by permissions).
 *
 * The Rust runtime's `resolve_program` makes the equivalent pair of checks with
 * `metadata().is_file()` + mode & 0o111 (it only ever runs on unix).
 */
export function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Walk `rawPath` and return the first entry that names a runnable `bin`.
 *
 * Split out from {@link resolveProgram} (and taking an injectable `isExec`) so
 * the resolution logic itself is exercised on every platform, including the
 * Windows CI leg where {@link resolveProgram} short-circuits.
 *
 * @throws Error mentioning ENOENT / "command not found" when unresolvable, so
 *   `isCommandNotFoundError` in ts/core/spawner.ts still routes it to the
 *   auto-install path
 */
export function resolveOnPath(
  bin: string,
  rawPath: string,
  isExec: (candidate: string) => boolean = isExecutableFile,
): string {
  // A name that already carries a separator is a path, not a PATH lookup —
  // `./claude` must keep meaning the one in this directory.
  if (bin.includes("/") || bin.includes(path.sep)) return bin;

  for (const dir of rawPath.split(path.delimiter)) {
    // Empty PATH entries mean "the cwd" under a legacy POSIX allowance.
    // Honouring that would reintroduce exactly the shadowing described in
    // resolveProgram, so skip them.
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    if (isExec(candidate)) return candidate;
  }

  throw new Error(
    `spawn ${bin} ENOENT: command not found in PATH (install it, or point \`binary:\` at a full path)`,
  );
}

/**
 * Resolve a bare program name to an absolute path using POSIX PATH semantics.
 *
 * `portable-pty`'s `CommandBuilder` — reached from the TS runtime through
 * `bun-pty`'s `librust_pty` — resolves a RELATIVE program name against the cwd
 * FIRST and accepts the result if it merely `exists()`, with no regular-file or
 * executable check (portable-pty 0.8.1, `cmdbuilder.rs::search_path`). So a cwd
 * that happens to hold an entry named like the agent CLI — a `claude/` directory,
 * a symlink to one, or a non-executable `claude` file — shadows the real binary.
 * exec then fails inside the forked child, and portable-pty's `close_random_fds()`
 * `pre_exec` hook has already closed every fd >= 3, including std's CLOEXEC
 * error-report pipe. The child therefore can't hand the errno back to the parent
 * and dies on std's `rtassert!(output.write(&bytes).is_ok())` with
 * `fatal runtime error: assertion failed: output.write(&bytes).is_ok(), aborting`
 * instead of surfacing a normal "not found / not executable" spawn error.
 * See issue #138.
 *
 * POSIX is unambiguous that a command name containing no slash is looked up in
 * PATH *only*, never in the cwd, so pre-resolving here is both the fix and the
 * correct semantics.
 *
 * Mirrors `resolve_program` in rs/src/pty_spawner.rs — keep the two in sync.
 *
 * @param bin - Program name as configured (`cliConf.binary` or the CLI name)
 * @param pathEnv - PATH the child will see; defaults to this process's PATH
 * @returns Absolute path to the executable
 */
export function resolveProgram(bin: string, pathEnv?: string): string {
  if (process.platform === "win32") {
    return resolveOnWindowsPath(bin, pathEnv ?? process.env.PATH ?? "", process.env.PATHEXT) ?? bin;
  }
  return resolveOnPath(bin, pathEnv ?? process.env.PATH ?? "");
}

/** What Windows takes for PATHEXT when it is not set, as far as a program can be started from it. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The directories of a Windows PATH, as Rust's `std::env::split_paths` reads
 * them (which `resolve_on_windows_path` in rs uses): `;` separates, except
 * inside double quotes, and the quotes themselves are dropped. So
 * `"C:\Program Files\tools"` is one directory and `"C:\a;b"` is `C:\a;b`.
 */
export function splitWindowsPath(rawPath: string): string[] {
  const dirs: string[] = [];
  let dir = "";
  let quoted = false;
  for (const ch of rawPath) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ";" && !quoted) {
      dirs.push(dir);
      dir = "";
    } else dir += ch;
  }
  dirs.push(dir);
  return dirs;
}

/**
 * Windows: the first `<dir>\<bin><ext>` of PATH and PATHEXT that is a file, or
 * undefined. A name already spelled with an extension is also tried as it is;
 * a name without one is never taken as it is.
 *
 * bun-pty hands the program to portable-pty, whose Windows lookup takes the
 * name exactly as given first in each PATH directory and accepts anything
 * that exists there. npm's global bin directory holds an extensionless `claude`
 * (its sh shim) next to `claude.cmd`, and a directory may hold `claude` next
 * to `claude.exe`; portable-pty then picks the shim, CreateProcessW cannot run
 * it, and every agent start ends in a bare "PTY spawn failed". Resolving here,
 * as a command prompt does (extensions only, in PATHEXT order), hands bun-pty
 * the path of the program itself.
 *
 * Mirrors `resolve_on_windows_path` in rs/src/pty_spawner.rs, which the native
 * runtime uses for the same reason.
 */
export function resolveOnWindowsPath(
  bin: string,
  rawPath: string,
  pathext: string | undefined = undefined,
  exists: (candidate: string) => boolean = isFile,
): string | undefined {
  if (bin.includes("/") || bin.includes("\\")) return bin;
  const exts = (pathext || DEFAULT_PATHEXT).split(";").filter(Boolean);
  const hasExt = path.win32.extname(bin) !== "";
  for (const dir of splitWindowsPath(rawPath)) {
    if (!dir) continue;
    const candidates = [
      ...(hasExt ? [path.win32.join(dir, bin)] : []),
      ...exts.map((ext) => path.win32.join(dir, bin + ext.toLowerCase())),
    ];
    const found = candidates.find((candidate) => exists(candidate));
    if (found) return found;
  }
  return undefined;
}
