/**
 * `ay ls --json` fast path, run by the bin wrapper (ts/postbuild.ts) BEFORE the
 * CLI bundle loads.
 *
 * Toolchain scripts poll `ay ls --json` to map a cwd to its agent, often several
 * times a second. In TS each call pays the bundle load, a YAML parse of the CLI
 * defaults and an xterm replay of every live agent's log tail — over a second of
 * CPU on a few dozen agents. The Rust binary answers the same query natively
 * (rs/src/ls_native.rs) with the same JSON, so the wrapper hands it the call.
 *
 * The Rust side decides what it can answer. For anything else (human table,
 * --watch, --hosts, remotes, a live stream-mode agent, …) it exits with
 * NATIVE_LS_FALLBACK_EXIT having printed nothing, and the wrapper continues into
 * the normal TS path. No binary found → TS path, same as before.
 *
 * Deliberately dependency-free (node builtins only): it is its own bundle entry
 * (dist/native-ls.js) and must not pull the CLI's module graph in.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Platform/arch → prebuilt Rust binary name (also used by ts/rustBinary.ts). */
export const RUST_PLATFORM_BINARIES: Record<string, string> = {
  "linux-x64": "agent-yes-linux-x64-musl", // Use musl for better compatibility
  "linux-arm64": "agent-yes-linux-arm64-musl",
  "darwin-x64": "agent-yes-darwin-x64",
  "darwin-arm64": "agent-yes-darwin-arm64",
  "win32-x64": "agent-yes-win32-x64",
};

/** Mirrored in rs/src/cli.rs. */
export const NATIVE_LS_CHILD_ENV = "AGENT_YES_NATIVE_LS_CHILD";
export const NATIVE_LS_FALLBACK_EXIT = 199;
/** Set to any value to always use the TS implementation. */
export const NO_NATIVE_LS_ENV = "AGENT_YES_NO_NATIVE_LS";

/**
 * Cheap pre-check on the args after the script (`["ls", "--json", …]`): only
 * `ls`/`list` with a `--json` flag is worth a Rust exec. The full flag check is
 * the Rust side's (rs/src/ls_native.rs parse_args).
 */
export function wantsNativeLs(args: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (args[0] !== "ls" && args[0] !== "list") return false;
  // A nested launcher (an older Rust binary delegated back) or an opt-out.
  if (env[NATIVE_LS_CHILD_ENV] || env[NO_NATIVE_LS_ENV]) return false;
  return args.slice(1).some((a) => a === "--json" || a === "--json=true");
}

/**
 * The same install shapes ts/rustBinary.ts findRustBinary searches — a dev
 * `rs/target` build, the package's bin dir, the version-scoped download cache —
 * without importing it (that module pulls in the version checker).
 */
export function nativeLsBinaryCandidates(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  arch: string = process.arch,
): string[] {
  const ext = platform === "win32" ? ".exe" : "";
  const out = [
    path.join(root, "rs", "target", "release", `agent-yes${ext}`),
    path.join(root, "rs", "target", "debug", `agent-yes${ext}`),
  ];
  const name = RUST_PLATFORM_BINARIES[`${platform}-${arch}`];
  if (!name) return out;
  const file = name + ext;
  out.push(path.join(root, "bin", file));
  let version: string | undefined;
  try {
    version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch {
    version = undefined;
  }
  if (version) {
    const cache =
      env.AGENT_YES_CACHE_DIR ||
      path.join(env.XDG_CACHE_HOME || path.join(env.HOME || "/tmp", ".cache"), "agent-yes");
    out.push(path.join(cache, "bin", version, file));
  }
  return out;
}

/**
 * Run `ay ls …` through the Rust binary. Returns its exit code when it answered
 * (output already written to our stdout), or null to continue with TS.
 */
export function runNativeLs(args: string[], root: string): number | null {
  if (!wantsNativeLs(args)) return null;
  const bin = nativeLsBinaryCandidates(root).find((p) => existsSync(p));
  if (!bin) return null;
  const r = spawnSync(bin, args, {
    stdio: "inherit",
    env: { ...process.env, [NATIVE_LS_CHILD_ENV]: "1" },
  });
  // Could not start it at all: nothing was printed, TS answers.
  if (r.error) return null;
  // Killed by a signal (e.g. SIGPIPE under `| head`): it may have printed, so
  // never run the query a second time.
  if (r.status === null) return 1;
  return r.status === NATIVE_LS_FALLBACK_EXIT ? null : r.status;
}
