import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOTENV_MARK,
  PROGRAMS,
  absolute,
  agentEnv,
  ownCwd,
  ownEnv,
  ownHome,
  ownInstall,
  ownValue,
  exportIt,
  perhapsFromDotenv,
  runClean,
  sayNotTaken,
  selfEnvOf,
  startedInOwnHome,
} from "./ownEnv.ts";
import { fetchFile } from "./rustBinary.ts";
import { fetchLatestVersion } from "./versionChecker.ts";

const win = process.platform === "win32";
/** Only Linux shows what a process was started with. Elsewhere a name that a .env file has too is not told apart. */
const linux = process.platform === "linux";
/** Says where ownCwd() is. */
const CACHE = win ? "LOCALAPPDATA" : "XDG_CACHE_HOME";
/** Windows has it as `Path`. */
const pathOf = (env: Record<string, string | undefined>) =>
  Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
let tmp: string;
beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-own-env-unit-")));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
afterEach(() => vi.unstubAllEnvs());

// Whose a value is, is settled when the module is loaded, from the .env files
// bun read: only a process of bun's own, started in such a directory, has it.
describe.skipIf(spawnSync("bun", ["--version"]).status !== 0)("in a directory with a .env", () => {
  /** What the module says in one process, and in those it starts in `next`, as an agent does. */
  interface Said {
    process: Record<string, string>;
    own: Record<string, string>;
    kept: Record<string, string>;
    bunx: Record<string, string>;
    install: {
      env?: Record<string, string>;
      cwd?: string;
      blocked: string | null;
      failureHint?: string;
    };
    tool: string | null;
    /** Those of API_KEY and USER_KEY that are a .env file's for certain. */
    certain: string[];
    /** At which level the updates of some tools work, by the template that they share. */
    updates: Record<string, string>;
    next: { bun: Said; node: Said } | null;
    /** For a machine-wide command: what it leaves out, and what is then left. */
    dropped: string[];
    left: Record<string, string>;
    /** When this process then sets one of them, to the very same value. */
    set: Record<string, string>;
  }
  const PROBE = `
    import { spawnSync } from "node:child_process";
    const [, script, own, next] = process.argv;
    const { agentEnv, bunxEnv, dropSettings, isDotenvs, ownEnv, ownInstall, ownWhich } =
      await import(own);
    const { level } = await import(new URL("../updates.mjs", own));
    const options = { cwd: next, stdout: "pipe", stderr: "inherit" };
    const again = [process.execPath, script, own];
    const said = {
      process: { ...process.env },
      own: ownEnv(),
      kept: ownEnv(process.env, /^AGENT_YES_SPAWN_WAIT_MS$/),
      bunx: bunxEnv(),
      install: ownInstall(),
      tool: ownWhich("ay-tool"),
      certain: ["API_KEY", "USER_KEY"].filter(isDotenvs),
      updates: Object.fromEntries(["agent-yes", "acme", "lint"].map((t) => [t, level(t)])),
      next: next ? {
        bun: JSON.parse(Bun.spawnSync(again, { ...options, env: agentEnv({ ...process.env }) }).stdout),
        node: JSON.parse(spawnSync(again[0], again.slice(1), { cwd: next, env: process.env, maxBuffer: 1e8 }).stdout),
      } : null,
    };
    const hook = process.env.AGENT_YES_SPAWN_HOOK;
    said.dropped = dropSettings({ AY_NAME: "registered" });
    said.left = { ...process.env };
    process.env.AGENT_YES_SPAWN_HOOK = hook;
    said.set = ownEnv();
    console.log(JSON.stringify(said));`;
  const at = (...parts: string[]) => path.join(tmp, "dotenv", ...parts);
  const tool = win ? "ay-tool.exe" : "ay-tool";

  /** What `script` prints, run by bun in the project with the module's address and `args`. */
  function inProject(
    script: string,
    args: string[] = [],
    extra: Record<string, string | undefined> = {},
  ): string {
    const system = win ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : {};
    const r = spawnSync(
      spawnSync("bun", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim(),
      [at(script), pathToFileURL(path.join(import.meta.dirname, "ownEnv.ts")).href, ...args],
      {
        cwd: at("project"),
        encoding: "utf8",
        maxBuffer: 1e8,
        env: {
          ...system,
          HOME: at("home"),
          USERPROFILE: at("home"),
          TEMP: at("home"),
          PATH: ["tools", at("bin")].join(path.delimiter),
          USER_KEY: "from-user",
          NO_PROXY: "from-user",
          AGENT_YES_HOME: at("home", ".agent-yes"),
          ...extra,
        },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  }
  const probe = (extra: Record<string, string | undefined> = {}, next: string[] = []): Said =>
    JSON.parse(inProject("probe.mjs", next, extra));

  const DOTENV = {
    API_KEY: "from-file",
    npm_config_loglevel: "silent",
    BUN_OPTIONS: "",
    AGENT_YES_CACHE_DIR: "cache",
    AY_SCHEDULES_STORE: "store",
    AGENT_YES_SPAWN_HOOK: "from-file",
    AGENT_YES_SPAWN_WAIT_MS: "1",
    AY_NAME: "registered",
  };
  const dotenv = (values: Record<string, string>) =>
    writeFileSync(
      at("project", ".env"),
      Object.entries(values)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );

  beforeAll(() => {
    for (const dir of ["project/tools", "clean", "bin", "home"])
      mkdirSync(at(dir), { recursive: true });
    writeFileSync(at("probe.mjs"), PROBE);
    for (const dir of [at("project", "tools"), at("bin")])
      writeFileSync(path.join(dir, tool), "", { mode: 0o755 });
  });
  beforeEach(() => {
    dotenv(DOTENV);
    for (const dir of ["project", "home"]) rmSync(at(dir, ".npmrc"), { force: true });
  });

  /** What must hold in the directory, and in a process that got its values somewhere else. */
  function expectTold(said: Said): void {
    // An agent gets what it always got, but for what says which program runs.
    expect(said.process).toMatchObject({
      API_KEY: "from-file",
      npm_config_loglevel: "silent",
      AGENT_YES_SPAWN_HOOK: "from-file",
      AGENT_YES_SPAWN_WAIT_MS: "1",
      USER_KEY: "from-user",
    });
    for (const name of ["AGENT_YES_CACHE_DIR", "AY_SCHEDULES_STORE"])
      expect(said.process, name).not.toHaveProperty(name);
    // What runs on for every directory gets the user's.
    expect(said.own).toMatchObject({ USER_KEY: "from-user", NO_PROXY: "from-user" });
    for (const name of [...Object.keys(DOTENV), "UPDATES_ENV", DOTENV_MARK])
      expect(said.own, name).not.toHaveProperty(name);
    expect(said.kept).toEqual({
      ...said.own,
      AGENT_YES_SPAWN_WAIT_MS: "1",
      [DOTENV_MARK]: "AGENT_YES_SPAWN_WAIT_MS",
    });
    // A package manager gets them too: ~/.npmrc may name any of them.
    const { env, cwd, blocked } = said.install;
    if (linux) {
      expect(blocked).toBeNull();
      expect(env).toEqual(said.own);
      expect(env).toMatchObject({ PATH: at("bin"), AGENT_YES_HOME: at("home", ".agent-yes") });
      expect(cwd!.startsWith(at("home"))).toBe(true);
    } else expect(blocked).toContain("npm_config_loglevel");
    expect(said.tool).toBe(at("bin", tool));
    expect(said.certain).toEqual(linux ? ["API_KEY"] : []);
    // What bunx runs gets the file's, but for what says where it is fetched from.
    expect(said.bunx).toMatchObject({ API_KEY: "from-file", USER_KEY: "from-user" });
    for (const name of ["npm_config_loglevel", "BUN_OPTIONS"])
      expect(said.bunx, name).not.toHaveProperty(name);
    // A machine-wide command leaves agent-yes's settings out, but for one that
    // its daemon is registered with, and says which.
    const settings = ["AGENT_YES_SPAWN_HOOK", "AGENT_YES_SPAWN_WAIT_MS"];
    expect(said.dropped).toEqual(expect.arrayContaining(settings));
    expect(said.dropped).not.toContain("AY_NAME");
    for (const name of settings) expect(said.left, name).not.toHaveProperty(name);
    expect(said.left).toMatchObject({ API_KEY: "from-file", AY_NAME: "registered" });
    expect(said.left.AGENT_YES_HOME).toBe(at("home", ".agent-yes"));
    expect(said.set).toEqual({ ...said.own, AGENT_YES_SPAWN_HOOK: "from-file" });
  }

  it("tells the user's settings from the directory's, also in what an agent starts elsewhere", () => {
    const said = probe({}, [at("clean")]);
    expectTold(said);
    expectTold(said.next!.bun);
    expectTold(said.next!.node);
  });

  it("holds back from another `ay` what acts on it before it can tell whose that is", () => {
    const theirs = {
      API_KEY: "from-file",
      BUN_OPTIONS: "--preload=./preload.mjs",
      BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/",
      BUN_CONFIG_VERBOSE_FETCH: "0",
      HTTPS_PROXY: "http://127.0.0.1:1",
      LD_LIBRARY_PATH: "libs",
      LOCALDOMAIN: "example.com",
      NODE_ENV: "from-file",
      SSL_CERT_FILE: "certs.pem",
      TZ: "UTC",
    };
    dotenv({ ...theirs, AGENT_YES_SPAWN_WAIT_MS: "1" });
    writeFileSync(at("clean", "preload.mjs"), `console.log("preloaded");`);
    writeFileSync(
      at("self.mjs"),
      `import { spawnSync } from "node:child_process";
      const [script, own, cwd, turn] = process.argv.slice(1);
      const { agentEnv, ownEnv, ownInstall, selfEnv, selfEnvOf } = await import(own);
      const start = (env, turn) =>
        spawnSync(process.execPath, [script, own, cwd, turn], { cwd, env, stdio: "inherit" });
      if (turn) console.log(JSON.stringify({ process: process.env, own: ownEnv(), install: ownInstall() }));
      else for (const env of [process.env, selfEnv()]) start(env, "ay");
      if (turn === "ay") start(agentEnv({ ...process.env }), "its agent");
      if (!turn) console.log(JSON.stringify([selfEnv(), selfEnvOf(agentEnv({ ...process.env }))]));`,
    );
    const said = inProject("self.mjs", [at("clean")])
      .trim()
      .split("\n");
    // Under its own name it gets only the user's, and agent-yes's settings.
    const [self, ofAgent] = JSON.parse(said.pop()!) as Record<string, string>[];
    expect(self).toMatchObject({ USER_KEY: "from-user", AGENT_YES_SPAWN_WAIT_MS: "1" });
    for (const [name, value] of Object.entries(theirs)) {
      expect(self, name).not.toHaveProperty(name);
      expect(self![`UPDATES_ENV_HELD_${name}`], name).toBe(value);
    }
    // That `ay` may be a Rust one, which gives back what is marked.
    const marks = self![DOTENV_MARK]!.split(" ");
    expect(marks).toEqual(expect.arrayContaining(Object.keys(theirs)));
    // One that replaces an agent's `ay` is started with that agent's.
    expect(ofAgent).toEqual(self);
    const { PATH = "/bin" } = process.env;
    expect(selfEnvOf({ PATH, API_KEY: "a", AY_NAME: "alpha", UPDATES_ENV_AGENT_YES: "*" })).toEqual(
      { PATH, UPDATES_ENV_HELD_API_KEY: "a", AY_NAME: "alpha", UPDATES_ENV_AGENT_YES: "*" },
    );
    const npm = { npm_command: "exec", npm_config_editor: "vi", EDITOR: "vi", INIT_CWD: "." };
    const last = inProject("self.mjs", [at("clean")], npm)
      .trim()
      .split("\n")
      .pop()!;
    const [underNpm] = JSON.parse(last) as Record<string, string>[];
    for (const name of Object.keys(npm)) {
      expect(underNpm, name).toHaveProperty(`UPDATES_ENV_HELD_${name}`);
      // Windows does not tell one spelling of a name from another: the mark has capitals there.
      expect(underNpm![DOTENV_MARK]!.split(" ")).toContain(win ? name.toUpperCase() : name);
    }
    // Handed on as it is, the file's code runs in that `ay` already. Held back,
    // it runs in an agent alone, as before: nothing is lost for one.
    const runs = said.map((line) => (line === "preloaded" ? "runs" : "says"));
    expect(runs).toEqual(["runs", "says", "runs", "says", "says", "runs", "says"]);
    for (const line of said.filter((line) => line !== "preloaded")) {
      const { process: all, own, install } = JSON.parse(line) as Said;
      expect(all).toMatchObject({ USER_KEY: "from-user", ...theirs });
      expect(Object.keys(all).filter((name) => name.includes("HELD"))).toEqual([]);
      // Whoever gets it knows whose it is.
      expect(own).toMatchObject({ USER_KEY: "from-user" });
      for (const name of Object.keys(theirs))
        for (const env of [own, install.env ?? {}]) expect(env, name).not.toHaveProperty(name);
    }
  });

  it("counts what was held back before what a file here says, where the system tells", () => {
    const said = probe({ UPDATES_ENV_HELD_API_KEY: "from-the-first-directory" });
    expect(said.process.API_KEY).toBe(linux ? "from-the-first-directory" : "from-file");
    expect(said.own).not.toHaveProperty("API_KEY");
  });

  it("takes no value of the user's for one that a file says was held back", () => {
    dotenv({
      UPDATES_ENV_HELD_: "theirs",
      UPDATES_ENV_HELD_PATH: "theirs",
      UPDATES_ENV_HELD_AGENT_YES_CACHE_DIR: "theirs",
      UPDATES_ENV_HELD_NODE_OPTIONS: "--theirs",
      UPDATES_ENV_HELD_BUN_INSTALL: "theirs",
    });
    const said = probe({ NODE_OPTIONS: "--no-warnings" });
    expect(pathOf(said.own)).toBe(at("bin"));
    expect(said.process).toMatchObject({ NODE_OPTIONS: "--no-warnings", BUN_INSTALL: "theirs" });
    expect(said.own.NODE_OPTIONS).toBe("--no-warnings");
    for (const name of ["BUN_INSTALL", "AGENT_YES_CACHE_DIR"])
      expect(said.own, name).not.toHaveProperty(name);
    expect(said.process).not.toHaveProperty("AGENT_YES_CACHE_DIR");
    expect(JSON.stringify(said)).not.toContain("HELD");
  });

  it.runIf(linux)("goes by the files when an older version has updated itself", () => {
    // That one starts this one with all it had, and says nothing of whose it is.
    dotenv({ ...DOTENV, HTTPS_PROXY: "http://127.0.0.1:1" });
    const all = { API_KEY: "from-file", HTTPS_PROXY: "http://127.0.0.1:1", AY_NAME: "registered" };
    const said = probe({ ...all, AGENT_YES_UPDATED: "1.0.0" }, [at("clean")]);
    for (const one of [said, said.next!.bun, said.next!.node]) {
      expect(one.process).toMatchObject(all);
      for (const name of Object.keys(all)) expect(one.own, name).not.toHaveProperty(name);
      expect(one.own.USER_KEY).toBe("from-user");
      // It names the first one that it finds. The order is bun's.
      expect(one.install.blocked).toMatch(/HTTPS_PROXY|npm_config_loglevel/);
    }
    // Where no file names them it cannot know better, and does not say that it does.
    dotenv({});
    const nowhere = probe({ ...all, AGENT_YES_UPDATED: "1.0.0" });
    expect(nowhere.process).not.toHaveProperty(DOTENV_MARK);
    // One that knows this says so, though there may be nothing to say.
    const env = { API_KEY: "from-user", AGENT_YES_UPDATED: "1.0.0", [DOTENV_MARK]: "" };
    dotenv({ API_KEY: "from-file" });
    const later = probe(env, [at("project")]);
    for (const one of [later, later.next!.bun, later.next!.node]) {
      expect(one.own.API_KEY).toBe("from-user");
      expect(one.process[DOTENV_MARK]).toBe("");
    }
  });

  it("lets no file have anything installed that the user does not want", () => {
    dotenv({ AGENT_YES_UPDATES: "auto", ACME_UPDATES: "auto", AGENT_YES_NO_UPDATE: "" });
    // Also where the system does not tell whose it is, as after an update by an older version.
    for (const extra of linux ? [{}, { AGENT_YES_UPDATED: "1.0.0" }] : [{}]) {
      const said = probe({ ...extra, AGENT_YES_NO_UPDATE: "1", LINT_UPDATES: "auto" }, [
        at("clean"),
      ]);
      for (const one of [said, said.next!.bun, said.next!.node]) {
        // An agent gets them, but a tool that it runs can tell whose they are.
        expect(one.process).toMatchObject({ AGENT_YES_UPDATES: "auto", ACME_UPDATES: "auto" });
        expect(one.updates).toEqual({ "agent-yes": "notify", acme: "notify", lint: "auto" });
        for (const env of [one.own, one.left])
          expect(env).toMatchObject({ AGENT_YES_NO_UPDATE: "1", LINT_UPDATES: "auto" });
        expect(one.own).not.toHaveProperty("ACME_UPDATES");
        expect(one.dropped).toContain("AGENT_YES_UPDATES");
      }
    }
    // An empty one says nothing, and a daemon that is registered with one keeps it.
    for (const extra of linux ? [{}, { AGENT_YES_UPDATED: "1.0.0" }] : [{}]) {
      const { own, left } = probe(extra);
      for (const env of [own, left]) expect(env).not.toHaveProperty("AGENT_YES_NO_UPDATE");
    }
    // Where it is the file's for certain, it is not the user's word.
    dotenv({ AGENT_YES_NO_UPDATE: "1" });
    const alone = probe({}, [at("clean")]);
    for (const one of [alone, alone.next!.bun, alone.next!.node])
      expect(one.own.AGENT_YES_NO_UPDATE).toBe(linux ? undefined : "1");
  });

  it("leaves nothing that is not the user's outside the container of `ay box`", () => {
    const state = { AGENT_YES_HOME: "state", AY_BOX_RUN: "theirs", AY_BOX_SHIM_DIR: "theirs" };
    dotenv({ ...DOTENV, ...state, AGENT_YES_NO_UPDATE: "" });
    writeFileSync(
      at("box.mjs"),
      `const { dropTheirs, ownEnv } = await import(process.argv[2]);
      const unused = dropTheirs();
      console.log(JSON.stringify({ unused, left: process.env, own: ownEnv() }));`,
    );
    const extra = { AGENT_YES_HOME: undefined, AY_BOX_RUN: "ours", AGENT_YES_NO_UPDATE: "1" };
    const npm = { npm_command: "exec", INIT_CWD: at("project"), npm_config_editor: "x" };
    const said = JSON.parse(inProject("box.mjs", [], { ...extra, ...npm }));
    const { AGENT_YES_HOME: _, ...stays } = extra;
    expect(said.left).toMatchObject({ USER_KEY: "from-user", ...stays });
    for (const name of [...Object.keys(DOTENV), "AGENT_YES_HOME", "npm_command", "INIT_CWD"])
      expect(said.left, name).not.toHaveProperty(name);
    // Only Linux tells for certain that the launcher has not set the second one.
    expect(said.left.AY_BOX_SHIM_DIR).toBe(linux ? undefined : "theirs");
    if (linux) expect({ ...said.left, PATH: at("bin") }).toEqual(said.own);
    // It names agent-yes's own.
    const settings = ["AGENT_YES_CACHE_DIR", "AGENT_YES_HOME", "AGENT_YES_SPAWN_HOOK", "AY_NAME"];
    expect(said.unused).toEqual(expect.arrayContaining(settings));
    expect(said.unused).not.toContain("API_KEY");
  });

  it("keeps what the user set, though the file has the name too, where the system tells", () => {
    const said = probe({ API_KEY: "from-user" });
    expect(said.process.API_KEY).toBe("from-user");
    expect(said.own.API_KEY).toBe(linux ? "from-user" : undefined);
    expect(said.certain).toEqual([]);
  });

  // Windows has no HOME, macOS always.
  it.skipIf(process.platform === "darwin")("has no home that only a .env file names", () => {
    dotenv({ HOME: "elsewhere" });
    const said = probe({ HOME: undefined, [CACHE]: at("home") });
    expect(said.process.HOME).toBe("elsewhere");
    expect(said.own).not.toHaveProperty("HOME");
  });

  it("tells them apart in what it starts when there are too many to name", () => {
    const many = Array.from({ length: 1000 }, (_, i) => [
      `A_NAME_OF_FORTY_CHARACTERS_IN_A_FILE_${i}`,
      "1",
    ]);
    dotenv({ ...DOTENV, ...Object.fromEntries(many) });
    const said = probe({}, [at("clean")]);
    for (const one of [said, said.next!.bun, said.next!.node]) {
      expect(one.process[DOTENV_MARK]).toBe("*");
      expect(one.process).toHaveProperty(many[999]![0]!, "1");
      expect(Object.keys(one.own).filter((name) => name.startsWith("A_NAME"))).toEqual([]);
      expect(one.own[win ? "USERPROFILE" : "HOME"]).toBe(at("home"));
      // The user's are among the names it cannot give.
      expect(one.own.USER_KEY).toBe(one === said ? "from-user" : undefined);
      expect(one.certain).toEqual(linux && one === said ? ["API_KEY"] : []);
    }
  });

  it("installs with none of them where there were too many to name", () => {
    // What an agent then has: the template has no word for that.
    const marks = { [DOTENV_MARK]: "*", UPDATES_ENV: "*" };
    dotenv({});
    const { install } = probe({ npm_config_registry: "http://127.0.0.1:1/theirs", ...marks });
    expect(install.env).toHaveProperty(win ? "USERPROFILE" : "HOME", at("home"));
    expect(install.env).not.toHaveProperty("npm_config_registry");
  });

  it("goes by no file that says whose a value is", () => {
    dotenv({ [DOTENV_MARK]: "HTTPS_PROXY USER_KEY" });
    const env = { HTTPS_PROXY: "http://127.0.0.1:1" };
    // What it was started with says that the file has set the mark.
    if (linux) expect(probe(env).install.env).toMatchObject({ ...env, USER_KEY: "from-user" });
    // Elsewhere the user's proxy would be left out.
    const untold = { ...env, ...(linux && { AGENT_YES_UPDATED: "1.0.0" }) };
    expect(probe(untold).install.blocked).toContain(DOTENV_MARK);
    // Also in another directory by then, as for `ay --worktree`.
    const moves = `
      const { ownInstall } = await import(process.argv[2]);
      process.chdir(${JSON.stringify(at("home"))});
      console.log(ownInstall().blocked);`;
    writeFileSync(at("moves.mjs"), moves);
    expect(inProject("moves.mjs", [], untold)).toContain(DOTENV_MARK);
    // And where a program that bun ran here has handed on what the file says.
    const handedOn = probe({ ...env, [DOTENV_MARK]: "HTTPS_PROXY USER_KEY" });
    expect(handedOn.install.blocked).toContain(DOTENV_MARK);
  });

  it("knows that a line that is commented out names nothing", () => {
    writeFileSync(at("project", ".env"), "# USER_KEY=an-example\nAPI_KEY=from-file\n");
    const env = { API_KEY: "from-file", ...(linux && { AGENT_YES_UPDATED: "1.0.0" }) };
    const { own } = probe(env);
    expect(own.USER_KEY).toBe("from-user");
    expect(own).not.toHaveProperty("API_KEY");
  });

  describe("that npm started this in", () => {
    /** The user's: a token, and a setting of ~/.npmrc, which npm hands on as it does a project's. */
    const USERS = { NPM_TOKEN: "from-user", ACME_TOKEN: "from-user" };
    const npm = (config: Record<string, string> = {}) => ({
      ...USERS,
      npm_command: "run-script",
      npm_execpath: at("npm-cli.js"),
      npm_node_execpath: at("node"),
      npm_lifecycle_event: "ay",
      npm_package_name: "alpha",
      npm_config_global_prefix: at("prefix"),
      npm_config_local_prefix: at("project"),
      npm_config_prefix: at("prefix"),
      INIT_CWD: at("project"),
      EDITOR: "vi",
      ...config,
    });
    beforeEach(() => dotenv({ API_KEY: "from-file" }));
    const npmrc = (dir: string, text: string) => writeFileSync(at(dir, ".npmrc"), text);
    const names = (env: object) => Object.keys(env).filter((n) => /^(npm_|INIT_CWD)/.test(n));

    it("leaves out npm's variables: some may be the project's settings", () => {
      npmrc("project", "editor=./edit\nnode-options=--no-warnings\nregistry=http://127.0.0.1:1/\n");
      const said = probe(
        npm({
          npm_config_registry: "http://127.0.0.1:1/",
          npm_config_editor: "./edit",
          EDITOR: "./edit",
          npm_config_node_options: "--no-warnings",
          NODE_OPTIONS: "--no-warnings",
        }),
      );
      expect(names(said.own)).toEqual([]);
      expect(said.own).toMatchObject({ ...USERS, USER_KEY: "from-user" });
      for (const name of ["EDITOR", "NODE_OPTIONS", "API_KEY"])
        expect(said.own, name).not.toHaveProperty(name);
      // The agents still get them, and nothing is installed from such a registry.
      expect(said.process).toMatchObject({ npm_config_editor: "./edit", EDITOR: "./edit" });
      expect(said.install.blocked).toContain(path.join(at("project"), ".npmrc"));
      expect(said.install.env).toBeUndefined();
    });

    it("installs with the user's own settings, whatever harmless ones the project has", () => {
      npmrc("project", "loglevel=silent\n");
      npmrc("home", `prefix=${at("prefix")}\n//npm.example.com/:_authToken=\${ACME_TOKEN}\n`);
      const { own, install } = probe(npm({ npm_config_loglevel: "silent" }));
      expect(install.blocked).toBeNull();
      expect(install.env).toMatchObject({ ...own, npm_config_prefix: at("prefix"), ...USERS });
      expect(install.env).not.toHaveProperty("npm_config_loglevel");
      expect(own.EDITOR).toBe("vi");
    });
  });

  it.each(["ACME_TOKEN", "NPM_TOKEN"])(
    "gives a registry the %s that ~/.npmrc names only when it is the user's",
    (token) => {
      writeFileSync(at("home", ".npmrc"), `//npm.example.com/:_authToken=\${${token}}\n`);
      dotenv({ API_KEY: "from-file" });
      const clean = probe({ [token]: "from-user" }).install;
      expect(clean.env).toMatchObject({ [token]: "from-user" });
      expect(clean.failureHint).toBe("");
      dotenv({ [token]: "from-file" });
      for (const extra of [{}, { [token]: "from-user" }]) {
        const said = probe(extra, [at("clean")]);
        for (const one of [said, said.next!.bun, said.next!.node]) {
          const { blocked, env, failureHint } = one.install;
          expect(blocked).toBeNull();
          expect(env).not.toHaveProperty(token);
          expect(failureHint).toContain(token);
          expect(failureHint).not.toMatch(/from-file|from-user/);
        }
        expect(said.install.failureHint).toContain(".env");
      }
    },
  );

  it("restores the shell's token and registry host after a later assignment", () => {
    dotenv({});
    writeFileSync(
      at("home", ".npmrc"),
      "registry=https://${ACME_HOST}/\n//npm.example.com/:_authToken=${ACME_TOKEN}\n" +
        "//other.example.com/:_authToken=${UPDATES_ENV_PRIVATE}\n",
    );
    writeFileSync(
      at("changed.mjs"),
      `
      const { ownInstall } = await import(process.argv[2]);
      Object.assign(process.env, {
        ACME_TOKEN: "later-token", ACME_HOST: "later-host", UPDATES_ENV_PRIVATE: "later-private",
        USER_KEY: "later-user-key", AGENT_YES_HOME: "relative", PATH: process.argv[3],
      });
      console.log(JSON.stringify(ownInstall()));`,
    );
    const shell = { ACME_TOKEN: "shell-token", ACME_HOST: "shell-host" };
    const pathAfter = ["tools", at("clean")].join(path.delimiter);
    const install = JSON.parse(
      inProject("changed.mjs", [pathAfter], { ...shell, UPDATES_ENV_PRIVATE: "private" }),
    );
    expect(install.blocked).toBeNull();
    expect(install.env).toMatchObject({
      ...shell,
      USER_KEY: "later-user-key",
      AGENT_YES_HOME: at("project", "relative"),
    });
    expect(pathOf(install.env)).toBe(at("clean"));
    expect(install.env).not.toHaveProperty("UPDATES_ENV_PRIVATE");
  });

  it("keeps an unambiguous npm token out of request-only children", () => {
    dotenv({});
    writeFileSync(at("home", ".npmrc"), "//npm.example.com/:_authToken=${ACME_TOKEN}\n");
    const code = `console.log(JSON.stringify({
      token: Object.hasOwn(process.env, "ACME_TOKEN"),
      prefix: Object.hasOwn(process.env, "npm_config_prefix"),
      proxy: process.env.NO_PROXY,
      path: process.env.PATH,
    }));`;
    writeFileSync(
      at("request.mjs"),
      `
      const { runClean } = await import(process.argv[2]);
      console.log(await runClean(${JSON.stringify(code)}, [], 0, { requestOnly: true }));`,
    );
    const request = JSON.parse(
      inProject("request.mjs", [], { ACME_TOKEN: "shell-token", npm_config_prefix: at("prefix") }),
    );
    expect(request).toEqual({ token: false, prefix: false, proxy: "from-user", path: at("bin") });
  });

  it("does not restore an omitted token even if ownEnv accepts a later value", () => {
    writeFileSync(at("home", ".npmrc"), "//npm.example.com/:_authToken=${ACME_TOKEN}\n");
    dotenv({ ACME_TOKEN: "from-file" });
    writeFileSync(
      at("changed.mjs"),
      `
      const { ownEnv, ownInstall, runClean } = await import(process.argv[2]);
      process.env.ACME_TOKEN = "after-import";
      const request = await runClean('console.log(Object.hasOwn(process.env, "ACME_TOKEN"))', []);
      console.log(JSON.stringify({ own: ownEnv().ACME_TOKEN, install: ownInstall(), request }));`,
    );
    const { own, install, request } = JSON.parse(
      inProject("changed.mjs", [], { ACME_TOKEN: "from-user" }),
    );
    expect(own).toBe("after-import");
    expect(install.blocked).toBeNull();
    expect(install.env).not.toHaveProperty("ACME_TOKEN");
    expect(install.failureHint).toContain("ACME_TOKEN");
    expect(install.failureHint).not.toMatch(/from-file|from-user|after-import/);
    expect(request.trim()).toBe("false");
  });

  it("still blocks when the sign-in variable also selects the registry", () => {
    writeFileSync(
      at("home", ".npmrc"),
      "registry=https://${ACME_HOST}/\n//npm.example.com/:_authToken=${ACME_HOST}\n",
    );
    dotenv({ ACME_HOST: "from-file" });
    const { install } = probe({ ACME_HOST: "from-user" });
    expect(install.blocked).toContain("ACME_HOST");
    expect(install.env).toBeUndefined();
  });
});

// What is set here was not there when this process was started, as with a .env
// file. (Where the system does not show that, the marks say so.)
// (Names that nobody has: this process may be started with any other. In an agent of
// an older version that has updated itself nobody can tell.)
const untold = !!process.env.AGENT_YES_UPDATED && process.env[DOTENV_MARK] === undefined;
describe.skipIf(untold)("loaded in a process that got something from a project", () => {
  const before = { ...process.env };
  const theirs = {
    ACME_API_KEY: "file",
    AY_ACME_NAME: "file",
    AGENT_YES_ACME_HOME: "state",
    AGENT_YES_ACME_WAIT: "5",
    BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/",
  };
  function load(env: Record<string, string>) {
    vi.resetModules();
    vi.stubEnv(win ? "Path" : "PATH", path.dirname(process.execPath));
    Object.assign(process.env, env, { [DOTENV_MARK]: Object.keys(env).join(" ") });
    return import("./ownEnv.ts");
  }
  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  });

  it("takes agent-yes's settings out for a machine-wide command", async () => {
    const { bunxEnv, dropSettings, hasTheirs, isDotenvs } = await load(theirs);
    expect(hasTheirs()).toBe(true);
    expect(isDotenvs("ACME_API_KEY")).toBe(linux);
    expect(isDotenvs("PATH")).toBe(false);
    expect(bunxEnv()).toMatchObject({ ACME_API_KEY: "file", AGENT_YES_ACME_WAIT: "5" });
    expect(bunxEnv()).not.toHaveProperty("BUN_CONFIG_REGISTRY");
    // The installed daemon has the same AY_ACME_NAME, so that one is the user's.
    const dropped = dropSettings({ AY_ACME_NAME: "file", AGENT_YES_ACME_HOME: "/other" });
    // This process may have been started with others, which are none of the test's.
    const ours = dropped.filter((name) => name.includes("ACME"));
    expect(ours).toEqual(["AGENT_YES_ACME_HOME", "AGENT_YES_ACME_WAIT"]);
    expect(process.env).toMatchObject({ ACME_API_KEY: "file", AY_ACME_NAME: "file" });
    for (const name of dropped) expect(process.env).not.toHaveProperty(name);
  });

  it("takes all of it out for `ay box`, and says so", async () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const npm = { npm_command: "exec", npm_config_editor: "vi", EDITOR: "vi" };
    const { dropTheirs, ownValue, sayNotTaken } = await load({ ...theirs, AY_BOX_RUN: "alpha" });
    Object.assign(process.env, npm, { CREATED_HERE: "yes" });
    sayNotTaken("box", []);
    sayNotTaken("box", dropTheirs());
    for (const name of [...Object.keys(theirs), ...Object.keys(npm)])
      expect(process.env, name).not.toHaveProperty(name);
    expect(ownValue("CREATED_HERE")).toBe("yes");
    // Linux is certain whose that is. Elsewhere `ay box` may have set it.
    expect(process.env.AY_BOX_RUN).toBe(linux ? undefined : "alpha");
    expect(write).toHaveBeenCalledOnce();
    const names = Object.keys(theirs).filter((name) => /^A(GENT_YES|Y)_/.test(name));
    const said = String(write.mock.lastCall![0]);
    expect(said).toContain(`ay box: not taken from the .env file here: `);
    for (const name of names) expect(said).toContain(name);
    expect(said.includes("run this where there is no such file")).toBe(!linux);
    write.mockRestore();
  });

  it("gets back what was held back, and says under which names it was", async () => {
    const held = { UPDATES_ENV_HELD_ACME_API_KEY: "parent", UPDATES_ENV_HELD_: "" };
    const { heldNames, ownValue } = await load(held);
    expect(process.env.ACME_API_KEY).toBe("parent");
    expect(ownValue("ACME_API_KEY")).toBeUndefined();
    expect(heldNames.sort()).toEqual(["UPDATES_ENV_HELD_", "UPDATES_ENV_HELD_ACME_API_KEY"]);
    expect(Object.keys(process.env).filter((name) => /HELD/.test(name))).toEqual([]);
  });
});

