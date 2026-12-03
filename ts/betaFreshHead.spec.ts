import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

const helper = path.resolve(".github/scripts/beta-head-guard.sh");
const reader = path.resolve(".github/scripts/gh-read.mjs");
const source = "a".repeat(40),
  head = "b".repeat(40);
const releaseMessage = "chore(release): 1.319.0 [skip ci]";
const homes: string[] = [];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
type Reply = { code?: number; out?: string; err?: string; hang?: boolean };
type Scenario = { pin?: Reply[]; compare?: Reply[]; content?: Reply[]; release?: Reply[] };
type File = { filename: string; previous_filename?: string };
const comparison = (
  messages: string[] = [],
  files: (string | File)[] = [],
  extra: Record<string, unknown> = {},
  headers = "",
) =>
  `HTTP/2.0 200 OK\r\n${headers}\r\n${JSON.stringify({ status: messages.length ? "ahead" : "identical", base_commit: { sha: source }, merge_base_commit: { sha: source }, total_commits: messages.length, ahead_by: messages.length, behind_by: 0, commits: messages.map((message, index) => ({ sha: index === messages.length - 1 ? head : "c" + index.toString(16).padStart(39, "0"), commit: { message } })), files: files.map((file) => (typeof file === "string" ? { filename: file } : file)), ...extra })}`;
const pkg = (version = "1.318.1", extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: "example",
    version,
    scripts: { test: "echo test" },
    bin: { example: "bin/example" },
    dependencies: { example: "1.0.0" },
    ...extra,
  });
const cargo = (version = "1.318.1") =>
  `[package]\nname = "example"\nversion = "${version}"\nedition = "2021"\n\n[dependencies]\nexample = "1.0"\n`;
