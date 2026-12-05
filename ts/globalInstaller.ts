import { accessSync, constants, readFileSync, realpathSync } from "fs";
import path from "path";

/**
 * The package manager whose global install this copy of agent-yes is, and so
 * the one that has to install its update.
 *
 * Decided by WHERE the package is installed, never by what runs it. Every
 * command of the package is `#!/usr/bin/env bun`, so the runtime is bun for an
 * npm install too, and bun's installer exports BUN_INSTALL in the shell rc of
 * anyone who has bun at all. Asking either question sent every npm user's
 * update to `bun add -g`: a second copy under ~/.bun, while the npm copy that
 * PATH may still find stayed old, and the re-exec ran that old copy again.
 *
 * Layouts (measured with bun 1.4, npm 9, pnpm 10.34 and 11.7 on Linux):
 *   bun    <BUN_INSTALL>/install/global/node_modules/<name>
 *          (or <BUN_INSTALL_GLOBAL_DIR>/node_modules/<name>)
 *   npm    <prefix>/lib/node_modules/<name>, its commands in <prefix>/bin;
 *          on Windows <prefix>\node_modules\<name>, with <command>.cmd in <prefix>
 *   pnpm   11 keeps the package in <PNPM_HOME>/store/v11/links/…/node_modules/<name>,
 *          10 in <PNPM_HOME>/global/5/.pnpm/<name>@<version>…/node_modules/<name>;
 *          either way a command shim in <PNPM_HOME>/bin (11) or <PNPM_HOME>
 *          (10) names it. pnpm 11's `pnpm dlx` uses the same store, without
 *          a shim.
 *
 * Anything else is not a global install this code can update, and gets null:
 * npx (<cache>/_npx/…), bunx ($TMPDIR/bunx-…) and pnpm dlx, a dependency of a
 * project, yarn, a layout not listed. Updating those with a global install
 * would only add a second copy beside the one that runs.
 */
export type GlobalInstall = { manager: "bun" | "npm" | "pnpm"; root: string };

type Env = Record<string, string | undefined>;

export function findGlobalInstall(
  root: string | null | undefined,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): GlobalInstall | null {
  if (!root) return null;
  const real = realpathOr(root);
  const modules = path.dirname(real);
  if (path.basename(modules) !== "node_modules") return null;
  const win = platform === "win32";
  const same = (a: string, b: string) => normal(a, win) === normal(b, win);
  const inside = (dir: string, parent: string) => {
    const d = normal(dir, win);
    const p = normal(parent, win).replace(/\/$/, "");
    return d.startsWith(`${p}/`);
  };

  // bun: <BUN_INSTALL>/install/global/node_modules, the only layout with
  // install/global before node_modules; or the directory BUN_INSTALL_GLOBAL_DIR names.
  const segments = normal(modules, win).split("/");
  if (segments.slice(-3).join("/") === "install/global/node_modules") {
    return { manager: "bun", root: real };
  }
  if (
    env.BUN_INSTALL_GLOBAL_DIR &&
    same(modules, path.join(realpathOr(env.BUN_INSTALL_GLOBAL_DIR), "node_modules"))
  ) {
    return { manager: "bun", root: real };
  }

  // pnpm: a command of this package in pnpm's bin directory (PNPM_HOME/bin
  // for pnpm 11, PNPM_HOME before it; `pnpm setup` exports PNPM_HOME) leads
  // into it. Being inside PNPM_HOME is not enough: pnpm 11 keeps the packages
  // `pnpm dlx` runs in the same store as global ones. pnpm 10's global dir is
  // also recognisable on its own (global/<n>/.pnpm/).
  const commands = commandNames(real);
  if (env.PNPM_HOME) {
    for (const dir of [path.join(env.PNPM_HOME, "bin"), env.PNPM_HOME]) {
      for (const name of commands) {
        const targets = shimTargets(path.join(dir, name));
        if (targets.some((t) => inside(realpathOr(t), real)))
          return { manager: "pnpm", root: real };
      }
    }
  }
  if (/\/global\/\d+\/(node_modules\/)?\.pnpm\//.test(normal(real, win))) {
    return { manager: "pnpm", root: real };
  }

  // npm: the prefix holds a command of this package that leads into it.
  if (win) {
    const prefix = path.dirname(modules);
    const marker = normal(`node_modules/${path.basename(real)}/`, true);
    for (const name of commands) {
      try {
        const shim = normal(readFileSync(path.join(prefix, `${name}.cmd`), "utf8"), true);
        if (shim.includes(marker)) return { manager: "npm", root: real };
      } catch {}
    }
    return null;
  }
  if (path.basename(path.dirname(modules)) !== "lib") return null;
  const bin = path.join(path.dirname(path.dirname(modules)), "bin");
  for (const name of commands) {
    const target = realpathOr(path.join(bin, name), "");
    if (target && inside(target, real)) return { manager: "npm", root: real };
  }
  return null;
}

