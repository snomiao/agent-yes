import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cmdCodexProfiles, matchCodexProfile, selectCodexProfile } from "./codexProfiles.ts";
import { parseCliArgs } from "./parseCliArgs.ts";

const data = {
  selected: "main",
  profiles: [
    {
      kind: "chatgpt" as const,
      alias: "main",
      email: "dev@example.test",
      userId: "one",
      home: "/one",
    },
    {
      kind: "chatgpt" as const,
      alias: "main2",
      email: "dev2@example.test",
      userId: "two",
      home: "/two",
    },
    {
      kind: "chatgpt" as const,
      alias: "studio",
      email: "artist@example.test",
      userId: "three",
      home: "/three",
    },
  ],
};

describe("Codex profile selection", () => {
  it("matches one email or alias, including a unique substring", () => {
    for (const q of ["dev@", "Dev@ex", "DEV@example.test"])
      expect(matchCodexProfile(data, q)?.alias).toBe("main");
    for (const q of ["STU", "studio", "artis"])
      expect(matchCodexProfile(data, q)?.alias).toBe("studio");
    for (const q of ["dev", "main", "@example.test"])
      expect(() => matchCodexProfile(data, q)).toThrow(/Ambiguous/);
    for (const q of [" ", "absent"]) expect(() => matchCodexProfile(data, q)).toThrow();
    expect(matchCodexProfile(data)?.alias).toBe("main");
    expect(matchCodexProfile({ ...data, selected: null })).toBeUndefined();
  });
  it("scopes native and wrapper profiles independently", () => {
    for (const cli of ["codex", "codex-cloud", "--cli=codex"]) {
      const parse = (...args: string[]) => parseCliArgs(["bun", "ay", ...args]);
      expect(parse("--profile=work", cli, "--profile=review", "--", "check")).toMatchObject({
        profile: "work",
        cliArgs: ["--profile=review"],
        prompt: "check",
      });
      expect(parse(cli, "--profile", "review", "exec", "--json")).toMatchObject({
        profile: undefined,
        cliArgs: ["--profile", "review", "exec", "--json"],
      });
      expect(() => parse("--profile=a", "--profile=b", cli)).toThrow(/single/);
      expect(() => parse("--profile=", cli)).toThrow(/nonempty/);
      expect(() => parse("--account=a", cli)).toThrow(/Unknown --account/);
      expect(parse(cli, "--", "--account=literal").prompt).toBe("--account=literal");
    }
  });
  it("keeps an explicit restart prompt apart from a native profile", () => {
    expect(
      parseCliArgs(["bun", "ay", "--cli=codex", "--prompt=hello", "--profile", "review"]),
    ).toMatchObject({
      profile: undefined,
      cliArgs: ["--profile", "review"],
      prompt: "hello",
    });
  });
  it("keeps the profile before the harness and the Cloud environment with Codex", () => {
    const p = parseCliArgs([
      "bun",
      "ay",
      "--profile=dev@",
      "codex-cloud",
      "--env",
      "saved",
      "--",
      "do it",
    ]);
    expect(p).toMatchObject({
      profile: "dev@",
      cli: "codex-cloud",
      cliArgs: ["--env", "saved"],
      prompt: "do it",
    });
    expect(parseCliArgs(["bun", "ay", "codex", "--", "--profile=other"]).profile).toBeUndefined();
    expect(
      parseCliArgs(["bun", "ay", "--profile", "dev2", "codex", "exec", "--json", "test"]),
    ).toMatchObject({ profile: "dev2", cli: "codex" });
  });
});

