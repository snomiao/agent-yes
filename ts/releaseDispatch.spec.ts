import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

// release.yml starts on a push, and by hand on a dispatch. A push must release
// as it did before the dispatch existed, and a dispatch must reach a job that
// can publish only through the input that job is for. No check of a pull
// request runs this workflow, so a wrong `if` shows at the next push to main,
// as a release that does not happen. These tests are what stands before that.
type Job = { if?: unknown; permissions?: unknown };

async function workflow() {
  return YAML.parse(await readFile(".github/workflows/release.yml", "utf8"));
}

// npm's trusted publishing and its provenance need `id-token: write`, so a job
// that holds it is a job that can publish. A job holds it through its own
// `permissions`, through the workflow's when it has none of its own, or through
// the shorthand `write-all`.
function holdsIdToken(permissions: unknown) {
  if (permissions === "write-all") return true;
  if (typeof permissions !== "object" || permissions === null) return false;
  return (permissions as Record<string, unknown>)["id-token"] === "write";
}

describe("release.yml on a push and on a dispatch", () => {
  it("starts on a push to main or beta, and on a dispatch with three typed inputs", async () => {
    const { on } = await workflow();
    expect(on.push).toEqual({ branches: ["main", "beta"] });
    // A bare `inputs.<name>` in an `if` is a switch only for a boolean input:
    // the "false" of a string input is a string that is not empty, so true.
    expect(on.workflow_dispatch.inputs).toMatchObject({
      rehearse: { type: "boolean", default: false },
      native_beta: { type: "boolean", default: false },
      publish_tag: { type: "string", default: "" },
    });
  });

  it("holds the stable release and the per-push beta to a push", async () => {
    const { jobs } = await workflow();
    expect(jobs.release.if).toBe("github.event_name == 'push' && vars.HOLD_PROD != '1'");
    expect(jobs["publish-beta"].if).toBe(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
  });

  it("gates every job that can publish on a push or on its own input", async () => {
    const document = await workflow();
    const publishers = Object.entries<Job>(document.jobs).filter(([, job]) =>
      holdsIdToken(job.permissions ?? document.permissions),
    );
    // The two that publish today are found, so the loop below is not empty.
    expect(publishers.map(([name]) => name)).toEqual(
      expect.arrayContaining(["release", "publish-beta"]),
    );
    const gates = ["github.event_name == 'push'", "inputs.native_beta", "inputs.publish_tag"];
    for (const [name, job] of publishers)
      expect(
        gates.some((gate) => String(job.if ?? "").includes(gate)),
        `the job ${name} can publish: its \`if\` must name a push or its own input`,
      ).toBe(true);
  });

  it("starts the rehearsal for its own input only, without an id-token", async () => {
    const document = await workflow();
    const { rehearse } = document.jobs;
    expect(rehearse.if).toBe("github.event_name == 'workflow_dispatch' && inputs.rehearse");
    expect(holdsIdToken(rehearse.permissions ?? document.permissions)).toBe(false);
  });
});

// The native beta (job publish-native-beta) is dispatched by hand from main
// and is the first publish of the packed package. Nothing runs it before it
// publishes for real, so what can be read from the file is pinned here.
type Step = {
  id?: string;
  name?: string;
  run?: string;
  shell?: string;
  env?: Record<string, unknown>;
};
const stepWith = (steps: Step[], text: string) => {
  const found = steps.filter((step) => String(step.run ?? "").includes(text));
  expect(found, `one step runs ${text}`).toHaveLength(1);
  return found[0]!;
};

const lines = (text: unknown) =>
  String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

describe("the native beta, by dispatch", () => {
  it("publishes through publish-packed.sh, never with npm publish, and not on latest", async () => {
    const job = (await workflow()).jobs["publish-native-beta"];
    expect(job.if).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.native_beta && github.ref == 'refs/heads/main'",
    );
    const runs = (job.steps as Step[]).map((step) => String(step.run ?? ""));
    const publish = runs.filter((run) => run.includes("publish-packed.sh"));
    expect(publish).toHaveLength(1);
    expect(publish[0]).not.toContain("--dry-run");
    // The packer puts the package users install on beta when no guard is asked
    // for; --guard-latest is the stable channel's.
    expect(publish[0]).not.toContain("--guard-latest");
    for (const run of runs) expect(run).not.toContain("npm publish");
    expect(publish[0]!.trim()).toBe(
      'bash .github/scripts/publish-packed.sh --run "$RUN_ID" --version "$VERSION" --sha "$GITHUB_SHA"',
    );
  });

  // An output that names a step id no step has is empty, and an empty
  // `published` skips verify-beta with the run still green.
  it("takes each output from the step that writes it", async () => {
    const job = (await workflow()).jobs["publish-native-beta"];
    const steps = job.steps as Step[];
    expect(job.outputs).toEqual({
      version: "${{ steps.version.outputs.version }}",
      native_run: "${{ steps.rust.outputs.run_id }}",
      published: "${{ steps.publish.outputs.published }}",
    });
    expect(stepWith(steps, "publish-packed.sh").id).toBe("publish");
    expect(stepWith(steps, "gh workflow run rust-build.yml").id).toBe("rust");
    expect(stepWith(steps, "gh workflow run rust-build.yml").run).toContain(
      'echo "run_id=${RUN_ID}" >> "$GITHUB_OUTPUT"',
    );
    const version = steps.find((step) => step.id === "version");
    expect(version?.run).toContain('echo "version=${VERSION}" >> "$GITHUB_OUTPUT"');
    expect(version?.run).toContain('echo "tag=${TAG}" >> "$GITHUB_OUTPUT"');
    const env = stepWith(steps, "publish-packed.sh").env;
    expect(env).toMatchObject({
      RUN_ID: "${{ steps.rust.outputs.run_id }}",
      VERSION: "${{ steps.version.outputs.version }}",
      NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}",
    });
  });

  it("builds at the tag it made, and packs there", async () => {
    const job = (await workflow()).jobs["publish-native-beta"];
    const dispatch = (job.steps as Step[])
      .map((step) => String(step.run ?? ""))
      .flatMap((run) => run.split("\n"))
      .filter((line) => line.includes("gh workflow run rust-build.yml"));
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toContain('--ref "$TAG"');
    expect(dispatch[0]).toContain("npm=true");
    expect(dispatch[0]).toContain("upload_release=true");
  });

  it("verifies the published beta with read permissions only", async () => {
    const job = (await workflow()).jobs["verify-beta"];
    expect(job.needs).toBe("publish-native-beta");
    expect(job.if).toBe("needs.publish-native-beta.outputs.published == 'true'");
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    // The six runners of rustify's rust-npm-verify.yml.
    expect(job.strategy.matrix.os).toEqual([
      "ubuntu-latest",
      "ubuntu-24.04-arm",
      "macos-latest",
      "macos-15-intel",
      "windows-latest",
      "windows-11-arm",
    ]);
    for (const text of ["gh run download", "referenced_workflows"])
      expect(stepWith(job.steps, text).env).toMatchObject({
        RUN_ID: "${{ needs.publish-native-beta.outputs.native_run }}",
      });
    expect(stepWith(job.steps, "smoke.mjs").env).toMatchObject({
      REGISTRY: "https://registry.npmjs.org",
    });
  });

  it("smokes the beta with the lines rust-build.yml smokes the packed package with", async () => {
    const verify = (await workflow()).jobs["verify-beta"];
    const npm = YAML.parse(await readFile(".github/workflows/rust-build.yml", "utf8")).jobs.npm;
    const step = (verify.steps as Step[]).find((s) => String(s.run ?? "").includes("smoke.mjs"));
    expect(step).toBeDefined();
    expect(npm.with.smoke).toBe("ay --version");
    expect(step!.run).toContain('--run "ay --version"');
    expect(lines(step!.env?.EXTRA)).toEqual(lines(npm.with["smoke-extra"]));
    expect(lines(step!.env?.SMOKE_ENV)).toEqual(lines(npm.with["smoke-env"]));
    expect(lines(step!.env?.EXTRA).length).toBeGreaterThan(0);
  });
});