/** The command that installs `spec` (name@version) with `manager`, globally. */
export function installCommand(manager: GlobalInstall["manager"], spec: string): string {
  return manager === "npm" ? `npm install -g ${spec}` : `${manager} add -g ${spec}`;
}

/**
 * Whether the current user can change the install: the directory holding the
 * package (and for npm on Linux and macOS, the one holding its commands). A
 * root-owned npm prefix run by another user is the usual case where it cannot;
 * the install would fail on every run.
 */
export function canUpdate(
  install: GlobalInstall,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const dirs = [path.dirname(install.root)];
  if (install.manager === "npm" && platform !== "win32") {
    dirs.push(path.join(path.dirname(path.dirname(path.dirname(install.root))), "bin"));
  }
  try {
    for (const dir of dirs) accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The version of the package whose file `file` is (the nearest package.json
 * named `name` above it), or null when there is none.
 */
export function versionOf(file: string | undefined, name: string): string | null {
  if (!file) return null;
  let dir = path.dirname(realpathOr(file));
  for (let i = 0; i < 6; i++) {
    try {
      const json = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      if (json?.name === name && typeof json.version === "string") return json.version;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * How the copy at `root` (the package's directory) was installed, for
 * `--version`. A global install is named by its package manager (bun, npm,
 * pnpm; see findGlobalInstall). Otherwise: npx and bunx for their caches,
 * "pnpm dlx" for pnpm 10's dlx cache, pnpm for pnpm 11's store (its dlx, or
 * a project on pnpm's global virtual store), yarn for yarn classic's global
 * directory (named, never updated), project for a project's dependency, and
 * unknown when there is no package directory to look at.
 */
export function installLabel(
  root: string | null | undefined,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!root) return "unknown";
  const global = findGlobalInstall(root, env, platform);
  if (global) return global.manager;
  const real = realpathOr(root);
  const p = normal(real, true);
  if (p.includes("/_npx/")) return "npx";
  if (/\/bunx-[^/]+\/node_modules\//.test(p)) return "bunx";
  if (p.includes("/pnpm/dlx/")) return "pnpm dlx";
  if (/\/store\/v\d+\/links\//.test(p)) return "pnpm";
  if (/\/yarn\/(data\/)?global\/node_modules\//.test(p)) return "yarn";
  return path.basename(path.dirname(real)) === "node_modules" ? "project" : "unknown";
}

/**
 * The files a pnpm command shim at `file` starts: its `# cmd-shim-target=`
 * line (pnpm 11), and the `"$basedir/…"` paths of its sh form or the
 * `"%~dp0\…"` / `"%dp0%\…"` ones of a .cmd (resolved against the shim's
 * directory). None when the file cannot be read.
 */
function shimTargets(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const dir = path.dirname(file);
  const targets = new Set<string>();
  const declared = /^# cmd-shim-target=(.+)$/m.exec(text)?.[1]?.trim();
  if (declared) targets.add(declared);
  for (const m of text.matchAll(/"\$basedir\/([^"]+)"/g)) targets.add(path.resolve(dir, m[1]!));
  for (const m of text.matchAll(/"%(?:~dp0|dp0%)\\([^"]+)"/g)) {
    targets.add(path.resolve(dir, m[1]!.replace(/\\/g, path.sep)));
  }
  return [...targets];
}

function commandNames(root: string): string[] {
  try {
    const bin = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))?.bin;
    if (typeof bin === "string") return [path.basename(root)];
    if (bin && typeof bin === "object") return Object.keys(bin);
  } catch {}
  return [];
}

function realpathOr(p: string, fallback: string = p): string {
  try {
    return realpathSync(p);
  } catch {
    return fallback;
  }
}

/** Forward slashes; on Windows also lower case, as Windows compares paths. */
function normal(p: string, win: boolean): string {
  const s = p.replace(/\\/g, "/");
  return win ? s.toLowerCase() : s;
}
