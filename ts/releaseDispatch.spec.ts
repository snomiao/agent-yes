import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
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
type Step = { name?: string; run?: string; env?: Record<string, unknown> };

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
    expect(job.outputs).toMatchObject({
      version: expect.any(String),
      native_run: expect.any(String),
      published: "${{ steps.publish.outputs.published }}",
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