// verify-beta's three scripts, run as the runner runs them (bash -eo pipefail)
// against a fake gh, git, node and sleep that record how they were called.
// Nothing reaches GitHub or a registry.
const RUN = "4242";
const PACKER = "b".repeat(40);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function verifyBeta(fixture: { packer?: string; smokeFailures?: number } = {}) {
  const job = (await workflow()).jobs["verify-beta"];
  const steps = job.steps as Step[];
  const scripts = ["gh run download", "referenced_workflows", "smoke.mjs"].map((text) =>
    stepWith(steps, text),
  );
  const dir = await mkdtemp(path.join(tmpdir(), "ay-verify-beta-"));
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  const work = path.join(dir, "work");
  await Promise.all([mkdir(bin), mkdir(work)]);
  const log = path.join(dir, "calls.log");
  const count = path.join(dir, "smoke-count");
  const fakes: Record<string, string> = {
    gh: `printf '%s\\n' "gh $*" >> ${quote(log)}
case "$1 $2" in
  "run download") mkdir -p npm-dist ;;
  "api "*) echo ${quote(fixture.packer ?? PACKER)} ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac`,
    git: `printf '%s\\n' "git $*" >> ${quote(log)}
if [ "$1" = init ]; then mkdir -p "$3"; fi`,
    // Every argument on its own line, so that a line of the smoke list with
    // spaces in it is seen as one argument.
    node: `{ echo "node"; for a in "$@"; do printf '  %s\\n' "$a"; done; } >> ${quote(log)}
case "$1" in
  *smoke.mjs) n=$(cat ${quote(count)} 2>/dev/null || echo 0); echo $((n + 1)) > ${quote(count)}
    [ "$n" -ge ${fixture.smokeFailures ?? 0} ] ;;
esac`,
    sleep: `printf '%s\\n' "sleep $*" >> ${quote(log)}`,
  };
  for (const [name, body] of Object.entries(fakes))
    await writeFile(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const results = [];
  for (const step of scripts) {
    expect(step.shell).toBe("bash");
    // The scripts are run as they are written: no expression is in them.
    expect(step.run).not.toContain("${{");
    const env = Object.fromEntries(
      Object.entries(step.env ?? {}).filter(([, value]) => !String(value).includes("${{")),
    );
    const result = spawnSync(
      "/bin/bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!],
      {
        cwd: work,
        env: {
          PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
          HOME: dir,
          GITHUB_REPOSITORY: "snomiao/agent-yes",
          RUN_ID: RUN,
          ...env,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    results.push(result);
    if (result.status !== 0) break;
  }
  const calls = existsSync(log) ? (await readFile(log, "utf8")).trimEnd().split("\n") : [];
  return { results, calls, env: scripts[2]!.env! };
}

// The arguments of every call of `node <script>`, in order.
function nodeCalls(calls: string[]) {
  const out: string[][] = [];
  for (const line of calls)
    if (line === "node") out.push([]);
    else if (line.startsWith("  ") && out.length) out.at(-1)!.push(line.slice(2));
  return out;
}

describe.skipIf(process.platform === "win32")("verify-beta, run against fakes", () => {
  it("downloads the run's npm-dist, fetches its packer, waits for the registry and smokes the real registry", async () => {
    const { results, calls, env } = await verifyBeta();
    for (const result of results) expect(result.status, result.stderr).toBe(0);
    expect(results).toHaveLength(3);
    expect(calls).toContain(
      `gh run download ${RUN} --repo snomiao/agent-yes --name npm-dist --dir npm-dist`,
    );
    expect(calls.find((call) => call.startsWith("gh api"))).toBe(
      `gh api repos/snomiao/agent-yes/actions/runs/${RUN} --jq .referenced_workflows[] | select(.path | test("rust-npm-build")) | .sha`,
    );
    expect(calls).toContain(
      `git -C .rustify fetch -q --depth 1 https://github.com/snomiao/rustify ${PACKER}`,
    );
    const registry = "https://registry.npmjs.org";
    const split = (text: unknown) => String(text).split("\n").filter(Boolean);
    expect(nodeCalls(calls)).toEqual([
      [".rustify/templates/npm/await-registry.mjs", "--dist", "npm-dist", "--registry", registry],
      [
        ".rustify/templates/npm/smoke.mjs",
        "--dist",
        "npm-dist",
        "--run",
        "ay --version",
        "--registry",
        registry,
        ...split(env.EXTRA).flatMap((line) => ["--also", line]),
        ...split(env.SMOKE_ENV).flatMap((line) => ["--env", line]),
      ],
    ]);
    expect(calls.filter((call) => call.startsWith("sleep"))).toEqual([]);
  });

  it("tries the smoke five times, 20 s apart, and fails when the fifth fails", async () => {
    const late = await verifyBeta({ smokeFailures: 4 });
    expect(late.results.at(-1)!.status).toBe(0);
    expect(nodeCalls(late.calls).filter(([script]) => script!.endsWith("smoke.mjs"))).toHaveLength(
      5,
    );
    expect(late.calls.filter((call) => call.startsWith("sleep"))).toEqual(
      Array(4).fill("sleep 20"),
    );

    const never = await verifyBeta({ smokeFailures: 5 });
    expect(never.results.at(-1)!.status).not.toBe(0);
    expect(nodeCalls(never.calls).filter(([script]) => script!.endsWith("smoke.mjs"))).toHaveLength(
      5,
    );
  });

  it("stops before fetching anything when the run names no single packer commit", async () => {
    for (const packer of ["", `${PACKER}\n${"c".repeat(40)}`, "releases/v1"]) {
      const { results, calls } = await verifyBeta({ packer });
      expect(results).toHaveLength(2);
      expect(results[1]!.status).not.toBe(0);
      expect(results[1]!.stderr).toContain("names no single rust-npm-build.yml commit");
      expect(calls.some((call) => call.startsWith("git"))).toBe(false);
    }
  });
});
