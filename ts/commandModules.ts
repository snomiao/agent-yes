// The JS entry only tests for a registration. Rust owns the record format,
// name checks, locking and all native execution. Never look for a plugin on PATH.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { invokedCliName } from "./invokedCli.ts";
import { ownEnv, ownValue } from "./ownEnv.ts";
import { findRustBinary } from "./rustBinary.ts";

const userHome = () => ownValue(process.platform === "win32" ? "USERPROFILE" : "HOME");

export function requireCodexCloud() {
  const home = userHome();
  const dir = ownValue("AGENT_YES_HOME") ?? (home && path.join(home, ".agent-yes"));
  if (!dir || !path.isAbsolute(dir))
    throw new Error("the module store needs an absolute home directory");
  if (lstatSync(path.join(dir, "modules", "codex-cloud.disabled"), { throwIfNoEntry: false }))
    throw new Error("codex-cloud is disabled. Restore it with ay mod add codex-cloud");
}

export function hasRegistration(
  name: string,
  home = ownValue("HOME"),
  root = ownValue("AGENT_YES_HOME"),
) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name)) return false;
  const dir = root ?? (home && path.join(home, ".agent-yes"));
  if (!dir || !path.isAbsolute(dir)) return false;
  try {
    return (
      lstatSync(path.join(dir, "modules", name + ".json"), { throwIfNoEntry: false })?.isFile() ??
      false
    );
  } catch {
    return false;
  }
}

// No flag scanning here. In particular --version, --worktree and -- belong
// to the module, and a word in a bound alias's prompt is never a shortcut.
export async function moduleArgs(argv: string[]): Promise<string[] | undefined> {
  const name = argv[2];
  if (!name || invokedCliName(argv)) return;
  if (name === "mod") return argv.slice(3);
  // Rust resolves the bundled command, local override or persistent opt-out.
  if (name === "codex-cloud") return ["run", name, ...argv.slice(3)];
  if (!hasRegistration(name)) return;
  const { isSubcommand } = await import("./subcommands.ts");
  if (isSubcommand(name, true)) return;
  // The normal CLI evaluates legacy TS configuration and can write schema
  // hints. Leave shortcuts to that path when the CLI names need code to
  // determine them. Never evaluate project code to select a native library.
  const home = ownValue("HOME");
  if (
    (home && existsSync(path.join(home, ".agent-yes/config.ts"))) ||
    existsSync(".agent-yes/config.ts") ||
    existsSync("node_modules/.agent-yes/config.ts")
  )
    return;
  const { loadCascadingConfig } = await import("./configLoader.ts");
  const { loadSharedCliDefaults } = await import("./configShared.ts");
  if (
    Object.hasOwn(await loadSharedCliDefaults(), name) ||
    Object.hasOwn((await loadCascadingConfig()).clis ?? {}, name)
  )
    return;
  return ["run", name, ...argv.slice(3)];
}

// current_exe() in the module may be an npm platform runner. Give manager
// callbacks the JS entry from this package, independent of PATH.
function workerEnv({ env, launcher }: { env: ReturnType<typeof ownEnv>; launcher: string }) {
  // Never inherit an interpreter hint from the caller or a project. A user
  // override is an executable in its own right, including shell scripts.
  delete env.AGENT_YES_MOD_NODE;
  if (!env.AGENT_YES_JS_CLI && existsSync(launcher)) {
    env.AGENT_YES_JS_CLI = launcher;
    // The package wrapper has a Bun shebang. A Node caller may have neither
    // Bun nor Node on PATH. Bind the runtime to this exact default entry.
    if (!process.versions.bun)
      env.AGENT_YES_MOD_NODE = JSON.stringify([process.execPath, launcher]);
  }
  return env;
}

export async function runModuleCommand(args: string[], replaceCli = false): Promise<number> {
  try {
    if (
      process.platform !== "darwin" &&
      process.platform !== "linux" &&
      args[1] !== "codex-cloud" &&
      !["profile", "profile-claude", "profile-agy", "profile-codex"].includes(args[1] ?? "") &&
      args[0] !== "ls"
    ) {
      throw new Error("native commands require macOS or a dynamically linked Linux runner");
    }
    // ownEnv makes relative settings absolute for other callers. Never let
    // that turn the invoking repository into a module store.
    const root = ownValue("AGENT_YES_HOME") ?? userHome();
    if (!root || !path.isAbsolute(root))
      throw new Error("the module store needs an absolute home directory");
    const binary = findRustBinary(false, { lookOnly: true });
    if (!binary || !path.isAbsolute(binary)) {
      throw new Error(
        "no local Rust runner. Install the matching native package or build rs/Cargo.toml",
      );
    }
    // An older runner refuses this CLI name, even when the tail includes
    // launcher options. A novel flag alone would be forwarded to an agent.
    const workerArgs = ["--cli=ay-mod-v1", "--", ...args];
    const launcher = path.resolve(import.meta.dirname ?? import.meta.dir, "../dist/agent-yes.js");
    // Only the executable entry can replace itself. An embedded caller of
    // runSubcommand must keep its own process even under Bun.
    if (replaceCli && process.versions.bun) {
      const { execReplace } = await import("./execReplace.ts");
      execReplace(binary, workerArgs, workerEnv({ env: ownEnv(), launcher }));
    }
    const child = spawnSync(binary, workerArgs, {
      stdio: "inherit",
      env: workerEnv({ env: ownEnv(), launcher }),
    });
    if (child.error) throw child.error;
    if (child.signal) return 128 + constants.signals[child.signal];
    return child.status ?? 1;
  } catch (e) {
    process.stderr.write(`ay mod: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
