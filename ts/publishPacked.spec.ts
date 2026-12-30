import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { hashNatives, type NativeHashes } from "./nativeHashes.ts";
import { getDownloadUrl } from "./rustBinary.ts";

// .github/scripts/publish-packed.sh is the one piece of code that publishes a
// packed release. These tests run it against a fake `gh`, `git` and `npm`, and
// a fake packer that records how it was called: nothing reaches GitHub or a
// registry.
const script = path.resolve(".github/scripts/publish-packed.sh");
const RUN = "4242";
const VERSION = "1.2.3-rehearse.7";
const SHA = "a".repeat(40);
const PACKER = "b".repeat(40);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const dirs: string[] = [];

type Fixture = {
  version?: string;
  headSha?: string;
  packer?: string;
  launcher?: number;
  helper?: number;
  publish?: { dir: string; tag: string }[];
  latest?: string;
  // GITHUB_SHA, the commit of the run that publishes: npm provenance names it.
  runSha?: string;
  // The list of binaries that the package has; null: it has none.
  list?: NativeHashes | null;
  // What `ay` downloads, by platform: from the run, from the version's release,
  // and from that once npm lists the version.
  archives?: Natives;
  release?: Natives;
  replaced?: Natives;
  // npm has this version already; what it answers when it is asked for that.
  isOut?: boolean;
  answers?: string;
  // The list in the package that npm has then; null: it has none.
  onNpm?: NativeHashes | null;
  // How often GitHub does not give the release's archives, and npm not the package.
  silent?: number;
  // Where the code is that reads the list.
  code?: string;
};

type Natives = Record<string, Record<string, string>>;
/** The binaries of one build. */
const natives = (build: string): Natives => ({
  "linux-x64": { "agent-yes-native": `${build} runner`, ayrs: `${build} daemon` },
  "win32-x64": { "agent-yes-native.exe": `${build} runner`, "ay-spawn-hidden.exe": build },
});

/** `files` as they are packed, below `dir`/<platform>/`sub`. */
async function writeNatives(dir: string, files: Natives, sub = "") {
  for (const [platform, texts] of Object.entries(files)) {
    await mkdir(path.join(dir, platform, sub), { recursive: true });
    for (const [name, text] of Object.entries(texts))
      await writeFile(path.join(dir, platform, sub, name), text, { mode: 0o644 });
  }
}

/** The name of the archive that `ay` downloads there, without its ending. */
function archiveFor(key: string): string {
  const was = { platform: process.platform, arch: process.arch };
  const act = (as: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(as)) Object.defineProperty(process, name, { value });
  };
  const [platform, arch] = key.split("-");
  try {
    act({ platform, arch });
    return path.posix.basename(getDownloadUrl("1.2.3")).replace(/\.(tar\.gz|zip)$/, "");
  } finally {
    act(was);
  }
}

/** The same as `ay` downloads them: the runner has the name of its archive. */
async function writeArchives(dir: string, files: Natives, packed: boolean) {
  await mkdir(dir);
  for (const [platform, texts] of Object.entries(files)) {
    const name = archiveFor(platform);
    const named = Object.entries(texts).map(([file, text]) => [
      file.replace("agent-yes-native", name),
      text,
    ]);
    await writeNatives(dir, { [name]: Object.fromEntries(named) });
    if (!packed) continue;
    const at = path.join(dir, name);
    if (platform.startsWith("win32"))
      execFileSync("python3", [
        "-m",
        "zipfile",
        "-c",
        `${at}.zip`,
        ...Object.keys(texts).map((file) => path.join(at, file.replace("agent-yes-native", name))),
      ]);
    else execFileSync("tar", ["-czf", `${at}.tar.gz`, "-C", at, "."]);
    await rm(at, { recursive: true });
  }
}

const fullPlan = [
  { dir: "linux-x64", tag: "linux-x64" },
  { dir: "win32-x64", tag: "win32-x64" },
  { dir: "main", tag: "latest" },
];