let dir: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
it.skipIf(process.platform === "win32")(
  "keeps credentials outside the registry and verifies identity at launch",
  async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "ay-profiles-")));
    const file = path.join(dir, "registry", "profiles.json");
    vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
    const fake = path.join(dir, "codex");
    await writeFile(
      fake,
      [
        "#!/usr/bin/env node",
        "const rl=require('node:readline').createInterface({input:process.stdin});",
        "const name=require('node:path').basename(process.env.CODEX_HOME);",
        "const id=process.env.AY_TEST_LOGIN||name;",
        "rl.on('line',l=>{const {id:i,method}=JSON.parse(l);if(!i)return;",
        "const result=method==='account/read'?(id.startsWith('key-')?{account:{type:'apiKey'}}:{account:{type:'chatgpt',email:id+'@example.test'},userId:id}):",
        "method==='account/rateLimits/read'?{rateLimits:{primary:{usedPercent:12,resetsAt:1800000000}}}:{};",
        "console.log(JSON.stringify({id:i,result}));});",
      ].join("\n"),
    );
    await chmod(fake, 0o700);
    const call = async (...args: string[]) => {
      const rows: string[] = [];
      await cmdCodexProfiles(args, (s) => rows.push(s), file);
      return rows.join("\n");
    };
    for (const [id, alias] of [
      ["dev", "first"],
      ["dev2", "other"],
    ] as const) {
      const home = path.join(dir, id);
      await mkdir(home);
      await call("add", alias, "--home", home);
    }
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(await readFile(file, "utf8")).profiles[0]).sort()).toEqual([
      "alias",
      "email",
      "home",
      "kind",
      "userId",
    ]);
    expect(await call("ls", "--json")).not.toContain("@");
    expect(await call("show", "dev@", "--show-email")).toContain("dev@example.test");
    await expect(call("switch", "dev")).rejects.toThrow(/Ambiguous/);
    await expect(call("add", "../bad", "--current")).rejects.toThrow();
    await expect(call("add", "again", "--home", path.join(dir, "dev"))).rejects.toThrow(/already/);
    await call("switch", "dev2");
    expect((await selectCodexProfile("codex-cloud", undefined, "codex", {}, {}, file))?.alias).toBe(
      "other",
    );
    expect((await selectCodexProfile("codex", "fir", undefined, {}, {}, file))?.alias).toBe(
      "first",
    );
    expect(await call("usage", "dev2", "--json")).toContain('"usedPercent":12');
    await call("rename", "other", "backup");
    expect(await call("list")).toContain("* backup");
    for (const alias of ["key-red", "key-blue"]) {
      const home = path.join(dir, alias);
      await mkdir(home);
      await call("add", alias, "--home", home, "--email", "tools@example.test");
    }
    await call("add", "shared", "--from", "red", "--email", "other@example.test");
    await expect(call("show", "tools@")).rejects.toThrow(/Ambiguous/);
    await expect(call("add", "extra", "--from", "backup")).rejects.toThrow(/API-key/);
    await expect(call("show", "red")).rejects.toThrow(/Ambiguous/);
    await expect(
      selectCodexProfile("codex-cloud", "key-red", "codex", {}, {}, file),
    ).rejects.toThrow(/ChatGPT/);
    const red = await selectCodexProfile("codex", "key-red", undefined, {}, {}, file);
    const shared = await selectCodexProfile("codex", "shared", undefined, {}, {}, file);
    expect(red?.kind).toBe("apiKey");
    expect(shared?.home).toBe(red?.home);
    expect(await call("usage", "shared")).toContain("quota unavailable");
    expect(await call("list")).not.toContain("@");
    await call("remove", "key-red");
    expect((await selectCodexProfile("codex", "other@", undefined, {}, {}, file))?.alias).toBe(
      "shared",
    );
    vi.stubEnv("AY_TEST_LOGIN", "switched");
    await expect(selectCodexProfile("codex", "backup", undefined, {}, {}, file)).rejects.toThrow(
      /changed/,
    );
    await expect(
      selectCodexProfile("codex", "backup", undefined, { OPENAI_API_KEY: "conflict" }, {}, file),
    ).rejects.toThrow(/Conflicting/);
    await expect(selectCodexProfile("claude", "fir", undefined, {}, {}, file)).rejects.toThrow(
      /requires/,
    );
    await call("switch", "--reset");
    expect(await selectCodexProfile("codex", undefined, undefined, {}, {}, file)).toBeUndefined();
    await call("remove", "dev@");
    expect(await call("list")).not.toContain("first");
    expect((await stat(path.join(dir, "dev"))).isDirectory()).toBe(true);
  },
  20000,
);
