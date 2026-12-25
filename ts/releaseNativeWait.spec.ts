import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

const helper = path.resolve(".github/scripts/wait-native-run.sh");
const homes: string[] = [];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
type Reply = { code?: number; out?: string; err?: string };
async function control(watch: Reply[], view: Reply[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-release-wait-"));
  homes.push(dir);
  const stateFile = path.join(dir, "state.json");
  await writeFile(stateFile, JSON.stringify({ watch, view, calls: [], sleeps: [] }));
  const mock = path.join(dir, "mock.cjs");
  await writeFile(
    mock,
    `const fs=require('node:fs');const file=process.env.GH_MOCK_STATE;const state=JSON.parse(fs.readFileSync(file,'utf8'));const args=process.argv.slice(2);if(args[0]==='sleep'){state.sleeps.push(args[1]);fs.writeFileSync(file,JSON.stringify(state));process.exit(0)}const kind=args[1];state.calls.push(args);const reply=state[kind].shift();fs.writeFileSync(file,JSON.stringify(state));if(!reply){process.stderr.write('unexpected mock call');process.exit(9)}process.stdout.write(reply.out||'');process.stderr.write(reply.err||'');process.exit(reply.code||0);`,
  );
  for (const command of ["gh", "sleep"]) {
    await writeFile(
      path.join(dir, command),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)} ${command === "sleep" ? "sleep " : ""}"$@"\n`,
      { mode: 0o755 },
    );
  }
  // No real gh (or credential-bearing environment) is reachable by the helper.
  for (const [name, target] of Object.entries({
    cat: "/bin/cat",
    grep: "/usr/bin/grep",
    mktemp: "/usr/bin/mktemp",
    rm: "/bin/rm",
    node: process.execPath,
  }))
    await symlink(target, path.join(dir, name));
  const env: NodeJS.ProcessEnv = { PATH: dir, TMPDIR: dir, GH_MOCK_STATE: stateFile };
  const result = spawnSync("/bin/bash", [helper, "12345"], {
    env,
    encoding: "utf8",
    // The longest control starts 14 processes in a row: more than 5 s on a busy machine.
    timeout: 25_000,
  });
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  expect(state.calls.length).toBeGreaterThan(0); // Every control exercised the fake CLI.
  return { result, state };
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("CI native-run publication gate", () => {
  it("requires a verified success after watch success and polls every30seconds", async () => {
    const { result, state } = await control([{}], [{ out: "success\n" }]);
    expect(result.status).toBe(0);
    expect(state.calls).toEqual([
      ["run", "watch", "12345", "--exit-status", "--interval", "30"],
      ["run", "view", "12345", "--json", "conclusion", "--jq", ".conclusion"],
    ]);
  });
  it.each([
    "HTTP 403: API rate limit exceeded for installation",
    "gh: API rate limit exceeded for installation (HTTP 403)",
    "HTTP 429: Too Many Requests",
    "HTTP 503: Service Unavailable",
  ])("recovers only transient watch errors: %s", async (err) => {
    const { result, state } = await control(
      [{ code: 1, err }, {}],
      [{ out: "null" }, { out: "success" }],
    );
    expect(result.status).toBe(0);
    expect(state.calls.filter((call: string[]) => call[1] === "watch")).toHaveLength(2);
    expect(state.sleeps).toEqual(["30"]);
  });
  it("bounds watch-error exhaustion at five attempts", async () => {
    const { result, state } = await control(
      Array.from({ length: 5 }, () => ({ code: 1, err: "HTTP 429: Too Many Requests" })),
      Array.from({ length: 5 }, () => ({ out: "null" })),
    );
    expect(result.status).not.toBe(0);
    expect(state.calls.filter((call: string[]) => call[1] === "watch")).toHaveLength(5);
    expect(state.sleeps).toHaveLength(4);
  });
  it.each(["HTTP 403: Resource not accessible by integration", "Native build failed"])(
    "does not retry fatal watch failure: %s",
    async (err) => {
      const { result, state } = await control([{ code: 1, err }], []);
      expect(result.status).not.toBe(0);
      expect(state.calls).toHaveLength(1);
      expect(state.sleeps).toEqual([]);
    },
  );
  it("does not retry a native failure even alongside a transient watch error", async () => {
    const { result, state } = await control(
      [{ code: 1, err: "HTTP 502: Bad Gateway" }],
      [{ out: "failure" }],
    );
    expect(result.status).not.toBe(0);
    expect(state.calls.filter((call: string[]) => call[1] === "watch")).toHaveLength(1);
    expect(state.sleeps).toEqual([]);
  });
  it.each(["HTTP 403: API rate limit exceeded", "HTTP 503: Service Unavailable"])(
    "bounds and recovers transient final-view failures: %s",
    async (err) => {
      const { result, state } = await control([{}], [{ code: 1, err }, { out: "success" }]);
      expect(result.status).toBe(0);
      expect(state.sleeps).toEqual(["30"]);
    },
  );
  it("does not retry generic forbidden final queries", async () => {
    const { result, state } = await control(
      [{}],
      [{ code: 1, err: "HTTP 403: Resource not accessible by integration" }],
    );
    expect(result.status).not.toBe(0);
    expect(state.calls.filter((call: string[]) => call[1] === "view")).toHaveLength(1);
    expect(state.sleeps).toEqual([]);
  });
  it("bounds final-view exhaustion at five attempts", async () => {
    const { result, state } = await control(
      [{}],
      Array.from({ length: 5 }, () => ({ code: 1, err: "HTTP 500: Server Error" })),
    );
    expect(result.status).not.toBe(0);
    expect(state.calls.filter((call: string[]) => call[1] === "view")).toHaveLength(5);
    expect(state.sleeps).toHaveLength(4);
  });
  it.each(["null", "", "failure", "success\nmalformed", '{"conclusion":"success"}'])(
    "refuses a non-success final conclusion: %j",
    async (out) => {
      const { result } = await control([{}], [{ out }]);
      expect(result.status).not.toBe(0);
    },
  );
});

it("both release jobs use the gate and beta builds and verifies its runner before tests", async () => {
  const document = YAML.parse(await readFile(".github/workflows/release.yml", "utf8"));
  const stable = document.jobs.release.steps;
  const beta = document.jobs["publish-beta"].steps;
  for (const steps of [stable, beta])
    expect(steps.some((step: any) => String(step.run).includes("wait-native-run.sh"))).toBe(true);
  const build = beta.findIndex((step: any) => step.run === "cargo build --release");
  const verify = beta.findIndex((step: any) => String(step.run).includes("findRustBinary"));
  const test = beta.findIndex((step: any) => step.run === "bun run test");
  expect(build).toBeGreaterThan(-1);
  expect(verify).toBeGreaterThan(build);
  expect(test).toBeGreaterThan(verify);
});
