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
