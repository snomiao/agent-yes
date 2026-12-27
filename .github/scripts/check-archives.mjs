// Whether what `ay` downloads is what its package vouches for:
//
//   node check-archives.mjs <npm-dist> <archives> [<package>]
//
// The package agent-yes carries the SHA-256 of the binaries in its platform
// packages (dist/native-sha256.json, ts/nativeHashes.ts). An `ay` whose platform
// package is missing downloads an archive from the GitHub release and installs
// nothing from it that is not in this list (ts/rustBinary.ts). So the platform
// packages, the list and the archives must come from one build. They are made by
// different jobs, and for 1.345.1 they did not.
//
// <npm-dist> is what rustify's packer made. <archives> holds the archives as the
// release has them, or as directories, as the run of rust-build.yml has them.
// <package> is agent-yes as npm has it already: the archives are then compared with
// its list, and the platform packages of <npm-dist> are not looked at.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const RUNNER = "agent-yes-native";

const [dist, archives, onNpm] = process.argv.slice(2);
if (!dist || !archives) {
  console.error("usage: check-archives.mjs <npm-dist> <archives> [<package>]");
  process.exit(2);
}
const readJson = (...file) => JSON.parse(readFileSync(path.join(...file), "utf8"));

/** The SHA-256 of each file in `dir`. */
const hashes = (dir) =>
  Object.fromEntries(
    readdirSync(dir).map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(path.join(dir, name)))
        .digest("hex"),
    ]),
  );

/** The names that are not in both, or not with the same hash. */
const different = (a, b) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => a[name] !== b[name]).sort();

/** What is in the archive for `platform`, with the runner's name in the package; null when there is none. */
function downloaded(platform) {
  // Those for Linux that `ay` downloads are the static ones: PLATFORM_MAP in ts/rustBinary.ts.
  const name = `agent-yes-${platform}${platform.startsWith("linux-") ? "-musl" : ""}`;
  const at = path.join(archives, name);
  let dir = at;
  if (!existsSync(at)) {
    const archive = [`${at}.tar.gz`, `${at}.zip`].find((file) => existsSync(file));
    if (!archive) return null;
    dir = mkdtempSync(path.join(tmpdir(), "archive-"));
    if (archive.endsWith(".zip")) execFileSync("unzip", ["-q", archive, "-d", dir]);
    else execFileSync("tar", ["-xzf", archive, "-C", dir]);
  }
  const ext = platform.startsWith("win32-") ? ".exe" : "";
  const { [name + ext]: runner, ...helpers } = hashes(dir);
  if (dir !== at) rmSync(dir, { recursive: true });
  return { ...(runner && { [RUNNER + ext]: runner }), ...helpers };
}

const listFile = path.join(onNpm ?? path.join(dist, "main"), "dist", "native-sha256.json");
const list = existsSync(listFile) ? readJson(listFile) : null;
if (onNpm && !list) {
  console.log("the package on npm has no list, and takes the archives as they are");
  process.exit(0);
}
const platforms = readJson(dist, "publish.json")
  .publish.map((step) => step.dir)
  .filter((dir) => dir !== "main");
const problems = [];
if (!list) problems.push("the package has no dist/native-sha256.json");
// It looks for the list beside itself, and takes everything when there is none.
const code = path.dirname(listFile);
const looks = (name) =>
  name.endsWith(".js") &&
  readFileSync(path.join(code, name), "utf8").includes("native-sha256.json");
if (list && !readdirSync(code).some(looks)) problems.push("no code beside the list looks for it");
for (const platform of list ? platforms : []) {
  const vouched = list[platform] ?? {};
  const packed = onNpm ? [] : different(vouched, hashes(path.join(dist, platform, "bin")));
  if (packed.length)
    problems.push(`${platform}: the list and the platform package differ in ${packed.join(", ")}`);
  const there = downloaded(platform);
  const wrong = there && different(vouched, there);
  if (!there) problems.push(`${platform}: no archive`);
  else if (wrong.length)
    problems.push(`${platform}: the list and the archive differ in ${wrong.join(", ")}`);
}
if (problems.length) {
  for (const problem of problems) console.error(`check-archives: ${problem}`);
  process.exit(1);
}
const what = onNpm ? "npm has" : "is packed";
console.log(`checked: what ay downloads on ${platforms.join(", ")} is what ${what}`);