const content = (filename: string, text: string) => ({
  out: JSON.stringify({
    type: "file",
    path: filename,
    encoding: "base64",
    size: Buffer.byteLength(text),
    content: Buffer.from(text).toString("base64"),
  }),
});
const releaseScenario = (
  afterPackage = pkg("1.319.0"),
  afterCargo = cargo("1.319.0"),
): Scenario => ({
  pin: [{ out: head }],
  compare: [{ out: comparison([releaseMessage], ["package.json", "rs/Cargo.toml"]) }],
  content: [
    content("package.json", pkg()),
    content("rs/Cargo.toml", cargo()),
    content("package.json", afterPackage),
    content("rs/Cargo.toml", afterCargo),
  ],
});
async function workflow() {
  return YAML.parse(await readFile(".github/workflows/release.yml", "utf8"));
}
async function control(scenario: Scenario = {}, runCreate = false, readOnly = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-beta-head-"));
  homes.push(dir);
  const stateFile = path.join(dir, "state.json"),
    output = path.join(dir, "output"),
    trace = path.join(dir, "read-trace");
  await writeFile(output, "");
  await writeFile(trace, "");
  await writeFile(
    stateFile,
    JSON.stringify({
      pin: [{ out: source }],
      compare: [{ out: comparison() }],
      content: [],
      release: [],
      ...scenario,
      calls: [],
      sleeps: [],
    }),
  );
  const mock = path.join(dir, "mock.cjs");
  await writeFile(
    mock,
    `const fs=require('node:fs');const file=process.env.GH_MOCK_STATE;const s=JSON.parse(fs.readFileSync(file,'utf8'));const a=process.argv.slice(2);if(a[0]==='sleep'){s.sleeps.push(a[1]);fs.writeFileSync(file,JSON.stringify(s));process.exit(0)}s.calls.push(a);const kind=a[0]!=='api'?'release':a[1].includes('/contents/')?'content':a[1].includes('/compare/')?'compare':'pin';const r=s[kind].shift();fs.writeFileSync(file,JSON.stringify(s));if(!r){process.stderr.write('unexpected fake call');process.exit(9)}if(r.hang){setTimeout(()=>{},60000)}else{process.stderr.write(r.err||'');process.stdout.write(r.out||'',()=>process.exit(r.code||0))}`,
  );
  for (const command of ["gh", "sleep"])
    await writeFile(
      path.join(dir, command),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)} ${command === "sleep" ? "sleep " : ""}"$@"\n`,
      { mode: 0o755 },
    );
  if (readOnly) {
    // Avoid counting a second Node startup against the 1s read deadline.
    // This fake request also self-terminates if the timeout implementation regresses.
    await writeFile(
      path.join(dir, "gh"),
      `#!/bin/bash\nprintf '%s\\n' 'synthetic-read' >> "$GH_MOCK_TRACE"\nwhile ((SECONDS < 4)); do :; done\nexit 9\n`,
      { mode: 0o755 },
    );
  }
  for (const [name, target] of Object.entries({
    bash: "/bin/bash",
    node: process.execPath,
    cat: "/bin/cat",
    grep: "/usr/bin/grep",
    mktemp: "/usr/bin/mktemp",
    rm: "/bin/rm",
  }))
    await symlink(target, path.join(dir, name));
  const env = {
    PATH: dir,
    TMPDIR: dir,
    GH_MOCK_STATE: stateFile,
    GH_MOCK_TRACE: trace,
    GITHUB_OUTPUT: output,
    GITHUB_SHA: source,
    TAG: "v0.0.0-beta.1.1",
    VERSION: "0.0.0-beta.1.1",
  };
  const create = (await workflow()).jobs["publish-beta"].steps.find(
    (step: any) => step.name === "Create GitHub prerelease",
  ).run;
  const script = readOnly
    ? `node -e ${quote(`import {readGh} from ${JSON.stringify(pathToFileURL(reader).href)};try{readGh(['api','synthetic-read'],{timeoutMs:1000})}catch(e){console.error(e.message);process.exit(1)}`)}`
    : `bash ${quote(helper)} example/project "$GITHUB_SHA"\n${runCreate ? `if grep -qx 'proceed=true' "$GITHUB_OUTPUT"; then\n${create}\nfi` : ""}`;
  const result = spawnSync("/bin/bash", ["-c", "set -euo pipefail\n" + script], {
    env,
    encoding: "utf8",
    timeout: readOnly ? 25000 : 10000,
  });
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  if (readOnly)
    state.calls = (await readFile(trace, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((entry) => ["api", entry]);
  expect(state.calls.length).toBeGreaterThan(0);
  return { result, state, output: await readFile(output, "utf8") };
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("beta release-only comparison guard", () => {
  it("allows an identical pinned head after a complete read-only comparison", async () => {
    const { result, state, output } = await control();
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls).toEqual([
      ["api", "repos/example/project/commits/main", "--jq", ".sha"],
      ["api", `repos/example/project/compare/${source}...${source}`, "--include"],
    ]);
  });
  it("allows semantic-release version-only changes with immutable manifest reads", async () => {
    const { result, state, output } = await control({ ...releaseScenario(), release: [{}] }, true);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls[1][1]).toBe(`repos/example/project/compare/${source}...${head}`);
    expect(state.calls.slice(2, 6).map((call: string[]) => call[1])).toEqual([
      `repos/example/project/contents/package.json?ref=${source}`,
      `repos/example/project/contents/rs/Cargo.toml?ref=${source}`,
      `repos/example/project/contents/package.json?ref=${head}`,
      `repos/example/project/contents/rs/Cargo.toml?ref=${head}`,
    ]);
    expect(state.calls[6].slice(0, 2)).toEqual(["release", "create"]);
  });
  it.each([
    { scripts: { test: "execute changed script" } },
    { bin: { example: "bin/changed" } },
    { dependencies: { example: "2.0.0" } },
  ])("does not trust release labels for package scripts/bin/dependency drift", async (extra) => {
    const { result, output } = await control(releaseScenario(pkg("1.319.0", extra)));
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(result.stdout).toContain("Superseded:");
  });
  it("rejects Cargo dependency drift despite release-looking labels", async () => {
    const { result, output } = await control(
      releaseScenario(
        pkg("1.319.0"),
        cargo("1.319.0").replace('example = "1.0"', 'example = "2.0"'),
      ),
    );
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
  });
  it.each(["bin/changed", "CHANGELOG.md", ".github/workflows/release.yml"])(
    "does not allow other aggregate paths: %s",
    async (filename) => {
      const { result, output, state } = await control({
        pin: [{ out: head }],
        compare: [{ out: comparison([releaseMessage], [filename]) }],
      });
      expect(result.status).toBe(0);
      expect(output).toBe("proceed=false\n");
      expect(state.calls).toHaveLength(2);
    },
  );
  it("rejects a workflow renamed into an otherwise allowed manifest path", async () => {
    const scenario = releaseScenario();
    scenario.compare = [
      {
        out: comparison(
          [releaseMessage],
          [{ filename: "package.json", previous_filename: ".github/workflows/release.yml" }],
        ),
      },
    ];
    const { result, output, state } = await control(scenario);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(state.calls).toHaveLength(2);
  });
  it("a mixed feature/release advance skips all remote writes", async () => {
    const { result, output, state } = await control(
      {
        pin: [{ out: head }],
        compare: [{ out: comparison([releaseMessage, "feat: new change"], ["package.json"]) }],
      },
      true,
    );
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(state.calls).toHaveLength(2);
  });
  it.each(["release-pair", "date-skewed-feature"])(
    "skips %s without requiring last-head order",
    async (kind) => {
      const raw = JSON.parse(
        comparison(
          kind === "release-pair"
            ? [releaseMessage, releaseMessage]
            : ["Merge newer feature", "feat: newer change"],
        ).split("\r\n\r\n")[1]!,
      );
      raw.commits[0].sha = head;
      raw.commits[raw.commits.length - 1].sha = "d".repeat(40);
      const { result, output, state } = await control(
        {
          pin: [{ out: head }],
          compare: [{ out: "HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(raw) }],
        },
        true,
      );
      expect(result.status).toBe(0);
      expect(output).toBe("proceed=false\n");
      expect(state.calls).toHaveLength(2);
    },
  );
  it("oversized comparison reports UNKNOWN without publishing", async () => {
    const { result, output, state } = await control(
      { pin: [{ out: head }], compare: [{ out: "x".repeat(17 * 1024 * 1024) }] },
      true,
    );
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(result.stdout).toContain("UNKNOWN:");
    expect(state.calls).toHaveLength(2);
  });
  it.each([false, true])("bounded timeout recovery/exhaustion (exhaust=%s)", (exhaust) => {
    const script = `import {readGh} from ${JSON.stringify(pathToFileURL(reader).href)};
      let reads=0,sleeps=0,published=false;
      const run=(command)=>{if(command==='sleep'){sleeps++;return {status:0}};reads++;return reads===1||${exhaust}?{error:{code:'ETIMEDOUT'}}:{status:0,stdout:'success'}};
      try{const conclusion=readGh(['run','view','synthetic','--json','conclusion'],{run});if(conclusion==='success')published=true}catch(e){if(e.message!=='GitHub read timed out')throw e}
      console.log(JSON.stringify({reads,sleeps,published}));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: {},
      encoding: "utf8",
      timeout: 3000,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      exhaust
        ? { reads: 5, sleeps: 4, published: false }
        : { reads: 2, sleeps: 1, published: true },
    );
  });
  it.each(["behind", "diverged"])("fails unsafe ancestry: %s", async (status) => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [{ out: comparison([releaseMessage], [], { status, behind_by: 1 }) }],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it.each(["base_commit", "merge_base_commit"])("fails a wrong pinned %s", async (field) => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [{ out: comparison([releaseMessage], [], { [field]: { sha: "c".repeat(40) } }) }],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it("fails malformed listed commit SHAs", async () => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [
        {
          out: comparison([releaseMessage], [], {
            commits: [{ sha: "not-a-sha", commit: { message: releaseMessage } }],
          }),
        },
      ],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it("fails when a complete listed tail is not the pinned head", async () => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [
        {
          out: comparison([releaseMessage], [], {
            commits: [{ sha: "c".repeat(40), commit: { message: releaseMessage } }],
          }),
        },
      ],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it("rejects invalid UTF8 instead of normalizing distinct raw manifest bytes", async () => {
    const scenario = releaseScenario();
    const bytes = Buffer.concat([Buffer.from(cargo("1.319.0")), Buffer.from([255])]);
    scenario.content![3] = {
      out: JSON.stringify({
        type: "file",
        path: "rs/Cargo.toml",
        encoding: "base64",
        size: bytes.length,
        content: bytes.toString("base64"),
      }),
    };
    const { result, output } = await control(scenario);
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
  });
  it.each([250, 251])("reports UNKNOWN at commit cap %i", async (count) => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [{ out: comparison(Array.from({ length: count }, () => releaseMessage)) }],
    });
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(result.stdout).toContain("UNKNOWN:");
    expect(result.stdout).not.toContain("Superseded:");
  });
  it.each([300, 301])("reports UNKNOWN at file cap %i", async (count) => {
    const { result, output } = await control({
      pin: [{ out: head }],
      compare: [
        {
          out: comparison(
            [releaseMessage],
            Array.from({ length: count }, (_, i) => `docs/file-${i}`),
          ),
        },
      ],
    });
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=false\n");
    expect(result.stdout).toContain("UNKNOWN:");
  });
  it("reports count mismatch and pagination as UNKNOWN rather than proven supersession", async () => {
    for (const response of [
      comparison([releaseMessage], [], { total_commits: 2, ahead_by: 2 }),
      comparison(
        [releaseMessage],
        [],
        {},
        'Link: <https://api.github.com/repos/example/project/compare/base...head?page=2>; rel="next"\r\n',
      ),
    ]) {
      const { result, output } = await control({
        pin: [{ out: head }],
        compare: [{ out: response }],
      });
      expect(result.status).toBe(0);
      expect(output).toBe("proceed=false\n");
      expect(result.stdout).toContain("UNKNOWN:");
    }
  });
  it.each([
    "gh: API rate limit exceeded for installation (HTTP 403)",
    "HTTP 429: Too Many Requests",
    "HTTP 503: Service Unavailable",
  ])("recovers bounded read errors including real message order: %s", async (err) => {
    const { result, output, state } = await control({ pin: [{ code: 1, err }, { out: source }] });
    expect(result.status).toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.sleeps).toEqual(["30"]);
  });
  it("query exhaustion fails rather than skipping", async () => {
    const { result, output, state } = await control({
      pin: Array.from({ length: 5 }, () => ({ code: 1, err: "HTTP 502: Bad Gateway" })),
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
    expect(state.calls).toHaveLength(5);
    expect(state.sleeps).toHaveLength(4);
  });
  it("generic403 remains fatal", async () => {
    const { result, output, state } = await control({
      pin: [{ code: 1, err: "gh: Resource not accessible by integration (HTTP 403)" }],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
    expect(state.calls).toHaveLength(1);
    expect(state.sleeps).toEqual([]);
  });
  it.each(["size-mismatch", "missing-encoding"])(
    "reports incomplete manifest content as UNKNOWN: %s",
    async (kind) => {
      const scenario = releaseScenario();
      const original = scenario.content?.[2]?.out;
      if (typeof original !== "string") throw new Error("Missing synthetic manifest fixture");
      const value = JSON.parse(original);
      if (kind === "size-mismatch") value.size++;
      else {
        value.encoding = "none";
        delete value.content;
      }
      scenario.content![2] = { out: JSON.stringify(value) };
      const { result, output } = await control(scenario);
      expect(result.status).toBe(0);
      expect(output).toBe("proceed=false\n");
      expect(result.stdout).toContain("UNKNOWN:");
      expect(result.stdout).not.toContain("Superseded:");
    },
  );
  it("manifest query errors fail rather than skipping", async () => {
    const { result, output } = await control({
      ...releaseScenario(),
      content: [{ code: 1, err: "HTTP 403: Resource not accessible by integration" }],
    });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it("a hung read is killed by the explicit unit deadline", async () => {
    const { result, output, state } = await control({ pin: [{ hang: true }] }, false, true);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("GitHub read timed out");
    expect(state.calls).toEqual(Array.from({ length: 5 }, () => ["api", "synthetic-read"]));
    expect(state.sleeps).toEqual(["30", "30", "30", "30"]);
    expect(output).toBe("");
  }, 30000);
  it.each(["", "null", "not-json"])("fails malformed compare data: %j", async (out) => {
    const { result, output } = await control({ compare: [{ out }] });
    expect(result.status).not.toBe(0);
    expect(output).toBe("");
  });
  it("current source followed by release-create403 still fails", async () => {
    const { result, output, state } = await control(
      { release: [{ code: 1, err: "HTTP 403: Resource not accessible by integration" }] },
      true,
    );
    expect(result.status).not.toBe(0);
    expect(output).toBe("proceed=true\n");
    expect(state.calls[2].slice(0, 2)).toEqual(["release", "create"]);
  });
});
it("keeps all six beta write/wait/verify gates together", async () => {
  const document = await workflow(),
    steps = document.jobs["publish-beta"].steps;
  const guard = steps.findIndex((step: any) => step.id === "beta_head"),
    create = steps.findIndex((step: any) => step.name === "Create GitHub prerelease");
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
