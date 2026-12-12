// Pin every read to immutable commits; never infer harmlessness from labels alone.
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readGh } from "./gh-read.mjs";

const shaPattern = /^[0-9a-f]{40}$/i;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const manifests = ["package.json", "rs/Cargo.toml"];
// The release commit also brings the lock's own entry up to the new version
// (.releaserc.json: cargo update --workspace). Read only when it changed.
const lockfile = "rs/Cargo.lock";
const fail = (message) => {
  throw new Error(message);
};
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return fail("Malformed GitHub response JSON");
  }
};
const skip = (reason, unknown = false) => {
  console.log(
    `::notice::${unknown ? "UNKNOWN: " : "Superseded: "}${reason}; skipping later beta writes.`,
  );
  appendFileSync(process.env.GITHUB_OUTPUT, "proceed=false\n");
};
const decode = (bytes) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};
function cargoVersion(bytes) {
  const text = decode(bytes);
  if (text === null) return null;
  const sections = [...text.matchAll(/^\[package\]\r?$/gm)];
  if (sections.length !== 1) return null;
  const start = sections[0].index + sections[0][0].length;
  const next = /^\[/m.exec(text.slice(start));
  const end = next ? start + next.index : text.length;
  const versions = [...text.slice(start, end).matchAll(/^version = "([^"\r\n]+)"(?=\r?$)/gm)];
  if (versions.length !== 1 || !versionPattern.test(versions[0][1])) return null;
  const names = [...text.slice(start, end).matchAll(/^name = "([^"\r\n]+)"(?=\r?$)/gm)];
  if (names.length !== 1) return null;
  const offset = start + versions[0].index + 'version = "'.length;
  return {
    name: names[0][1],
    version: versions[0][1],
    normalized: text.slice(0, offset) + "<VERSION>" + text.slice(offset + versions[0][1].length),
  };
}
// The version of the crate's own entry in Cargo.lock (exactly one [[package]]
// of that name, with no source: not a registry or git crate), and the whole
// lock with that version masked, so that any other change, of a dependency's
// version or checksum included, compares unequal.
function lockVersion(bytes, name) {
  const text = decode(bytes);
  if (text === null) return null;
  const headers = [...text.matchAll(/^\[\[package\]\]\r?\nname = "([^"\r\n]+)"\r?\n/gm)];
  const own = headers.filter((entry) => entry[1] === name);
  if (own.length !== 1) return null;
  const start = own[0].index + own[0][0].length;
  const next = /^\[\[/m.exec(text.slice(start));
  const block = text.slice(start, next ? start + next.index : text.length);
  const version = /^version = "([^"\r\n]+)"(?:\r?\n|$)/.exec(block);
  if (!version || !versionPattern.test(version[1]) || /^source = /m.test(block)) return null;
  const offset = start + 'version = "'.length;
  return {
    version: version[1],
    normalized: text.slice(0, offset) + "<VERSION>" + text.slice(offset + version[1].length),
  };
}
function packageVersion(bytes) {
  const text = decode(bytes);
  if (text === null) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !value ||
    Array.isArray(value) ||
    typeof value.version !== "string" ||
    !versionPattern.test(value.version)
  )
    return null;
  const version = value.version;
  delete value.version;
  return { version, normalized: value };
}
function content(repository, ref, filename) {
  const value = parse(readGh(["api", `repos/${repository}/contents/${filename}?ref=${ref}`]));
  if (
    value?.type !== "file" ||
    value.path !== filename ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  )
    fail("Malformed manifest response metadata");
  if (value.encoding === "none" || value.truncated === true) return null;
  if (value.encoding !== "base64" || typeof value.content !== "string")
    fail("Malformed manifest content metadata");
  const encoded = value.content.replace(/\s/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    fail("Malformed manifest encoding");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== value.size) return null;
  return bytes;
}
function guard(repository, source) {
  if (!repository || !shaPattern.test(source ?? "") || !process.env.GITHUB_OUTPUT)
    fail("Repository, source SHA and output file are required");
  const head = readGh(["api", `repos/${repository}/commits/main`, "--jq", ".sha"]).trim();
  if (!shaPattern.test(head)) fail("Invalid pinned main SHA");
  let raw;
  try {
    raw = readGh(["api", `repos/${repository}/compare/${source}...${head}`, "--include"]);
  } catch (error) {
    if (error.code === "ENOBUFS") return skip("comparison exceeds the response limit", true);
    throw error;
  }
  const separator = /\r?\n\r?\n/.exec(raw);
  if (!separator || !/^HTTP\/\S+\s+200(?:\s|$)/.test(raw)) fail("Malformed compare headers");
  const headers = raw.slice(0, separator.index),
    comparison = parse(raw.slice(separator.index + separator[0].length));
  if (
    !comparison ||
    !["identical", "ahead"].includes(comparison.status) ||
    comparison.base_commit?.sha !== source ||
    comparison.merge_base_commit?.sha !== source
  )
    fail("Cannot prove pinned source ancestry");
  const { commits, files, total_commits: total, ahead_by: ahead, behind_by: behind } = comparison;
  if (
    !Array.isArray(commits) ||
    !Array.isArray(files) ||
    ![total, ahead, behind].every((v) => Number.isSafeInteger(v) && v >= 0) ||
    behind !== 0 ||
    commits.some(
      (entry) => !shaPattern.test(entry?.sha ?? "") || typeof entry?.commit?.message !== "string",
    ) ||
    files.some(
      (entry) =>
        typeof entry?.filename !== "string" ||
        (entry.previous_filename !== undefined && typeof entry.previous_filename !== "string"),
    )
  )
    fail("Malformed comparison metadata");
  if (
    (comparison.status === "identical" &&
      (head !== source || total !== 0 || ahead !== 0 || files.length !== 0)) ||
    (comparison.status === "ahead" && (head === source || ahead === 0))
  )
    fail("Inconsistent comparison ancestry");
  if (
    /^link\s*:/im.test(headers) ||
    commits.length !== total ||
    total !== ahead ||
    commits.length >= 250 ||
    total >= 250 ||
    files.length >= 300
  )
    return skip("comparison completeness cannot be established", true);
  if (total === 0) {
    appendFileSync(process.env.GITHUB_OUTPUT, "proceed=true\n");
    return;
  }
  if (
    !commits.every((entry) => /^chore\(release\):\s+\S+\s+\[skip ci\]/.test(entry.commit.message))
  )
    return skip("main contains a newer non-release commit");
  if (total !== 1) return skip("main contains more than one release commit");
  // GitHub compare has no head_commit field. For a complete ahead response,
  // the final listed commit proves the immutable URL's pinned head.
  if (
    commits.length > 0 &&
    (commits.at(-1).sha !== head ||
      new Set(commits.map((entry) => entry.sha)).size !== commits.length)
  )
    fail("Listed commits do not prove the pinned head");
  if (
    !files.every((entry) =>
      [entry.filename, entry.previous_filename].every(
        (name) => name === undefined || manifests.includes(name) || name === lockfile,
      ),
    )
  )
    return skip("main changed files beyond release-version metadata");
  const originals = manifests.map((filename) => content(repository, source, filename));
  const currents = manifests.map((filename) => content(repository, head, filename));
  if ([...originals, ...currents].some((value) => value === null))
    return skip("manifest content is incomplete", true);
  const beforePackage = packageVersion(originals[0]),
    afterPackage = packageVersion(currents[0]);
  const beforeCargo = cargoVersion(originals[1]),
    afterCargo = cargoVersion(currents[1]);
  if (
    !beforePackage ||
    !afterPackage ||
    !beforeCargo ||
    !afterCargo ||
    beforePackage.version !== beforeCargo.version ||
    afterPackage.version !== afterCargo.version ||
    !isDeepStrictEqual(beforePackage.normalized, afterPackage.normalized) ||
    beforeCargo.normalized !== afterCargo.normalized
  )
    return skip("main includes changes beyond matching package release versions");
  if (files.some((entry) => [entry.filename, entry.previous_filename].includes(lockfile))) {
    const beforeLockBytes = content(repository, source, lockfile),
      afterLockBytes = content(repository, head, lockfile);
    if (beforeLockBytes === null || afterLockBytes === null)
      return skip("manifest content is incomplete", true);
    const beforeLock = lockVersion(beforeLockBytes, beforeCargo.name),
      afterLock = lockVersion(afterLockBytes, afterCargo.name);
    if (
      !beforeLock ||
      !afterLock ||
      beforeCargo.name !== afterCargo.name ||
      beforeLock.version !== beforeCargo.version ||
      afterLock.version !== afterCargo.version ||
      beforeLock.normalized !== afterLock.normalized
    )
      return skip("main includes lock changes beyond the release version");
  }
  appendFileSync(process.env.GITHUB_OUTPUT, "proceed=true\n");
}
try {
  guard(...process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
