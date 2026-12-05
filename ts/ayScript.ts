import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * The file to hand to a JavaScript runtime (`[process.execPath, file]`) to run
 * the `ay` command found at `command` (usually `Bun.which("ay")`).
 *
 * In an npm install `ay` is `<package>/dist/bin/ay` (ts/nativeLauncher.cjs).
 * On Linux and macOS that file becomes a hard link to the native binary after
 * its first run, and bun cannot run a binary as a script. So a command there
 * maps to the JavaScript it runs, `dist/agent-yes.js` (or `dist/<name>.js` for
 * another command with a file of its own), which never changes. Anything else
 * (a script elsewhere, a Windows shim, a path that does not resolve) is
 * returned as it was given.
 */
export function ayScript(
  command: string,
  realpath: (p: string) => string = realpathSync,
  exists: (p: string) => boolean = existsSync,
): string {
  let real: string;
  try {
    real = realpath(command);
  } catch {
    return command;
  }
  const bin = path.dirname(real);
  const dist = path.dirname(bin);
  if (path.basename(bin) !== "bin" || path.basename(dist) !== "dist") return command;
  const name = path.basename(real).replace(/\.exe$/i, "");
  const own = path.join(dist, `${name}.js`);
  return name !== "ay" && exists(own) ? own : path.join(dist, "agent-yes.js");
}

/** `ayScript` of `Bun.which("ay")`, or `fallback` when `ay` is not on PATH. */
export function ayScriptOnPath(fallback?: string): string | undefined {
  const onPath = Bun.which("ay");
  return onPath ? ayScript(onPath) : fallback;
}
