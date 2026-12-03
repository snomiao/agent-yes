import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

const helper = path.resolve(".github/scripts/beta-head-guard.sh");
const source = "a".repeat(40);
const newer = "b".repeat(40);
const homes: string[] = [];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
type Reply = { code?: number; out?: string; err?: string };
async function workflow() {
  return YAML.parse(await readFile(".github/workflows/release.yml", "utf8"));
}
async function control(query: Reply[], release: Reply[] = [], runCreate = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-beta-head-"));
  homes.push(dir);
  const stateFile = path.join(dir, "state.json"),
    output = path.join(dir, "output");
  await writeFile(output, "");
  await writeFile(stateFile, JSON.stringify({ query, release, calls: [], sleeps: [] }));
  const mock = path.join(dir, "mock.cjs");
  await writeFile(
    mock,
    `const fs=require('node:fs');const file=process.env.GH_MOCK_STATE;const state=JSON.parse(fs.readFileSync(file,'utf8'));const args=process.argv.slice(2);if(args[0]==='sleep'){state.sleeps.push(args[1]);fs.writeFileSync(file,JSON.stringify(state));process.exit(0)}state.calls.push(args);const queue=args[0]==='api'?state.query:state.release;const reply=queue.shift();fs.writeFileSync(file,JSON.stringify(state));if(!reply){process.stderr.write('unexpected fake call');process.exit(9)}process.stdout.write(reply.out||'');process.stderr.write(reply.err||'');process.exit(reply.code||0);`,
  );
  for (const command of ["gh", "sleep"])
    await writeFile(
      path.join(dir, command),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)} ${command === "sleep" ? "sleep " : ""}"$@"\n`,
      { mode: 0o755 },
    );
  for (const [name, target] of Object.entries({
    bash: "/bin/bash",
    cat: "/bin/cat",
    grep: "/usr/bin/grep",
    mktemp: "/usr/bin/mktemp",
    rm: "/bin/rm",
  }))
    await symlink(target, path.join(dir, name));
  // No inherited authentication or real gh is reachable by these controls.
  const env = {
    PATH: dir,
    TMPDIR: dir,
    GH_MOCK_STATE: stateFile,
    GITHUB_OUTPUT: output,
    GITHUB_SHA: source,
    TAG: "v0.0.0-beta.1.1",
    VERSION: "0.0.0-beta.1.1",
  };
  const create = (await workflow()).jobs["publish-beta"].steps.find(
    (step: any) => step.name === "Create GitHub prerelease",
  ).run;
  const script = `set -euo pipefail\nbash ${quote(helper)} example/project "$GITHUB_SHA"\n${runCreate ? `if grep -qx 'proceed=true' "$GITHUB_OUTPUT"; then\n${create}\nfi` : ""}`;
  const result = spawnSync("/bin/bash", ["-c", script], { env, encoding: "utf8", timeout: 5000 });
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  expect(state.calls.length).toBeGreaterThan(0);
  return { result, state, output: await readFile(output, "utf8") };
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("beta fresh-main publication guard", () => {
  it("allows a matching exact main head using a read-only query", async () => {
    const { result, state, output } = await control([{ out: source + "\n" }]);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls).toEqual([["api", "repos/example/project/commits/main", "--jq", ".sha"]]);
  });
  it("a superseded run succeeds with notice and skips prerelease writes", async () => {
    const { result, state, output } = await control([{ out: newer }], [], true);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(result.stdout).toContain("::notice::");
    expect(result.stdout).toContain("superseded");
    expect(state.calls).toHaveLength(1);
  });
  it.each([
    "HTTP 403: API rate limit exceeded",
    "HTTP 429: Too Many Requests",
    "HTTP 503: Service Unavailable",
  ])("recovers a transient read error: %s", async (err) => {
    const { result, state, output } = await control([{ code: 1, err }, { out: source }]);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls).toHaveLength(2);
    expect(state.sleeps).toEqual(["30"]);
  });
  it("query exhaustion fails after five attempts without recording a skip", async () => {
    const { result, state, output } = await control(
      Array.from({ length: 5 }, () => ({ code: 1, err: "HTTP 502: Bad Gateway" })),
    );
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
    expect(state.calls).toHaveLength(5);
    expect(state.sleeps).toHaveLength(4);
    expect(result.stdout).not.toContain("superseded");
  });
  it("a generic forbidden query is fatal, not a superseded skip", async () => {
    const { result, state, output } = await control([
      { code: 1, err: "HTTP 403: Resource not accessible by integration" },
    ]);
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
    expect(state.calls).toHaveLength(1);
    expect(state.sleeps).toEqual([]);
  });
  it.each(["", "null", "not-a-sha", source + "extra"])(
    "rejects malformed main responses: %j",
    async (out) => {
      const { result, output } = await control([{ out }]);
      expect(result.status).not.toBe(0);
      expect(output).toBe("");
    },
  );
  it("current head followed by the actual release-create step returning403 stays fatal", async () => {
    const { result, state, output } = await control(
      [{ out: source }],
      [{ code: 1, err: "HTTP 403: Resource not accessible by integration" }],
      true,
    );
    expect(result.status).not.toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls[1].slice(0, 2)).toEqual(["release", "create"]);
    expect(state.calls).toHaveLength(2);
    expect(state.sleeps).toEqual([]);
  });
});

it("guards immediately before the first remote beta write and gates all later steps", async () => {
  const document = await workflow(),
    steps = document.jobs["publish-beta"].steps;
  const guard = steps.findIndex((step: any) => step.id === "beta_head");
  const create = steps.findIndex((step: any) => step.name === "Create GitHub prerelease");
  expect(guard).toBe(create - 1);
  expect(steps[guard - 1].run).toBe("bun run build");
  const later = steps.slice(guard + 1);
  expect(later.map((step: any) => step.name)).toEqual([
    "Create GitHub prerelease",
    "Trigger matching native binary build",
    "Wait for native binaries",
    "Verify prerelease assets",
    "Publish agent-yes@beta",
    "Publish claude-yes@beta alias",
  ]);
  for (const step of later) expect(step.if).toBe("steps.beta_head.outputs.proceed == 'true'");
  expect(document.jobs["publish-beta"].concurrency).toBeUndefined();
});