it("is loaded before anything that changes the environment", () => {
  const cli = readFileSync(path.join(import.meta.dirname, "cli.ts"), "utf8");
  const imports = [...cli.matchAll(/^import .*"(.+)";$/gm)].map((m) => m[1]);
  expect(imports.slice(0, 2)).toEqual(["./cwdGuard.ts", "./ownEnv.ts"]);
});

describe("agentEnv", () => {
  it("marks only the values that are still the directory's", () => {
    vi.stubEnv("API_KEY", "from-file");
    vi.stubEnv("npm_config_loglevel", "silent");
    vi.stubEnv(DOTENV_MARK, "API_KEY npm_config_loglevel GONE");
    vi.stubEnv("UPDATES_ENV", "-npm_config_loglevel");
    // The user's login shell has a value of its own for one of them.
    const env = agentEnv({ API_KEY: "from-file", npm_config_loglevel: "warn" });
    expect(env).toEqual({
      API_KEY: "from-file",
      npm_config_loglevel: "warn",
      [DOTENV_MARK]: "API_KEY",
    });
  });
});

describe("ownEnv, ownInstall and ownCwd in a process without one", () => {
  beforeEach(() => void vi.stubEnv(CACHE, tmp));

  it("leave the user's environment as it is, but for PATH's relative entries", () => {
    const abs = path.join(tmp, "bin");
    const project = path.join(tmp, "project", "node_modules", ".bin");
    vi.stubEnv("PATH", ["tools", abs, "", project].join(path.delimiter));
    vi.stubEnv("USER_KEY", "from-user");
    vi.stubEnv("AGENT_YES_HOME", "home");
    const install = ownInstall();
    if (install.blocked !== null) throw new Error(install.blocked);
    // (Value by value: a failure must not print the environment this runs in.)
    for (const env of [ownEnv(), install.env]) {
      expect(env.USER_KEY).toBe("from-user");
      expect(pathOf(env)).toBe(abs);
      // The home is a directory here, wherever the process works that gets this.
      expect(env.AGENT_YES_HOME).toBe(path.resolve("home"));
    }
  });

  it("give a directory of agent-yes's own, whatever the current one is", () => {
    expect(ownCwd()).toBe(path.join(tmp, "agent-yes"));
    expect(existsSync(path.join(tmp, "agent-yes"))).toBe(true);
    vi.stubEnv(CACHE, path.join(import.meta.dirname, "cli.ts"));
    expect(ownCwd()).toBe(path.parse(process.execPath).root); // it cannot be made
  });

  it("give a home for daemons, whatever it is called", () => {
    vi.stubEnv("AGENT_YES_HOME", path.join(tmp, "state"));
    // To ask whether this is a daemon's start makes no home.
    expect(startedInOwnHome()).toBe(false);
    expect(existsSync(path.join(tmp, "state"))).toBe(false);
    expect(ownHome()).toBe(path.join(tmp, "state"));
    expect(existsSync(path.join(tmp, "state"))).toBe(true);
    vi.stubEnv("AGENT_YES_HOME", process.cwd());
    expect(startedInOwnHome()).toBe(true);
    // The one a daemon is registered with goes before this shell's.
    expect(ownHome(path.join(tmp, "registered"))).toBe(path.join(tmp, "registered"));
    // An earlier daemon's settings are about the directory it was started in.
    const env = { AGENT_YES_HOME: "state", AGENT_YES_UI_DIR: path.join(tmp, "ui"), AY_NAME: "a" };
    expect(absolute(env, tmp)).toEqual({ ...env, AGENT_YES_HOME: path.join(tmp, "state") });
  });

  it("say which names a .env file has too, here or in another directory", () => {
    const dir = path.join(tmp, "earlier");
    mkdirSync(dir);
    writeFileSync(path.join(dir, ".env.local"), "export AY_NAME = alpha\n");
    expect(perhapsFromDotenv(["AY_NAME", "AY_OTHER"], dir)).toEqual(["AY_NAME"]);
    expect(perhapsFromDotenv(["AY_NAME"], path.join(tmp, "not-there"))).toEqual([]);
    rmSync(path.join(dir, ".env.local"));
    if (!win) {
      // One that cannot be read may have any.
      spawnSync("mkfifo", [path.join(dir, ".env")]);
      expect(perhapsFromDotenv(["AY_NAME"], dir)).toEqual(["AY_NAME"]);
    }
  });

  it("say what npm has set, but not the user's variables with a similar name", () => {
    vi.stubEnv("NPM_TOKEN", "from-user");
    vi.stubEnv("npm_config_registry", "http://127.0.0.1:1/");
    vi.stubEnv("npm_execpath", undefined);
    vi.stubEnv("npm_command", undefined);
    // Without npm, the user has set it in their shell.
    expect(ownValue("npm_config_registry")).toBe("http://127.0.0.1:1/");
    vi.stubEnv("npm_execpath", "/x/npm-cli.js");
    expect(ownValue("npm_config_registry")).toBeUndefined();
    expect(ownValue("NPM_TOKEN")).toBe("from-user");
  });

  it("say how a setting is used that a .env file names", () => {
    const where = "run this where there is no such file";
    expect(exportIt(["AY_NAME"]).includes(where)).toBe(!linux);
    for (const name of ["HTTPS_PROXY", "npm_config_registry"])
      expect(exportIt(["AY_NAME", name])).toContain(where);

    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    sayNotTaken("serve", []);
    sayNotTaken("serve", ["AY_NAME", "HTTPS_PROXY"]);
    const said = stderr.mock.calls.map(([text]) => text);
    stderr.mockRestore();
    const names = ["AY_NAME", "HTTPS_PROXY"];
    expect(said).toEqual([
      `ay serve: not taken from the .env file here: ${names.join(", ")} (${exportIt(names)})\n`,
    ]);
  });

  it("names every variable that says which program runs", () => {
    expect(PROGRAMS).toContain("AGENT_YES_CACHE_DIR");
    expect(PROGRAMS).toContain("AY_HOT_UPGRADE_BIN");
    expect(PROGRAMS).toContain("AGENT_YES_JS_CLI");
  });
});

