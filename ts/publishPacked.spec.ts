import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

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
};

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
  for (const sub of ["linux-x64/bin", "win32-x64/bin", "main"])
    await mkdir(path.join(dist, sub), { recursive: true });
  await writeFile(path.join(dist, "linux-x64/bin/agent-yes-native"), "", { mode: 0o644 });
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
  const fakes: Record<string, string> = {
    gh: `case "$1 $2" in
  "run download") mkdir -p npm-dist && cp -R ${quote(dist)}/. npm-dist/ ;;
  "run view") echo ${quote(fixture.headSha ?? SHA)} ;;
  "api "*) echo ${quote(fixture.packer ?? PACKER)} ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
echo "gh $*" >> ${quote(log)}`,
    git: `if [ "$1" = init ]; then mkdir -p "$3/templates/npm"
  cp ${quote(path.join(dir, "recorder.mjs"))} "$3/templates/npm/pack.mjs"
  cp ${quote(path.join(dir, "recorder.mjs"))} "$3/templates/npm/await-registry.mjs"; fi
echo "git $*" >> ${quote(log)}`,
    npm: `[ "$1 $2 $3" = "view agent-yes dist-tags.latest" ] || exit 9
echo ${quote(fixture.latest ?? "1.0.0")}`,
    node: `exec ${quote(process.execPath)} "$@"`,
  };
  for (const [name, body] of Object.entries(fakes))
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const output = path.join(dir, "github-output");
  const result = spawnSync("/bin/bash", [script, ...args], {
    cwd: work,
    env: {
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: dir,
      GITHUB_REPOSITORY: "snomiao/agent-yes",
      GITHUB_OUTPUT: output,
      GITHUB_SHA: fixture.runSha ?? SHA,
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n") : [];
  const packer = lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const outputs = existsSync(output) ? await readFile(output, "utf8") : "";
  return { result, packer, outputs, lines, work };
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