async function run(args: string[], fixture: Fixture = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-publish-packed-"));
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  const work = path.join(dir, "work");
  const dist = path.join(dir, "dist");
  await Promise.all([mkdir(bin), mkdir(work)]);
  await mkdir(path.join(dist, "main/dist"), { recursive: true });
  await writeNatives(dist, natives("this"), "bin");
  const staged = path.join(dir, "staged");
  await writeNatives(staged, natives("this"));
  const names = ["agent-yes-native", "ayrs", "ay-spawn-hidden"];
  const list = fixture.list === undefined ? hashNatives(staged, names) : fixture.list;
  if (list) await writeFile(path.join(dist, "main/dist/native-sha256.json"), JSON.stringify(list));
  const code = path.join(dist, "main/dist", fixture.code ?? "rustBinary.js");
  await mkdir(path.dirname(code), { recursive: true });
  await writeFile(code, 'existsSync(join(import.meta.dirname, "native-sha256.json"))');
  const [ofRun, ofRelease, replaced] = ["of-run", "of-release", "replaced"].map((d) =>
    path.join(dir, d),
  );
  const release = fixture.release ?? natives("this");
  await writeArchives(ofRun!, fixture.archives ?? natives("this"), false);
  await writeArchives(ofRelease!, release, true);
  await writeArchives(replaced!, fixture.replaced ?? release, true);
  // `ay` downloads none for glibc.
  for (const at of [ofRun!, ofRelease!]) await writeFile(path.join(at, "agent-yes-linux-x64"), "");
  await writeFile(
    path.join(dist, "publish.json"),
    JSON.stringify({
      name: "agent-yes",
      version: fixture.version ?? VERSION,
      commands: ["ay"],
      publish: fixture.publish ?? fullPlan,
    }),
  );
  await writeFile(
    path.join(dist, "main/package.json"),
    JSON.stringify({
      name: "agent-yes",
      rustify: {
        launcher: fixture.launcher ?? 5,
        helper: { "agent-yes-native": fixture.helper ?? 7 },
      },
    }),
  );
  const log = path.join(dir, "calls.log");
  // The packer and the registry wait record their arguments and the plan they
  // were given.
  const recorder = `import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({tool:process.argv[1].split('/').pop(),args:process.argv.slice(2),plan:JSON.parse(fs.readFileSync('npm-dist/publish.json','utf8')).publish.map(s=>s.dir)})+'\\n')`;
  await writeFile(path.join(dir, "recorder.mjs"), recorder);
  const onNpm = fixture.onNpm === undefined ? list : fixture.onNpm;
  const itsDist = path.join(dir, "npm/package/dist");
  await mkdir(itsDist, { recursive: true });
  await writeFile(path.join(itsDist, "rustBinary.js"), "native-sha256.json");
  if (onNpm) await writeFile(path.join(itsDist, "native-sha256.json"), JSON.stringify(onNpm));
  // Says nothing the first times it is asked.
  const silent = (call: string) => `echo "${call}" >> ${quote(log)}.asked
    if [ "$(grep -c "${call}" ${quote(log)}.asked)" -le ${fixture.silent ?? 0} ]; then
      echo "HTTP 502" >&2; exit 1; fi`;
  const fakes: Record<string, string> = {
    gh: `some() { # What the patterns name, of a directory.
  mkdir archives || exit 1; from=$1
  while shift; [ $# -gt 0 ]; do
    [ "$1" != --pattern ] || for file in "$from"/$2; do [ ! -e "$file" ] || cp -R "$file" archives; done
  done
}
case "$1 $2" in
  "run download")
    case "$*" in
      *" --name npm-dist "*) cp -R ${quote(dist)} npm-dist ;;
      *) some ${quote(ofRun!)} "$@" ;;
    esac ;;
  "release download")
    ${silent("gh release download")}
    if grep -q -e '"--only","main"' ${quote(log)}; then some ${quote(replaced!)} "$@"
    else some ${quote(ofRelease!)} "$@"; fi ;;
  "run view") echo ${quote(fixture.headSha ?? SHA)} ;;
  "api "*) echo ${quote(fixture.packer ?? PACKER)} ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
echo "gh $*" >> ${quote(log)}`,
    git: `if [ "$1" = init ]; then mkdir -p "$3/templates/npm"
  cp ${quote(path.join(dir, "recorder.mjs"))} "$3/templates/npm/pack.mjs"
  cp ${quote(path.join(dir, "recorder.mjs"))} "$3/templates/npm/await-registry.mjs"; fi
echo "git $*" >> ${quote(log)}`,
    npm: `case "$*" in
  "view agent-yes dist-tags.latest") echo ${quote(fixture.latest ?? "1.0.0")} ;;
  "pack agent-yes@${VERSION} --loglevel=error --pack-destination on-npm")
    ${silent("npm pack")}
    ${fixture.isOut ? "" : `grep -q -e '"--only","main"' ${quote(log)} || exit 1`}
    tar -czf on-npm/agent-yes-${VERSION}.tgz -C ${quote(path.join(dir, "npm"))} package ;;
  *) exit 9 ;;
esac`,
    node: `exec ${quote(process.execPath)} "$@"`,
    sleep: `echo "sleep $1" >> ${quote(log)}`,
    curl: `case "$*" in
  *" https://registry.npmjs.org/agent-yes/${VERSION}") printf ${fixture.answers ?? (fixture.isOut ? 200 : 404)} ;;
  *) exit 9 ;;
esac`,
  };
  for (const [name, body] of Object.entries(fakes))
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const output = path.join(dir, "github-output");
  const tmp = path.join(dir, "tmp");
  await mkdir(tmp);
  const result = spawnSync("/bin/bash", [script, ...args], {
    cwd: work,
    env: {
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: dir,
      GITHUB_REPOSITORY: "snomiao/agent-yes",
      GITHUB_OUTPUT: output,
      GITHUB_SHA: fixture.runSha ?? SHA,
      TMPDIR: tmp,
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : [];
  const packer = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const outputs = existsSync(output) ? await readFile(output, "utf8") : "";
  return { result, packer, outputs, lines, work, left: readdirSync(tmp) };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const base = ["--run", RUN, "--version", VERSION, "--sha", SHA];
const registry = ["--out", "npm-dist", "--registry", "https://registry.npmjs.org"];

describe.skipIf(process.platform === "win32")("publish-packed.sh", () => {
  it("runs the packer of the packing commit with --dry-run, after every check", async () => {
    const { result, packer, outputs, lines, work } = await run([...base, "--dry-run"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(lines).toContain(
      `gh run download ${RUN} --repo snomiao/agent-yes --name npm-dist --dir npm-dist`,
    );
    expect(lines.find((line) => line.includes("--dir archives"))).toMatch(
      new RegExp(`^gh run download ${RUN} --repo snomiao/agent-yes `),
    );
    expect(lines).toContain(
      `git -C .rustify fetch -q --depth 1 https://github.com/snomiao/rustify ${PACKER}`,
    );
    expect(packer).toEqual([
      {
        tool: "pack.mjs",
        args: ["publish", ...registry, "--dry-run"],
        plan: ["linux-x64", "win32-x64", "main"],
      },
    ]);
    expect(outputs).toBe("");
    expect(statSync(path.join(work, "npm-dist/linux-x64/bin/agent-yes-native")).mode & 0o111).toBe(
      0o111,
    );
  });

  it.each<[string, Fixture, RegExp]>([
    [
      "another version",
      { version: "1.2.3-rehearse.6" },
      /packed 1\.2\.3-rehearse\.6, not 1\.2\.3-rehearse\.7/,
    ],
    ["another commit", { headSha: "c".repeat(40) }, /was made from c+, not a+/],
    ["no packer commit", { packer: "" }, /names no single rust-npm-build\.yml commit/],
    ["a launcher older than 5", { launcher: 4 }, /launcher 4, 5 or later needed/],
    ["a hand-back helper older than 7", { helper: 5 }, /helper of agent-yes-native is 5/],
    [
      "a plan that does not end with main",
      {
        publish: [
          { dir: "main", tag: "latest" },
          { dir: "linux-x64", tag: "linux-x64" },
        ],
      },
      /main last/,
    ],
    ["a plan without builds", { publish: [{ dir: "main", tag: "latest" }] }, /main last/],
  ])("refuses %s and runs no packer", async (_, fixture, message) => {
    const { result, packer } = await run([...base, "--dry-run"], fixture);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(packer).toEqual([]);
  });

  const [linux, win32] = [natives("this")["linux-x64"]!, natives("this")["win32-x64"]!];
  const downloads = (lines: string[]) => lines.filter((line) => line.includes("--dir archives"));

  it("compares what the release has, before it publishes anything", async () => {
    const { result, packer, lines, work } = await run(base, { archives: {} });
    expect(result.status, result.stderr).toBe(0);
    expect(downloads(lines)).toHaveLength(1);
    expect(downloads(lines)[0]).toMatch(
      new RegExp(`^gh release download v${VERSION} --repo snomiao/agent-yes `),
    );
    // Those that `ay` downloads, and no others.
    expect(readdirSync(path.join(work, "archives")).sort()).toEqual([
      `${archiveFor("linux-x64")}.tar.gz`,
      `${archiveFor("win32-x64")}.zip`,
    ]);
    expect(packer).toHaveLength(1);

    const other = await run(base, { release: natives("another build") });
    expect(other.result.status).toBe(1);
    for (const [platform, files] of [
      ["linux-x64", "agent-yes-native, ayrs"],
      ["win32-x64", "agent-yes-native.exe, ay-spawn-hidden.exe"],
    ])
      expect(other.result.stderr).toContain(
        `${platform}: the list and the archive differ in ${files}`,
      );
    expect(other.result.stderr).toContain("build the tag again");
    expect(other.packer).toEqual([]);
  });

  it("compares again once npm lists the version, when no build replaces them any more", async () => {
    const guarded = [...base, "--guard-latest"];
    const { result, lines } = await run(guarded);
    expect(result.status, result.stderr).toBe(0);
    expect(downloads(lines)).toHaveLength(2);

    // With what npm has: another run of this version may have been quicker.
    const release = natives("another build");
    const second = await run(guarded, { replaced: release, onNpm: listOf("another build") });
    expect(second.result.status, second.result.stderr).toBe(0);

    const late = await run(guarded, { replaced: release });
    expect(late.result.status).toBe(1);
    expect(late.result.stderr).toContain("linux-x64: the list and the archive differ in");
    expect(late.result.stderr).toContain(`npm has, which is ${RUN} unless this job ran before`);
    // It is out all the same, and the jobs that follow a release run.
    expect(late.outputs).toBe("published=true\n");
  });

  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const listed = (files: Record<string, string>) =>
    Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha(text)]));
  const listOf = (build: string): NativeHashes =>
    Object.fromEntries(Object.entries(natives(build)).map(([at, files]) => [at, listed(files)]));

  it("compares with what npm has when the version is out: this run may be another build", async () => {
    const release = natives("another build");
    for (const extra of [[], ["--guard-latest"]]) {
      // One from before the list takes everything.
      for (const onNpm of [listOf("another build"), null]) {
        const fixture = { release, isOut: true, onNpm };
        const { result, packer, outputs } = await run([...base, ...extra], fixture);
        expect(result.status, result.stderr).toBe(0);
        expect(packer.length).toBeGreaterThan(0);
        expect(outputs).toBe("published=true\n");
      }
      // Run again after it failed over them, it does not say that all is well. The
      // jobs that follow a release run all the same.
      for (const [latest, said] of [
        ["1.0.0", "published"],
        ["1.10.0", extra.length ? "superseded" : "published"],
      ]) {
        const again = await run([...base, ...extra], { release, isOut: true, latest });
        expect(again.result.status).toBe(1);
        expect(again.result.stderr).toContain("linux-x64: the list and the archive differ in");
        expect(again.result.stderr).toContain("gh release upload");
        expect(again.outputs).toBe(`${said}=true\n`);
      }
    }
  });

  it("asks again when GitHub or npm does not answer, and does not call that a difference", async () => {
    const waits = (lines: string[]) => lines.filter((line) => /^sleep [1-9]/.test(line));
    const twice = await run(base, { silent: 2, isOut: true });
    expect(twice.result.status, twice.result.stderr).toBe(0);
    // Both were asked three times.
    expect(waits(twice.lines)).toEqual(["sleep 10", "sleep 60", "sleep 10", "sleep 60"]);
    for (const [isOut, message] of [
      [false, "GitHub did not give the archives: run this job again"],
      [true, `npm did not give agent-yes@${VERSION}: run this job again`],
    ] as const) {
      const { result, lines } = await run(base, { silent: 3, isOut });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain("differ");
      expect(waits(lines)).toEqual(["sleep 10", "sleep 60"]);
    }
    // Whether the version is out, nobody knows then.
    for (const answers of ["502", "''", "000; exit 52"]) {
      const { result, packer } = await run(base, { answers });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`for agent-yes@${VERSION}: run this job again`);
      expect(packer).toEqual([]);
    }
  });

  it.each<[string, Fixture, string]>([
    ["no list", { list: null }, "the package has no dist/native-sha256.json"],
    [
      "a list without a helper",
      { list: { "linux-x64": { ...listed(linux), ayrs: "" }, "win32-x64": listed(win32) } },
      "linux-x64: the list and the platform package differ in ayrs",
    ],
    [
      "a list without a platform",
      { list: { "linux-x64": listed(linux) } },
      "win32-x64: the list and the platform package differ in agent-yes-native.exe, ay-spawn-hidden.exe",
    ],
    ["a list that nobody reads", { code: "chunks/rustBinary.js" }, "no code beside the list"],
    ["a missing archive", { archives: { "linux-x64": linux } }, "win32-x64: no archive"],
    [
      "an archive with something else in it",
      { archives: { "linux-x64": linux, "win32-x64": { ...win32, LICENSE: "" } } },
      "win32-x64: the list and the archive differ in LICENSE",
    ],
    [
      "another build's archives, though the version is out",
      { archives: natives("another build"), isOut: true },
      "linux-x64: the list and the archive differ in agent-yes-native, ayrs",
    ],
  ])("publishes nothing with %s", async (_, fixture, message) => {
    const { result, packer, left } = await run([...base, "--dry-run"], fixture);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(packer).toEqual([]);
    expect(left).toEqual([]);
  });

  it.each([
    [["--version", VERSION, "--sha", SHA]],
    [["--run", "x1", "--version", VERSION, "--sha", SHA]],
    [["--run", RUN, "--sha", SHA]],
    [[...base, "--publish"]],
  ])("stops with usage on %j", async (args) => {
    const { result, lines } = await run(args);
    expect(result.status).toBe(2);
    expect(lines).toEqual([]);
  });

  it("publishes only from a run of the packed commit, which provenance names", async () => {
    // 1.326.0 was published from the run of a push, at a commit two before its
    // tag: its provenance named a commit whose source was not the one built.
    for (const runSha of ["c".repeat(40), ""]) {
      for (const extra of [[], ["--guard-latest"]]) {
        const { result, packer, outputs, lines } = await run([...base, ...extra], { runSha });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          `this run is at '${runSha}', not ${SHA}: npm provenance would name a commit that was not packed`,
        );
        expect(lines).toEqual([]);
        expect(packer).toEqual([]);
        expect(outputs).toBe("");
      }
    }
    // A dry run publishes nothing: a pull request's runs at its merge commit.
    const dry = await run([...base, "--dry-run"], { runSha: "c".repeat(40) });
    expect(dry.result.status, dry.result.stderr).toBe(0);
  });

  it("publishes with provenance, waiting for the builds, without the guard", async () => {
    const { result, packer, outputs } = await run(base);
    expect(result.status).toBe(0);
    expect(packer).toEqual([
      {
        tool: "pack.mjs",
        args: ["publish", ...registry, "--provenance", "--await-platforms", "1800"],
        plan: ["linux-x64", "win32-x64", "main"],
      },
    ]);
    expect(outputs).toBe("published=true\n");
  });

  it("with the guard: builds, wait, and main only when it is not older than latest", async () => {
    const { result, packer, outputs } = await run([...base, "--guard-latest"], { latest: "1.2.2" });
    expect(result.status).toBe(0);
    expect(packer).toEqual([
      {
        tool: "pack.mjs",
        args: ["publish", ...registry, "--provenance", "--await-platforms", "0"],
        plan: ["linux-x64", "win32-x64"],
      },
      {
        tool: "await-registry.mjs",
        args: [
          "--dist",
          "npm-dist",
          "--registry",
          "https://registry.npmjs.org",
          "--only",
          "platforms",
          "--timeout",
          "1800",
        ],
        plan: ["linux-x64", "win32-x64", "main"],
      },
      {
        tool: "pack.mjs",
        args: ["publish", ...registry, "--provenance", "--await-platforms", "0"],
        plan: ["linux-x64", "win32-x64", "main"],
      },
      // Until npm lists it: release.yml's settle-latest reads what npm lists.
      {
        tool: "await-registry.mjs",
        args: [
          "--dist",
          "npm-dist",
          "--registry",
          "https://registry.npmjs.org",
          "--only",
          "main",
          "--timeout",
          "1800",
        ],
        plan: ["linux-x64", "win32-x64", "main"],
      },
    ]);
    expect(outputs).toBe("published=true\n");
  });

  it("with the guard: a version older than latest is not published", async () => {
    const { result, packer, outputs } = await run([...base, "--guard-latest"], {
      latest: "1.10.0",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `agent-yes@${VERSION} is older than latest (1.10.0): not published`,
    );
    expect(packer.map((call) => call.tool)).toEqual(["pack.mjs", "await-registry.mjs"]);
    expect(packer[0].plan).toEqual(["linux-x64", "win32-x64"]);
    expect(outputs).toBe("superseded=true\n");
  });
});

// A later build of a published version must not replace what its `ay` downloads.
it("rust-build.yml leaves the archives of a published version as they are", async () => {
  const { jobs } = YAML.parse(await readFile(".github/workflows/rust-build.yml", "utf8"));
  const steps: { id?: string; name?: string; if?: string; run?: string; uses?: string }[] =
    jobs.release.steps;
  const asks = steps.findIndex((step) => step.id === "npm");
  const uploads = steps.findIndex((step) => step.uses?.includes("action-gh-release"));
  expect(asks).toBeGreaterThan(-1);
  expect(asks).toBeLessThan(uploads);
  expect(steps[uploads]!.if).toBe("steps.npm.outputs.published == 'false'");
  const bin = await mkdtemp(path.join(tmpdir(), "ay-npm-asks-"));
  dirs.push(bin);
  const ask = (code: string) => {
    writeFileSync(path.join(bin, "curl"), `#!/bin/sh\necho "$*" >&2\nprintf ${code}\n`, {
      mode: 0o755,
    });
    const output = path.join(bin, "output");
    writeFileSync(output, "");
    const env = { PATH: `${bin}:/usr/bin:/bin`, TAG: "v1.2.3", GITHUB_OUTPUT: output };
    const { status, stderr } = spawnSync("/bin/bash", ["-e", "-c", steps[asks]!.run!], {
      env,
      encoding: "utf8",
    });
    return { status, stderr, said: readFileSync(output, "utf8") };
  };
  if (process.platform === "win32") return;
  expect(ask("404")).toMatchObject({ status: 0, said: "published=false\n" });
  expect(ask("404").stderr).toContain("https://registry.npmjs.org/agent-yes/1.2.3");
  expect(ask("200")).toMatchObject({ status: 0, said: "published=true\n" });
  // Neither: then nobody knows.
  expect(ask("503")).toMatchObject({ status: 1, said: "" });
});

// Where the script is called: a pull request's dry run, and the rehearsal.
// Neither holds an id-token, so neither can publish.
describe("the callers of publish-packed.sh", () => {
  it("rust-build.yml dry-runs what a pull request packed, and native-gate waits for it", async () => {
    const { jobs } = YAML.parse(await readFile(".github/workflows/rust-build.yml", "utf8"));
    const job = jobs["publish-dry-run"];
    expect(job.if).toBe("github.event_name == 'pull_request'");
    expect(job.needs).toEqual(expect.arrayContaining(["build", "npm"]));
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    const step = job.steps.find((s: { run?: string }) => s.run?.includes("publish-packed.sh"));
    expect(step.run).toContain('--run "$GITHUB_RUN_ID"');
    expect(step.run).toContain("--dry-run");
    expect(step.env.SHA).toBe("${{ github.event.pull_request.head.sha }}");
    expect(step.env.VERSION).toBe("${{ needs.build.outputs.npm-version }}");
    expect(jobs["native-gate"].needs).toEqual(["changes", "build", "npm", "publish-dry-run"]);
    expect(jobs["native-gate"].steps[0].env.RESULTS).toContain("needs.publish-dry-run.result");
  });

  it("release.yml's rehearsal packs the branch with npm and dry-runs it", async () => {
    const { jobs } = YAML.parse(await readFile(".github/workflows/release.yml", "utf8"));
    const { rehearse } = jobs;
    expect(rehearse.permissions).toEqual({ actions: "write", contents: "read" });
    const runs = rehearse.steps.map((s: { run?: string }) => s.run ?? "").join("\n");
    expect(runs).toContain('gh workflow run rust-build.yml --ref "$GITHUB_REF_NAME"');
    expect(runs).toContain("--field upload_release=false --field npm=true");
    expect(runs).toContain("wait-native-run.sh");
    expect(runs).toMatch(
      /publish-packed\.sh --run "\$RUN_ID" --version "\$VERSION" --sha "\$GITHUB_SHA" --dry-run/,
    );
    expect(runs).toContain("-rehearse.${GITHUB_RUN_NUMBER}");
  });
});
