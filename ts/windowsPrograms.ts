/**
 * Programs that ay starts for itself, on Windows. They are given by their path, so that only
 * the user's PATH says which one runs, under node as well.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { ownEnv, ownSearchPath } from "./ownEnv.ts";

/** Where Windows keeps its own programs. */
export const system32 = () =>
  path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32");

/**
 * How the PowerShell that every Windows has runs `script`: without PSModulePath, since that
 * of PowerShell 7 names modules this one cannot load.
 */
export function windowsPowerShell(script: string): {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  const env = ownEnv();
  for (const name of Object.keys(env)) if (name.toLowerCase() === "psmodulepath") delete env[name];
  return {
    file: path.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env,
  };
}

/** The first `name` in the user's PATH. Elsewhere than on Windows the name is enough. */
export function programInPath(name: string): string {
  if (process.platform !== "win32") return name;
  // A directory in PATH can be in quotes.
  const dirs = ownSearchPath().replaceAll('"', "").split(path.delimiter).filter(Boolean);
  const files = [...dirs, system32()].map((dir) => path.join(dir, `${name}.exe`));
  // Where there is none, the start fails: the last one is not there either.
  return files.find((file) => existsSync(file)) ?? files.at(-1)!;
}
