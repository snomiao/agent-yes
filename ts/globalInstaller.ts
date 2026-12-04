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
 *   pnpm   inside PNPM_HOME: 11 keeps the package in
 *          <PNPM_HOME>/store/v11/links/…/node_modules/<name>, 10 in
 *          <PNPM_HOME>/global/5/.pnpm/<name>@<version>…/node_modules/<name>
 *
 * Anything else is not a global install this code can update, and gets null:
 * npx (<cache>/_npx/…) and bunx ($TMPDIR/bunx-…) caches, a dependency of a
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

  // pnpm: everything of a global install lives under PNPM_HOME, which `pnpm
  // setup` exports and global installs require. pnpm 10's global dir is also
  // recognisable on its own (global/<n>/.pnpm/).
  if (env.PNPM_HOME && inside(real, realpathOr(env.PNPM_HOME))) {
    return { manager: "pnpm", root: real };
  }
  if (/\/global\/\d+\/(node_modules\/)?\.pnpm\//.test(normal(real, win))) {
    return { manager: "pnpm", root: real };
  }

  // npm: the prefix holds a command of this package that leads into it.
  const commands = commandNames(real);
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
