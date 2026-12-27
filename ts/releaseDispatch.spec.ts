import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  newestStable,
  readLatest,
  readPackument,
  settleLatest,
} from "../.github/scripts/settle-latest.mjs";

// release.yml starts on a push, and by hand on a dispatch. A push must release
// as it did before the dispatch existed, and a dispatch must reach a job that
// can publish only through the input that job is for. No check of a pull
// request runs this workflow, so a wrong `if` shows at the next push to main,
// as a release that does not happen. These tests are what stands before that.
type Job = { if?: unknown; permissions?: unknown; steps?: unknown[] };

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

  it("publishes claude-yes from no job: the stable job retire retires it, the betas leave it", async () => {
    const { jobs } = await workflow();
    for (const [name, job] of Object.entries<Job>(jobs)) {
      const steps = (job.steps ?? []) as Step[];
      for (const step of steps)
        expect(String(step.run ?? ""), `a step of ${name}`).not.toContain("name=claude-yes");
      if (name !== "retire")
        expect(JSON.stringify(job), `the job ${name}`).not.toContain("retire-claude-yes");
    }
    expect(JSON.stringify(jobs["publish-beta"])).not.toContain("claude-yes");
  });

  it("gates every job that can publish on a push or on its own input", async () => {
    const document = await workflow();
    const publishers = Object.entries<Job>(document.jobs).filter(([, job]) =>
      holdsIdToken(job.permissions ?? document.permissions),
    );
    // The jobs that publish today are found, so the loop below is not empty.
    expect(publishers.map(([name]) => name)).toEqual(
      expect.arrayContaining([
        "release",
        "publish",
        "retire",
        "publish-beta",
        "publish-native-beta",
      ]),
    );
    const gates = ["github.event_name == 'push'", "inputs.native_beta", "inputs.publish_tag"];
    // A job after publish is gated by publish's own gate, and runs only when
    // publish published.
    const followsPublish = (job: Job & { needs?: unknown }) =>
      job.needs === "publish" &&
      String(job.if ?? "").includes("needs.publish.outputs.published == 'true'");
    for (const [name, job] of publishers)
      expect(
        gates.some((gate) => String(job.if ?? "").includes(gate)) || followsPublish(job),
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
  if?: string;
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

async function verifyBeta(
  fixture: { packer?: string; smokeFailures?: number } = {},
  name = "verify-beta",
) {
  const job = (await workflow()).jobs[name];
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

describe.skipIf(process.platform === "win32").each(["verify-beta", "verify"])(
  "%s, run against fakes",
  (name) => {
    it("downloads the run's npm-dist, fetches its packer, waits for the registry and smokes the real registry", async () => {
      const { results, calls, env } = await verifyBeta({}, name);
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
      const late = await verifyBeta({ smokeFailures: 4 }, name);
      expect(late.results.at(-1)!.status).toBe(0);
      expect(
        nodeCalls(late.calls).filter(([script]) => script!.endsWith("smoke.mjs")),
      ).toHaveLength(5);
      expect(late.calls.filter((call) => call.startsWith("sleep"))).toEqual(
        Array(4).fill("sleep 20"),
      );

      const never = await verifyBeta({ smokeFailures: 5 }, name);
      expect(never.results.at(-1)!.status).not.toBe(0);
      expect(
        nodeCalls(never.calls).filter(([script]) => script!.endsWith("smoke.mjs")),
      ).toHaveLength(5);
    });

    it("stops before fetching anything when the run names no single packer commit", async () => {
      for (const packer of ["", `${PACKER}\n${"c".repeat(40)}`, "releases/v1"]) {
        const { results, calls } = await verifyBeta({ packer }, name);
        expect(results).toHaveLength(2);
        expect(results[1]!.status).not.toBe(0);
        expect(results[1]!.stderr).toContain("names no single rust-npm-build.yml commit");
        expect(calls.some((call) => call.startsWith("git"))).toBe(false);
      }
    });
  },
);

// The stable channel (jobs release, publish and verify). The job release tags
// and builds; publish publishes what the build of the tag packed, after a push
// and on the dispatch publish_tag that finishes a tagged release. Nothing runs
// these jobs before the merge that makes the first native stable release, so
// what can be read from the file is pinned here.
const joined = (run: unknown) => String(run ?? "").replaceAll("\\\n", " ");

describe("the stable release", () => {
  it("tags, builds the tag with npm, and leaves publishing to the job publish", async () => {
    const job = (await workflow()).jobs.release;
    const steps = job.steps as Step[];
    expect(job["timeout-minutes"]).toBe(120);
    expect(job.outputs).toEqual({
      tag: "${{ steps.get_tag.outputs.tag }}",
      sha: "${{ steps.get_tag.outputs.sha }}",
      native_run: "${{ steps.trigger_rust.outputs.run_id }}",
    });
    const [before, release, tag] = ["before", undefined, "get_tag"].map((id) =>
      steps.findIndex((step) => (id ? step.id === id : step.run === "bunx semantic-release")),
    );
    expect([before! + 1, release]).toEqual([release, tag! - 1]);
    expect(steps[before!]!.run).toBe('echo "sha=$(git rev-parse HEAD)" >> $GITHUB_OUTPUT');
    expect(steps[tag!]!.env).toEqual({ BEFORE: "${{ steps.before.outputs.sha }}" });
    const trigger = steps.find((step) => step.id === "trigger_rust");
    const dispatch = joined(trigger?.run)
      .split("\n")
      .filter((line) => line.includes("gh workflow run rust-build.yml"));
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toContain("--ref ${{ steps.get_tag.outputs.tag }}");
    expect(dispatch[0]).toContain("--field npm=true");
    expect(dispatch[0]).toContain("--field upload_release=true");
    expect(trigger?.run).toContain('echo "run_id=$RUN_ID" >> $GITHUB_OUTPUT');
    for (const step of steps) {
      expect(String(step.run ?? "")).not.toContain("npm publish");
      expect(String(step.run ?? "")).not.toContain("publish-packed.sh");
      expect(String(step.run ?? "")).not.toContain("docker-release.yml");
    }
  });

  // A run that waited for the first one, and starts on its release commit, built
  // that tag a second time, and its archives took the place of the first ones.
  it.skipIf(process.platform === "win32")(
    "takes the tag that this run made, or that a further attempt finishes",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ay-get-tag-"));
      dirs.push(dir);
      const sh = (script: string, env: Record<string, string> = {}) => {
        const result = spawnSync("/bin/bash", ["-e", "-c", script], {
          cwd: dir,
          env: { PATH: process.env.PATH!, HOME: dir, GITHUB_OUTPUT: "output", ...env },
          encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const step = ((await workflow()).jobs.release.steps as Step[]).find(
        (step) => step.id === "get_tag",
      )!;
      const commit = (version: string, ...tags: string[]) =>
        sh(`echo '{"version":"${version}"}' > package.json; git add package.json
git -c user.name=a -c user.email=a@example.com commit -qm "${version}" --allow-empty
for tag in ${tags.join(" ")}; do git tag "$tag"; done; git rev-parse HEAD`);
      const taken = (BEFORE: string, GITHUB_RUN_ATTEMPT = "1") => {
        sh("rm -f output");
        sh(step.run!, { BEFORE, GITHUB_RUN_ATTEMPT });
        return sh("cat output").split("\n");
      };

      sh("git init -q");
      const push = commit("1.2.2", "v1.2.2-beta.7.1");
      const release = commit("1.2.3", "v1.2.3");
      expect(taken(push)).toEqual(["tag=v1.2.3", `sha=${release}`]);
      expect(taken(release)).toEqual(["tag=", `sha=${release}`]);
      expect(taken(release, "2")).toEqual(["tag=v1.2.3", `sha=${release}`]);
      // No release: the nearest tag, or a beta's on this commit, is not one.
      const docs = commit("1.2.3", "v1.2.3-beta.8.1");
      for (const attempt of ["1", "2"])
        expect(taken(docs, attempt)).toEqual(["tag=", `sha=${docs}`]);
    },
  );

  it("publishes only in a run of the tag, dispatched on it with publish_tag", async () => {
    // npm provenance names the run's commit (github.sha). The run of a push is
    // at the push's commit, not at the release commit semantic-release tagged:
    // 1.326.0 named 2a5b5e8, two commits before its tag 3db45cc.
    const job = (await workflow()).jobs.publish;
    expect(job.needs).toBeUndefined();
    // A dispatch on another ref runs the job, whose first step fails and
    // says how to dispatch it (tested against fakes below).
    expect(job.if).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.publish_tag != '' && vars.HOLD_PROD != '1'",
    );
    const first = (job.steps as Step[])[0]!;
    expect(first.id).toBe("tag");
    expect(first.run).toContain('if [[ $GITHUB_REF != "refs/tags/$TAG" ]]; then');
    expect(job.permissions).toEqual({ contents: "read", actions: "write", "id-token": "write" });
    expect(job.outputs).toEqual({
      tag: "${{ steps.tag.outputs.tag }}",
      version: "${{ steps.tag.outputs.version }}",
      native_run: "${{ steps.run.outputs.run_id }}",
      published: "${{ steps.publish.outputs.published }}",
    });
    // The checkout is the run's commit, the tag's: the scripts and the final
    // claude-yes compatibility release are those of the release, not of main.
    const checkout = (job.steps as { uses?: string; with?: Record<string, unknown> }[]).find(
      (step) => String(step.uses).startsWith("actions/checkout"),
    );
    expect(checkout?.with?.ref).toBe("${{ github.sha }}");
    // The packed run is found by the run's own commit, never by the tag's
    // commit as the API reads it, nor handed over by another run.
    const packed = stepWith(job.steps, 'WANT="Build Rust Binaries $TAG"');
    expect(packed.run).toContain("SHA=$GITHUB_SHA");
    expect(packed.run).not.toContain("/commits/");
    expect(JSON.stringify(job)).not.toContain("needs.release");
  });

  it("after a push, publishes from a run of the tag and waits for it", async () => {
    const { jobs } = await workflow();
    const job = jobs["publish-on-tag"];
    expect(job.needs).toBe("release");
    expect(job.if).toBe(
      "${{ vars.HOLD_PROD != '1' && github.event_name == 'push' && needs.release.outputs.tag != '' }}",
    );
    // It publishes nothing itself.
    expect(job.permissions).toEqual({ contents: "read", actions: "write" });
    expect(job["timeout-minutes"]).toBe(240);
    const step = stepWith(job.steps, "gh workflow run release.yml");
    expect(step.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      TAG: "${{ needs.release.outputs.tag }}",
      SHA: "${{ needs.release.outputs.sha }}",
    });
    expect(lines(step.run)).toContain(
      'gh workflow run release.yml --repo "$GITHUB_REPOSITORY" --ref "$TAG" -f publish_tag="$TAG"',
    );
    // The job publish is the only publisher of the stable release.
    const guarded = Object.entries<Job>(jobs).filter(([, other]) =>
      JSON.stringify(other).includes("--guard-latest"),
    );
    expect(guarded.map(([name]) => name)).toEqual(["publish"]);
  });

  it("publishes through publish-packed.sh with the guard, then the Docker image, and never claude-yes", async () => {
    const job = (await workflow()).jobs.publish;
    const steps = job.steps as (Step & { if?: string })[];
    const publish = stepWith(steps, "publish-packed.sh");
    expect(publish.id).toBe("publish");
    const calls = String(publish.run)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("publish-packed.sh"));
    expect(calls).toEqual([
      'bash .github/scripts/publish-packed.sh --run "$RUN_ID" --version "$VERSION" --sha "$SHA"',
      'bash .github/scripts/publish-packed.sh --run "$RUN_ID" --version "$VERSION" --sha "$SHA" --guard-latest',
    ]);
    // A prerelease (a tag with a -) goes without the guard, a stable one with it.
    expect(publish.run).toContain("if [[ $TAG == *-* ]]; then");
    expect(publish.env).toMatchObject({
      RUN_ID: "${{ steps.run.outputs.run_id }}",
      SHA: "${{ steps.run.outputs.sha }}",
      VERSION: "${{ steps.tag.outputs.version }}",
      NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}",
    });
    // claude-yes is retired by the job retire, never by this job.
    expect(JSON.stringify(job)).not.toContain("retire-claude-yes");
    for (const step of steps) {
      expect(String(step.run ?? "")).not.toContain("npm publish");
      expect(String(step.run ?? "")).not.toContain("name=claude-yes");
    }
    expect(job["timeout-minutes"]).toBe(120);
    // The Docker image follows the publish of the package users install, and
    // nothing but that and a stable tag decides it.
    const docker = stepWith(steps, "docker-release.yml");
    // !cancelled(): a version on npm gets its image even when the publish
    // step failed afterwards (its wait until npm lists it timed out).
    expect(docker.if).toBe(
      "${{ !cancelled() && steps.publish.outputs.published == 'true' && !contains(steps.tag.outputs.tag, '-') }}",
    );
    expect(steps.indexOf(docker)).toBeGreaterThan(steps.indexOf(publish));
    for (const step of steps) expect(String(step.run ?? "")).not.toContain("--dry-run");
    // A release the guard stopped is said in the run's summary, not silently.
    const superseded = stepWith(steps, "GITHUB_STEP_SUMMARY");
    expect(superseded.if).toBe("steps.publish.outputs.superseded == 'true'");
    expect(steps.indexOf(superseded)).toBeGreaterThan(steps.indexOf(publish));
  });

  it("holds both paths to latest while HOLD_PROD=1, and says so", async () => {
    // HOLD_PROD=1 is the operator's stop of the stable release (rollback,
    // step 1). The job release honours it on a push; the job publish must
    // honour it too, or the dispatch publish_tag would still publish.
    const { jobs } = await workflow();
    for (const name of ["release", "publish-on-tag", "publish"])
      expect(String(jobs[name].if), name).toContain("vars.HOLD_PROD != '1'");
    // A skipped job is only grey: the job held writes a notice on the same
    // two paths, and can publish nothing.
    const held = jobs.held as Job & { needs?: unknown; steps: { run?: string }[] };
    expect(String(held.if).replace(/\s+/g, " ").trim()).toBe(
      "${{ vars.HOLD_PROD == '1' && ( github.event_name == 'push' || " +
        "(github.event_name == 'workflow_dispatch' && inputs.publish_tag != '')) }}",
    );
    expect(held.needs).toBeUndefined();
    expect(held.permissions).toEqual({});
    const run = held.steps.map((step) => String(step.run ?? "")).join("\n");
    expect(run).toContain("::notice title=Stable release held::");
    expect(run).toContain("gh variable delete HOLD_PROD");
  });

  it("runs every job after publish also when publish failed after it published", async () => {
    // A job that follows publish with the implicit success() would be skipped
    // when a step after the publish failed (the Docker dispatch).
    const { jobs } = await workflow();
    const after = Object.entries(jobs as Record<string, Job & { needs?: unknown }>).filter(
      ([, job]) => ([] as unknown[]).concat(job.needs ?? []).includes("publish"),
    );
    expect(after.map(([name]) => name)).toEqual(["settle-latest", "retire", "verify"]);
    for (const [name, job] of after) {
      expect(String(job.if), name).toMatch(
        name === "settle-latest"
          ? /^\$\{\{ always\(\) && needs\.publish\.outputs\.published == 'true'/
          : /^\$\{\{ !cancelled\(\) && needs\.publish\.outputs\.published == 'true'/,
      );
      // Whether publish published, not whether every step after it passed: a
      // failed Docker dispatch skips neither the retirement nor verify.
      expect(String(job.if), name).not.toContain("needs.publish.result");
    }
  });

  it("serializes semantic-release, latest and the retirement, never the publish", async () => {
    // GitHub keeps one pending job per concurrency group: a third run queued
    // behind an active one cancels the pending one. Around the job publish
    // that would leave a tag the job release made off npm. Around each of
    // these three it loses nothing: the run that stays does what the
    // cancelled one would have done. Each has its own group, so that one
    // queued in another's group cannot cancel it, and none cancels an active
    // run.
    const document = await workflow();
    expect(document.concurrency).toBeUndefined();
    const grouped = Object.entries(
      document.jobs as Record<string, { concurrency?: unknown }>,
    ).filter(([, job]) => job.concurrency !== undefined);
    expect(grouped.map(([name]) => name)).toEqual(["release", "settle-latest", "retire"]);
    expect(document.jobs.release.concurrency).toEqual({
      group: "agent-yes-semantic-release-${{ github.ref }}",
      "cancel-in-progress": false,
    });
    expect(document.jobs["settle-latest"].concurrency).toEqual({
      group: "agent-yes-stable-latest",
      "cancel-in-progress": false,
    });
    expect(document.jobs.retire.concurrency).toEqual({
      group: "agent-yes-stable-release",
      "cancel-in-progress": false,
    });
    // The retirement runs only after a publish, on a stable tag, fails softly,
    // and its checkout is the tagged commit.
    const retire = document.jobs.retire;
    expect(retire.needs).toBe("publish");
    expect(retire.if).toBe(
      "${{ !cancelled() && needs.publish.outputs.published == 'true' && !contains(needs.publish.outputs.tag, '-') }}",
    );
    const step = stepWith(retire.steps, "retire-claude-yes.mjs");
    expect(step.name).toBe("Retire the claude-yes package");
    expect((step as { "continue-on-error"?: boolean })["continue-on-error"]).toBe(true);
    const checkout = (retire.steps as { uses?: string; with?: Record<string, unknown> }[]).find(
      (s) => String(s.uses).startsWith("actions/checkout"),
    );
    expect(checkout?.with?.ref).toBe("${{ needs.publish.outputs.tag }}");
  });

  it("releases the branch as it is when the queued semantic-release starts", async () => {
    // A queued run that checked out its push's commit would find the branch
    // ahead (the previous run's version bump) and release nothing.
    const job = (await workflow()).jobs.release;
    const checkout = (job.steps as { uses?: string; with?: Record<string, unknown> }[]).find(
      (step) => String(step.uses).startsWith("actions/checkout"),
    );
    expect(checkout?.with).toMatchObject({ ref: "${{ github.ref }}", "fetch-depth": 0 });
  });

  it("settles latest after every stable publish that went out, with the token", async () => {
    const job = (await workflow()).jobs["settle-latest"];
    expect(job.needs).toBe("publish");
    expect(job.if).toBe(
      "${{ always() && needs.publish.outputs.published == 'true' && !contains(needs.publish.outputs.tag, '-') }}",
    );
    // No id-token: it moves a dist-tag, which trusted publishing cannot.
    expect(job.permissions).toEqual({ contents: "read" });
    const step = stepWith(job.steps, "settle-latest.mjs");
    expect(step.run).toBe("node .github/scripts/settle-latest.mjs");
    expect(step.env).toEqual({ NODE_AUTH_TOKEN: "${{ secrets.NPM_TOKEN }}" });
    // Its proof needs each published version listed before the publish job
    // ends (ts/publishPacked.spec.ts runs that wait).
    const script = await readFile(".github/scripts/publish-packed.sh", "utf8");
    const packer = script.split(/\r?\n/).filter((line) => /^(node|pack) /.test(line));
    expect(packer.at(-1)).toBe(
      'node .rustify/templates/npm/await-registry.mjs --dist npm-dist --registry "$REGISTRY" --only main --timeout 1800',
    );
  });

  it("reads the release's digests in the image build with a token, not anonymously", async () => {
    // Anonymous GitHub API reads from shared runners are rate limited (403),
    // which failed the image build. The token goes in as a build secret.
    const docker = YAML.parse(await readFile(".github/workflows/docker-release.yml", "utf8"));
    const build = (docker.jobs["build-and-push"].steps as { uses?: string; with?: any }[]).find(
      (step) => String(step.uses).startsWith("docker/build-push-action"),
    );
    expect(lines(build?.with?.secrets)).toEqual(["github_token=${{ secrets.GITHUB_TOKEN }}"]);
    expect(String(build?.with?.["build-args"])).not.toContain("TOKEN");
    const file = await readFile("docker/Dockerfile.release", "utf8");
    // A Windows checkout has CRLF line ends.
    expect(file.split(/\r?\n/)[0]).toBe("# syntax=docker/dockerfile:1");
    expect(file).toContain("RUN --mount=type=secret,id=github_token,required=false,mode=0444");
    expect(file).toContain("curl -fsSL -H @- ");
    expect(file).not.toMatch(/ARG [A-Z_]*TOKEN/);
  });

  it("builds the tag itself, at the tag and with npm, when no packed run is left", async () => {
    const steps = (await workflow()).jobs.publish.steps as Step[];
    const dispatch = String(stepWith(steps, "gh workflow run rust-build.yml").run)
      .split("\n")
      .filter((line) => line.includes("gh workflow run rust-build.yml"));
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toContain('--ref "$TAG"');
    expect(dispatch[0]).toContain("npm=true");
    expect(dispatch[0]).toContain("upload_release=true");
    expect(stepWith(steps, "wait-native-run.sh").run).toContain("steps.run.outputs.run_id");
  });

  it("verifies the stable release as verify-beta verifies the beta", async () => {
    const { jobs } = await workflow();
    const verify = jobs.verify;
    expect(verify.needs).toBe("publish");
    // Only whether the package users install went out. On the dispatch
    // publish_tag the job release is skipped: without !cancelled() the
    // implicit success() would skip verify with it.
    expect(verify.if).toBe("${{ !cancelled() && needs.publish.outputs.published == 'true' }}");
    expect(verify.permissions).toEqual({ contents: "read", actions: "read" });
    // The same job but for the job it follows: steps, runners and smoke lines.
    const beta = JSON.stringify({ ...jobs["verify-beta"], name: 0, needs: 0, if: 0 });
    expect(JSON.stringify({ ...verify, name: 0, needs: 0, if: 0 })).toBe(
      beta.replaceAll("needs.publish-native-beta.outputs", "needs.publish.outputs"),
    );
  });
});

// The two scripts of the job publish that choose what is published, run as the
// runner runs them against a fake gh whose `-q`/`--jq` filters are applied by
// jq, as gh applies them. Nothing reaches GitHub.
const TAG_SHA = "a".repeat(40);
type FakeRun = { databaseId: number; displayTitle: string; conclusion: string; headSha: string };

async function publishStep(
  text: string,
  env: Record<string, string>,
  fixture: { runs?: FakeRun[]; live?: number[]; appears?: boolean; states?: string[] } = {},
  job = "publish",
) {
  const step = stepWith((await workflow()).jobs[job].steps, text);
  expect(step.shell).toBe("bash");
  expect(step.run).not.toContain("${{");
  const dir = await mkdtemp(path.join(tmpdir(), "ay-publish-"));
  dirs.push(dir);
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  const log = path.join(dir, "calls.log");
  const out = path.join(dir, "output");
  await writeFile(out, "");
  await writeFile(path.join(dir, "runs.json"), JSON.stringify(fixture.runs ?? []));
  await writeFile(
    path.join(dir, "new.json"),
    JSON.stringify(
      fixture.appears === false
        ? []
        : [
            {
              databaseId: 777,
              createdAt: "2999-01-01T00:00:00Z",
              displayTitle: `Build Rust Binaries ${env.TAG}`,
              headBranch: env.TAG,
              headSha: TAG_SHA,
            },
          ],
    ),
  );
  // What `gh run view` answers, one line a call; the last one stays.
  await writeFile(path.join(dir, "states"), (fixture.states ?? []).join("\n") + "\n");
  for (const id of fixture.live ?? [])
    await writeFile(
      path.join(dir, `artifacts-${id}.json`),
      JSON.stringify({ artifacts: [{ name: "npm-dist", expired: false }] }),
    );
  const gh = `printf '%s\\n' "gh $*" >> ${quote(log)}
q=""; prev=""; for a in "$@"; do case "$prev" in -q|--jq) q=$a ;; esac; prev=$a; done
case "$1 $2" in
  "run list") case "$*" in *createdAt*) f=${quote(path.join(dir, "new.json"))} ;; *) f=${quote(path.join(dir, "runs.json"))} ;; esac
    jq -r "$q" "$f" ;;
  "api repos/snomiao/agent-yes/commits/"*) echo ${quote(TAG_SHA)} ;;
  "api repos/snomiao/agent-yes/actions/runs/"*)
    id=\${2#repos/snomiao/agent-yes/actions/runs/}; id=\${id%%/*}
    f=${quote(dir)}/artifacts-$id.json; [ -f "$f" ] || echo '{"artifacts":[]}' > "$f"
    jq -r "$q" "$f" ;;
  "workflow run") ;;
  "run view") f=${quote(path.join(dir, "states"))}; line=$(head -n 1 "$f")
    if [ "$(wc -l < "$f")" -gt 1 ]; then tail -n +2 "$f" > "$f.next" && mv "$f.next" "$f"; fi
    [ "$line" != fail ] || exit 1
    printf '%s\n' "$line" ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac`;
  await writeFile(path.join(bin, "gh"), `#!/bin/bash\n${gh}\n`, { mode: 0o755 });
  await writeFile(path.join(bin, "sleep"), "#!/bin/bash\n", { mode: 0o755 });
  const result = spawnSync(
    "/bin/bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!],
    {
      cwd: dir,
      env: {
        PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
        HOME: dir,
        GITHUB_REPOSITORY: "snomiao/agent-yes",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
        ...env,
      },
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  const outputs = Object.fromEntries(
    (await readFile(out, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  const calls = existsSync(log) ? (await readFile(log, "utf8")).trimEnd().split("\n") : [];
  return { result, outputs, calls };
}

const hasJq = spawnSync("jq", ["--version"]).status === 0;

describe.skipIf(process.platform === "win32" || !hasJq)(
  "the job publish, run against fakes",
  () => {
    it("takes a release tag of main or of the beta branch, in a run of that tag only", async () => {
      for (const [tag, version] of [
        ["v1.321.0", "1.321.0"],
        ["v1.321.0-beta.2", "1.321.0-beta.2"],
      ]) {
        const good = await publishStep("PUBLISH_TAG", {
          GITHUB_REF: `refs/tags/${tag}`,
          PUBLISH_TAG: tag!,
        });
        expect(good.result.status, good.result.stderr).toBe(0);
        expect(good.outputs).toEqual({ tag, version });
      }
      for (const tag of ["", "1.321.0", "v1.321.0-beta.3.1", "v1.321", "v1.321.0 ", "main"]) {
        const bad = await publishStep("PUBLISH_TAG", {
          GITHUB_REF: `refs/tags/${tag}`,
          PUBLISH_TAG: tag,
        });
        expect(bad.result.status, tag).not.toBe(0);
        expect(bad.outputs).toEqual({});
      }
      // A run of another ref: its commit is not the tag's.
      for (const ref of ["refs/heads/main", "refs/tags/V1.321.0", "refs/tags/v1.321.0-beta.2"]) {
        const elsewhere = await publishStep("PUBLISH_TAG", {
          GITHUB_REF: ref,
          PUBLISH_TAG: "v1.321.0",
        });
        expect(elsewhere.result.status, ref).not.toBe(0);
        expect(elsewhere.result.stderr).toContain(
          "dispatch it on the tag: gh workflow run release.yml --ref v1.321.0 -f publish_tag=v1.321.0",
        );
        expect(elsewhere.outputs).toEqual({});
      }
    });

    const run = (id: number, extra: Partial<FakeRun> = {}): FakeRun => ({
      databaseId: id,
      displayTitle: "Build Rust Binaries v1.321.0",
      conclusion: "success",
      headSha: TAG_SHA,
      ...extra,
    });
    const PACKED = 'WANT="Build Rust Binaries $TAG"';
    const dispatchEnv = { TAG: "v1.321.0", GITHUB_SHA: TAG_SHA };

    it("takes no run made from a commit other than its own", async () => {
      // The run's commit is what npm provenance names: a run of the tag made
      // from another commit is not taken, whatever the tag is now.
      const own = "e".repeat(40);
      const { result, outputs, calls } = await publishStep(
        PACKED,
        { ...dispatchEnv, GITHUB_SHA: own },
        { runs: [run(60)], live: [60] },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(outputs).toEqual({ sha: own, run_id: "777", dispatched: "true" });
      expect(calls.some((call) => call.includes("/commits/"))).toBe(false);
    });

    it("takes the newest successful run of its commit whose npm-dist lives", async () => {
      const { result, outputs, calls } = await publishStep(PACKED, dispatchEnv, {
        runs: [
          run(90, { conclusion: "failure" }),
          run(80, { headSha: "d".repeat(40) }),
          run(70, { displayTitle: "Build Rust Binaries v1.320.0" }),
          run(60),
          run(50),
        ],
        live: [90, 80, 70, 50],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(outputs).toEqual({ sha: TAG_SHA, run_id: "50" });
      expect(calls.some((call) => call.startsWith("gh workflow run"))).toBe(false);
      // Dispatched runs only: pull-request runs would push the release's out
      // of the hundred listed.
      const list = calls.filter((call) => call.startsWith("gh run list"));
      expect(list).toHaveLength(1);
      expect(list[0]).toContain("--event workflow_dispatch --limit=100");
    });

    it("builds the tag when no packed run is left, and says it must be waited for", async () => {
      const { result, outputs, calls } = await publishStep(PACKED, dispatchEnv, {
        runs: [run(60)],
        live: [],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(outputs).toEqual({ sha: TAG_SHA, run_id: "777", dispatched: "true" });
      expect(calls).toContain(
        "gh workflow run rust-build.yml --repo snomiao/agent-yes --ref v1.321.0 --field tag=v1.321.0 --field upload_release=true --field npm=true",
      );
    });

    it("fails when the build it started does not appear", async () => {
      const { result, outputs } = await publishStep(PACKED, dispatchEnv, { appears: false });
      expect(result.status).not.toBe(0);
      expect(outputs.run_id).toBeUndefined();
    });

    // The job publish-on-tag, after a push.
    const handOff = (
      fixture: Parameters<typeof publishStep>[2],
      env: Record<string, string> = {},
    ) =>
      publishStep(
        "gh workflow run release.yml",
        { TAG: "v1.321.0", SHA: TAG_SHA, ...env },
        fixture,
        "publish-on-tag",
      );

    it("dispatches the run of the tag, finds it by tag and commit, and ends as it ends", async () => {
      const ok = await handOff({ states: ["queued ", "in_progress ", "completed success"] });
      expect(ok.result.status, ok.result.stderr).toBe(0);
      expect(ok.calls).toContain(
        "gh workflow run release.yml --repo snomiao/agent-yes --ref v1.321.0 -f publish_tag=v1.321.0",
      );
      expect(ok.calls.filter((call) => call.startsWith("gh run view"))).toHaveLength(3);
      expect(ok.result.stdout).toContain("https://github.com/snomiao/agent-yes/actions/runs/777");
      // A read that fails is read again.
      const flaky = await handOff({ states: ["fail", "completed success"] });
      expect(flaky.result.status, flaky.result.stderr).toBe(0);
      for (const conclusion of ["failure", "cancelled"]) {
        const failed = await handOff({ states: ["in_progress ", `completed ${conclusion}`] });
        expect(failed.result.status, conclusion).toBe(1);
        expect(failed.result.stderr).toContain(`The run of v1.321.0 concluded ${conclusion}`);
      }
    });

    it("fails, and says how to finish, when no run of the tag at its commit appears", async () => {
      for (const [fixture, env] of [
        [{ appears: false }, {}],
        // A run of the tag, but not at the commit the job release tagged.
        [{ states: ["completed success"] }, { SHA: "f".repeat(40) }],
      ] as const) {
        const { result, calls } = await handOff(fixture, env as Record<string, string>);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          "Finish it with: gh workflow run release.yml --ref v1.321.0 -f publish_tag=v1.321.0",
        );
        expect(calls.some((call) => call.startsWith("gh run view"))).toBe(false);
      }
    });
  },
);

// .github/scripts/settle-latest.mjs, the job settle-latest: every registry
// call injected.
describe("settling latest on the newest stable version", () => {
  const packument = (latest: string, versions: string[]) => async () => ({ latest, versions });

  it("takes the newest stable version, by number and not by text", () => {
    expect(newestStable(["1.9.0", "1.10.0", "1.11.0-beta.1", "1.2.30", "junk"])).toBe("1.10.0");
    expect(newestStable(["2.0.0-rehearse.1"])).toBeUndefined();
  });

  it("moves latest up when an older publish took it back", async () => {
    const calls: string[][] = [];
    const result = await settleLatest({
      read: packument("1.321.2", ["1.321.1", "1.321.2", "1.321.3", "1.322.0-beta.4"]),
      reread: async () => "1.321.2",
      run: (args: string[]) => void calls.push(args),
      log: () => {},
    });
    expect(calls).toEqual([["dist-tag", "add", "agent-yes@1.321.3", "latest"]]);
    expect(result).toEqual({ moved: true, latest: "1.321.3" });
  });

  it("writes nothing when latest is the newest, and never moves it down", async () => {
    for (const versions of [
      ["1.321.1", "1.321.2"],
      ["1.321.1"], // a lagging read that misses latest's own version
    ]) {
      const calls: string[][] = [];
      const result = await settleLatest({
        read: packument("1.321.2", versions),
        reread: async () => {
          throw new Error("no second read when nothing is to settle");
        },
        run: (args: string[]) => void calls.push(args),
        log: () => {},
      });
      expect(calls).toEqual([]);
      expect(result).toEqual({ moved: false, latest: "1.321.2" });
    }
  });

  it("reads latest again before the write, and never moves it down on a stale read", async () => {
    // The first read is stale: latest has moved since, past the newest version
    // that read listed (a newer publish) or onto it (another settle-latest).
    for (const [current, expected] of [
      ["1.321.4", { moved: false, latest: "1.321.4" }], // moved up meanwhile: no write
      ["1.321.3", { moved: false, latest: "1.321.3" }], // already settled by another run
    ] as const) {
      const calls: string[][] = [];
      const order: string[] = [];
      const result = await settleLatest({
        read: async () => (
          order.push("read"),
          { latest: "1.321.2", versions: ["1.321.2", "1.321.3"] }
        ),
        reread: async () => (order.push("reread"), current),
        run: (args: string[]) => void calls.push(args),
        log: () => {},
      });
      expect(order).toEqual(["read", "reread"]);
      expect(calls).toEqual([]);
      expect(result).toEqual(expected);
    }
    // Still older on the second read: the write goes to the newest listed.
    const calls: string[][] = [];
    const order: string[] = [];
    const result = await settleLatest({
      read: async () => (
        order.push("read"),
        { latest: "1.321.2", versions: ["1.321.2", "1.321.10"] }
      ),
      reread: async () => (order.push("reread"), "1.321.1"),
      run: (args: string[]) => void (order.push("write"), calls.push(args)),
      log: () => {},
    });
    expect(order).toEqual(["read", "reread", "write"]);
    expect(calls).toEqual([["dist-tag", "add", "agent-yes@1.321.10", "latest"]]);
    expect(result).toEqual({ moved: true, latest: "1.321.10" });
  });

  it("writes nothing when the second read fails or is not a stable version", async () => {
    for (const reread of [
      async () => {
        throw new Error("agent-yes registry read: HTTP 503");
      },
      async () => "1.321.4-beta.1",
      async () => undefined,
    ]) {
      const calls: string[][] = [];
      await expect(
        settleLatest({
          read: packument("1.321.2", ["1.321.2", "1.321.3"]),
          reread: reread as () => Promise<string>,
          run: (args: string[]) => void calls.push(args),
          log: () => {},
        }),
      ).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });

  it("names NPM_TOKEN and the command by hand when the token cannot move the tag", async () => {
    await expect(
      settleLatest({
        read: packument("1.0.0", ["1.0.0", "1.0.1"]),
        reread: async () => "1.0.0",
        run: () => {
          throw Object.assign(new Error("npm dist-tag failed"), { stderr: "npm error code E403" });
        },
        log: () => {},
      }),
    ).rejects.toThrow(/E403[\s\S]*NPM_TOKEN[\s\S]*npm dist-tag add agent-yes@1\.0\.1 latest/);
  });

  it("reads the packument uncached, and fails closed on an unexpected answer", async () => {
    const urls: string[] = [];
    const doc = await readPackument({
      fetch: async (url: string) => {
        urls.push(url);
        return Response.json({
          "dist-tags": { latest: "1.2.3" },
          versions: { "1.2.3": {}, "1.2.4": {} },
        });
      },
    });
    expect(doc).toEqual({ latest: "1.2.3", versions: ["1.2.3", "1.2.4"] });
    expect(urls[0]).toMatch(/^https:\/\/registry\.npmjs\.org\/agent-yes\?settle-latest=\d+-\d+$/);
    // The second read, directly before the write, is uncached and a new URL.
    const seen: { url: string; cache?: string }[] = [];
    const latest = await readLatest({
      fetch: async (url: string, options: RequestInit) => {
        seen.push({ url, cache: options?.cache });
        return Response.json({ "dist-tags": { latest: "1.2.4" }, versions: { "1.2.4": {} } });
      },
    });
    expect(latest).toBe("1.2.4");
    expect(seen[0].cache).toBe("no-store");
    expect(seen[0].url).not.toBe(urls[0]);
    for (const [status, body] of [
      [500, {}],
      [200, {}],
      [200, { "dist-tags": { latest: "1.2.3-beta.1" }, versions: {} }],
      [200, { "dist-tags": { latest: "1.2.3" } }],
    ] as const)
      await expect(
        readPackument({ fetch: async () => Response.json(body, { status }) }),
      ).rejects.toThrow();
  });
});
