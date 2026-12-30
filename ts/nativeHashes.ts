/**
 * The SHA-256 of a release's native binaries, by platform and file name, as the
 * npm package carries it (dist/native-sha256.json). The binaries themselves are
 * in the platform packages; where those are missing they are downloaded, and
 * rustBinary.ts installs none that is not in this list.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const HASHES_FILE = "native-sha256.json";

export type NativeHashes = Record<string, Record<string, string>>;

export function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** The list for `<dir>/<platform>/<name>`; undefined where there is no `dir`. */
export function hashNatives(dir: string, names: string[]): NativeHashes | undefined {
  let platforms: string[];
  try {
    platforms = readdirSync(dir).sort();
  } catch {
    return undefined;
  }
  const hashes: NativeHashes = {};
  for (const platform of platforms) {
    const files: Record<string, string> = {};
    for (const file of readdirSync(path.join(dir, platform)).sort())
      if (names.includes(file.replace(/\.exe$/, "")))
        files[file] = sha256(path.join(dir, platform, file));
    hashes[platform] = files;
  }
  return hashes;
}