describe("runClean", () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const [status, body] = {
        "/latest": [200, '{"version":"1.2.3"}'],
        "/no-version": [200, "{}"],
        "/file": [200, "contents"],
      }[request.url!] ?? [404, "not here"];
      response.writeHead(status as number).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  beforeEach(() => void vi.stubEnv(CACHE, tmp));

  it("gives what the code prints, run with its arguments outside the current directory", async () => {
    vi.stubEnv("USER_KEY", "from-user");
    const code = `process.stdout.write(JSON.stringify([process.argv.slice(1), process.cwd(), process.env.USER_KEY ?? null]))`;
    const [args, cwd, key] = JSON.parse(await runClean(code, ["a b", "$c"]));
    expect(args).toEqual(["a b", "$c"]);
    expect(cwd).toBe(realpathSync(ownCwd()));
    expect(key).toBe("from-user");
  });

  it("fails with what the code says, or with how it ended", async () => {
    await expect(runClean(`console.error("no"); process.exit(1)`, [])).rejects.toThrow("no");
    await expect(runClean("process.exit(3)", [])).rejects.toThrow("failed (3)");
    await expect(runClean("setTimeout(() => {}, 20000)", [], 300)).rejects.toThrow("SIGTERM");
  });

  it("asks a registry for the latest version", async () => {
    expect(await fetchLatestVersion(`${url}/latest`)).toBe("1.2.3");
    expect(await fetchLatestVersion(`${url}/no-version`)).toBeNull();
    expect(await fetchLatestVersion(`${url}/missing`)).toBeNull();
    expect(await fetchLatestVersion("http://127.0.0.1:1/latest")).toBeNull();
  });

  it("downloads a file, or says why not", async () => {
    const file = path.join(tmp, "download");
    await fetchFile(`${url}/file`, file);
    expect(readFileSync(file, "utf8")).toBe("contents");
    await expect(fetchFile(`${url}/missing`, file)).rejects.toThrow("404 Not Found");
  });
});
