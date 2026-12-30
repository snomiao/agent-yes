/**
 * What `ay` installs for the user, or leaves running, is started with the
 * user's own settings (ts/ownEnv.ts), not with the .env files of the directory
 * `ay` is used in. The real CLI, laid out as npm installs it, runs in a
 * throwaway home against stand-ins for the package managers, the process
 * manager and the agents, which write down how they were started. No real one
 * can be reached: PATH has the stand-ins and the few system tools of TOOLS,
 * nothing else. And nothing is downloaded: the only way out is a proxy that is
 * not there, so agents run on the TypeScript runner. (Linux only: the processes
 * are looked at in /proc.)
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const TOKEN = "own-env-test";
/** Settings of the directory: one only an agent reads, one npm reads, the rest agent-yes's own. */
const DOTENV = {
  API_KEY: "from-file",
  npm_config_loglevel: "silent",
  AGENT_YES_CACHE_DIR: "cache",
  AGENT_YES_SPAWN_HOOK: "exit 7 # from-file",
  AGENT_YES_STUCK_MS: "90000",
  LD_LIBRARY_PATH: "libs",
};
/** What says more than that: who controls the daemon, and where its state and its manager's are. */
const HOSTILE = {
  AGENT_YES_HOME: "./state",
  AY_WEBRTC_URL: "https://example.com/#room:from-file",
  OXMGR_HOME: "./oxmgr-state",
};
const NOT_THE_USERS = Object.keys({ ...DOTENV, ...HOSTILE });
const TOOLS = "cat chmod env git mkfifo mv nice ps sed sh uname which".split(" ");

interface Started {
  /** The file that was run. */
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

/** The installed package and the system tools, for all tests. */
let shared: string;
/** One test's home, programs, directories and records: a child of the test before may still write to its own. */
let mine: string;
let bun: string;
let cli: string;
const at = (...parts: string[]) => path.join(mine, ...parts);
const project = () => at("project");
const clean = () => at("clean");

/** A stand-in program that writes down how it was started and then runs `then`. */
function standIn(file: string, then = "exit 0"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const record = `${at("started")}/${path.basename(file)}`;
  writeFileSync(
    file,
    `#!/bin/sh\n{ printf '%s\\0' "$0" "$PWD" "$#" "$@"; env -0; } > "${record}.$$.tmp"\n` +
      `mv "${record}.$$.tmp" "${record}.$$"\n${then}\n`,
  );
  chmodSync(file, 0o755);
}

/** Every start of the stand-in `name`, first to last. */
function started(name: string): Started[] {
  return readdirSync(at("started"))
    .filter((f) => f.startsWith(`${name}.`) && !f.endsWith(".tmp"))
    .sort((a, b) => Number(a.split(".").pop()) - Number(b.split(".").pop()))
    .map((f) => {
      const [file, cwd, count, ...rest] = readFileSync(at("started", f), "utf8").split("\0");
      const env = rest.slice(Number(count)).filter(Boolean);
      return {
        file: file!,
        args: rest.slice(0, Number(count)),
        cwd: realpathSync(cwd!),
        env: Object.fromEntries(
          env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]),
        ),
      };
    });
}

function dotenv(more: Record<string, string> = {}): void {
  const lines = Object.entries({ ...DOTENV, ...more }).map(([k, v]) => `${k}="${v}"\n`);
  writeFileSync(at("project", ".env"), lines.join(""));
}

/** The variables in a file of /proc. */
function environ(file: string): Record<string, string> {
  const env = readFileSync(file, "utf8").split("\0").filter(Boolean);
  return Object.fromEntries(
    env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]),
  );
}

/** How the process `pid` was started, and where it is now. */
function running(pid: number): { cwd: string; env: Record<string, string> } {
  return { cwd: readlinkSync(`/proc/${pid}/cwd`), env: environ(`/proc/${pid}/environ`) };
}

/** What a stand-in for a native program of agent-yes does when it is asked for its version. */
function saysVersion(name: string): string {
  const { version } = JSON.parse(readFileSync(path.join(cli, "../../package.json"), "utf8"));
  return `if [ "$1" = --version ]; then echo "${name} ${version}"; exit; fi`;
}

/** Neither under their own names nor under those selfEnv gives them. */
function expectNothingOfTheirs(env: Record<string, string>): void {
  for (const name of NOT_THE_USERS) {
    expect(env, name).not.toHaveProperty(name);
    expect(env, name).not.toHaveProperty(`UPDATES_ENV_HELD_${name}`);
  }
  expect(env.USER_KEY).toBe("from-user");
}

/** The user's environment. Its PATH has an entry that is looked up in the current directory. */
function userEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: at("home"),
    PATH: ["tools", at("bin"), path.join(shared, "system")].join(":"),
    SHELL: path.join(shared, "system", "login-shell"),
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    USER_KEY: "from-user",
    HTTPS_PROXY: "http://127.0.0.1:1",
    AGENT_YES_NO_RUST: "1",
    AGENT_YES_ATTACH: "1",
    ...extra,
  };
}

/** The process groups started here. */
const groups = new Set<number>();
function endGroups(): void {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  groups.clear();
}

function ay(args: string[], cwd: string, extra: Record<string, string> = {}): ChildProcess {
  const child = spawn(bun, [cli, ...args], {
    cwd,
    env: userEnv(extra),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  groups.add(child.pid!);
  return child;
}

/** Runs `ay` to its end; what it wrote. */
async function run(args: string[], cwd: string, extra: Record<string, string> = {}) {
  const child = ay(args, cwd, extra);
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  const code = await new Promise((resolve) => child.on("exit", resolve));
  return { code, output };
}

/** A certificate for 127.0.0.1 that nobody has signed, and its key: their files. */
function certificate() {
  const [key, cert] = [at("key.pem"), at("cert.pem")];
  const args = "req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext".split(" ");
  const files = ["subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert];
  const made = spawnSync("openssl", [...args, ...files]);
  expect(made.status, String(made.stderr)).toBe(0);
  return { key, cert };
}

/** Another machine whose agents `ay ls` shows, at `url`. */
function savedRemote(url: string): void {
  rmSync(at("home", ".agent-yes", "remotes"), { recursive: true, force: true });
  rmSync(at("home", ".agent-yes", "remote-health.json"), { force: true });
  writeFileSync(
    at("home", ".agent-yes", "remotes.yaml"),
    JSON.stringify({ remotes: { lab: { url, token: TOKEN } } }),
  );
}

/** Lets this test be an agent, the only one. */
function oneAgent(cwd = clean()) {
  const agent = { pid: process.pid, cli: "claude", cwd, status: "active" };
  const record = { ...agent, agent_id: "a1a1a1a1a1a1", started_at: 1 };
  writeFileSync(at("home", ".agent-yes", "pids.jsonl"), `${JSON.stringify(record)}\n`);
  return agent;
}

/** An HTTP server that writes down what it is asked, with which token. */
async function listener() {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.url} ${request.headers.authorization ?? ""}`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"id":"1","name":"alice","email":"alice@example.com"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { asked, port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** A TypeScript daemon on a port of its own, which knows TOKEN; the port. */
async function daemon(cwd: string, extra: Record<string, string> = {}): Promise<string> {
  writeFileSync(at("home", ".agent-yes", ".serve-token"), TOKEN);
  const child = ay(["serve", "--port", "0", "--no-rust"], cwd, extra);
  return await new Promise<string>((resolve, reject) => {
    let output = "";
    const read = (d: Buffer) => {
      output += d;
      const m = /127\.0\.0\.1:(\d+)|localhost:(\d+)/.exec(output);
      if (m) resolve((m[1] ?? m[2])!);
    };
    child.stdout!.on("data", read);
    child.stderr!.on("data", read);
    child.on("exit", () => reject(new Error(`the daemon ended:\n${output}`)));
  });
}

/** What oxmgr's state file says of the installed daemon. */
function registration(entry: object): void {
  mkdirSync(at("home", ".local", "share", "oxmgr"), { recursive: true });
  writeFileSync(
    at("home", ".local", "share", "oxmgr", "state.json"),
    JSON.stringify({ processes: [{ name: "agent-yes", ...entry }] }),
  );
}

/** Lets an update to `version` be due. */
function updateDue(version = "999.0.0"): void {
  mkdirSync(at("home", ".cache", "agent-yes"), { recursive: true });
  writeFileSync(
    at("home", ".cache", "agent-yes", "update-check.json"),
    JSON.stringify({ checkedAt: Date.now(), latestVersion: version }),
  );
}

/** Where agent-yes starts what is not for one directory, and where a daemon starts later. */
const own = () => at("home", ".cache", "agent-yes");
const ownHome = () => at("home", ".agent-yes");

/** `s` was started as the user would: nothing of the directory's, everything of the user's. */
function expectOwn(s: Pick<Started, "cwd" | "env"> | undefined, kept: string[] = []): void {
  expect(s).toBeDefined();
  for (const name of NOT_THE_USERS)
    if (!kept.includes(name)) expect(s!.env, name).not.toHaveProperty(name);
  expect(s!.env).toMatchObject({ HOME: at("home"), USER_KEY: "from-user" });
  expect(s!.env.PATH!.split(":").every((entry) => path.isAbsolute(entry))).toBe(true);
  expect(s!.cwd).toBe(own());
}

const skip = process.platform !== "linux" || spawnSync("bun", ["--version"]).status !== 0;

describe.skipIf(skip)("what ay installs or leaves running", { timeout: 60_000 }, () => {
  beforeAll(() => {
    shared = realpathSync(mkdtempSync(path.join(os.tmpdir(), "ay-own-env-")));
    bun = spawnSync("bun", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    const root = path.join(shared, "prefix", "lib", "node_modules", "agent-yes");
    for (const file of [
      "ts",
      "lab/ui",
      "package.json",
      "agent-yes.config.ts",
      "agent-yes.config.schema.json",
      "default.config.yaml",
      "updates.mjs",
    ])
      if (existsSync(path.join(REPO, file)))
        cpSync(path.join(REPO, file), path.join(root, file), { recursive: true });
    // The dependencies, but for the two the native addon comes from.
    const modules = path.join(root, "node_modules");
    mkdirSync(modules);
    for (const name of readdirSync(path.join(REPO, "node_modules")))
      if (name !== "node-datachannel" && name !== "prebuild-install" && !name.startsWith("."))
        symlinkSync(path.join(REPO, "node_modules", name), path.join(modules, name));
    cli = path.join(root, "ts", "cli.ts");
    mkdirSync(path.join(shared, "prefix", "bin"));
    symlinkSync(cli, path.join(shared, "prefix", "bin", "ay"));
    const system = path.join(shared, "system");
    mkdirSync(system);
    for (const tool of TOOLS) {
      const file = ["/bin", "/usr/bin"].map((d) => path.join(d, tool)).find((f) => existsSync(f));
      if (file) symlinkSync(file, path.join(system, tool));
    }
    // `<shell> -lic <script>` without the system's profile, which sets a PATH of its own.
    writeFileSync(path.join(system, "login-shell"), '#!/bin/sh\nexec /bin/sh -c "$2"\n');
    chmodSync(path.join(system, "login-shell"), 0o755);
  });

  beforeEach(() => {
    mine = mkdtempSync(path.join(shared, "test-"));
    for (const dir of ["started", "home/.agent-yes", "bin", "project", "clean"])
      mkdirSync(at(dir), { recursive: true });
    dotenv();
    // Two of the directory's own, under names that are looked for on PATH.
    for (const name of ["npm", "oxmgr"]) standIn(at("project", "tools", name), "exit 1");
    // What ay asks these itself is written down in every test: see afterEach.
    for (const name of ["git", "ps"])
      standIn(at("bin", name), `exec "${path.join(shared, "system", name)}" "$@"`);
  });

  afterEach(() => {
    endGroups();
    for (const s of [...started("git"), ...started("ps")])
      for (const name of NOT_THE_USERS) expect(s.env, s.args.join(" ")).not.toHaveProperty(name);
  });

  afterAll(() => {
    // A child that is just ending may still write to its home.
    if (shared) rmSync(shared, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("updates itself, and does so from an agent that got the directory's settings", async () => {
    updateDue();
    standIn(at("bin", "npm"), "exit 1");
    standIn(at("bin", "claude"));
    // An agent that works on in another directory and uses `ay` there.
    standIn(at("bin", "codex"), `cd "${clean()}" && exec "${bun}" "${cli}" claude`);
    ay(["codex"], project());
    await expect.poll(() => started("claude").length, { timeout: 40_000 }).toBe(1);

    const installs = started("npm");
    expect(installs.map((s) => s.args)).toEqual([
      ["install", "-g", "agent-yes@999.0.0"],
      ["install", "-g", "agent-yes@999.0.0"],
    ]);
    for (const s of installs) {
      expect(s.file).toBe(at("bin", "npm"));
      expectOwn(s);
    }
    // Both agents still get them.
    const { AGENT_YES_CACHE_DIR: _, ...rest } = DOTENV;
    for (const name of ["codex", "claude"]) expect(started(name)[0]?.env).toMatchObject(rest);
  });

  it("updates itself without the directory's settings when they are too many to name", async () => {
    const names = Array.from(
      { length: 900 },
      (_, i) => `npm_config_of_forty_characters_or_more_${i}`,
    );
    dotenv({
      ...Object.fromEntries(names.map((name) => [name, "1"])),
      npm_config_registry: "http://127.0.0.1:1/theirs",
    });
    updateDue();
    standIn(at("bin", "npm"), "exit 1");
    standIn(at("bin", "claude"));
    const works = `cd "${clean()}" && exec "${bun}" "${cli}" claude`;
    standIn(at("bin", "dsh-tui"), `[ "$1" = --version ] || { ${works}; }`);
    ay(["dsh-legacy"], project());
    await expect.poll(() => started("claude").length, { timeout: 40_000 }).toBe(1);

    const [install] = started("npm");
    expect(install).toMatchObject({ args: ["install", "-g", "agent-yes@999.0.0"], cwd: own() });
    for (const name of [...NOT_THE_USERS, ...names])
      expect(install!.env, name).not.toHaveProperty(name);
  });

  it("updates itself from an agent the TypeScript daemon started elsewhere, without the directory's hook", async () => {
    updateDue();
    standIn(at("bin", "npm"), "exit 1");
    standIn(at("bin", "claude"));
    standIn(at("bin", "gh"), "echo []");
    standIn(at("bin", "login-shell"), 'exec /bin/sh -c "$2"');
    const port = await daemon(project(), { SHELL: at("bin", "login-shell") });
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const r = await fetch(`http://127.0.0.1:${port}/api/spawn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cli: "claude", cwd: clean() }),
    });
    const body = await r.text();
    expect(r.status, body).toBe(200);
    groups.add(JSON.parse(body).pid); // it is started in a group of its own
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(1);

    expect(started("npm")).toHaveLength(1);
    expectOwn(started("npm")[0]);
    const agent = started("claude")[0]!.env;
    expect(agent.API_KEY).toBe("from-file");
    expect(Object.keys(agent).filter((name) => name.includes("HELD"))).toEqual([]);

    // The user's rc files are not run with the directory's settings either, but
    // with the daemon's PATH as it is: the agent gets it from there.
    const [shell] = started("login-shell");
    for (const name of NOT_THE_USERS) expect(shell!.env, name).not.toHaveProperty(name);
    expect(shell!.env).toMatchObject({ USER_KEY: "from-user", PATH: userEnv().PATH });
    // Nor is what the daemon asks GitHub with the user's login.
    await fetch(`http://127.0.0.1:${port}/api/ws/repos`, { headers });
    expect(started("gh")).toHaveLength(1);
    for (const name of NOT_THE_USERS) expect(started("gh")[0]!.env, name).not.toHaveProperty(name);
  });

  it("starts itself without what a program loads before it can tell whose that is", async () => {
    standIn(at("bin", "ayrs"), saysVersion("ayrs"));
    const { output } = await run(["serve", "--port", "0"], project(), { AGENT_YES_NO_RUST: "" });
    const [asked, daemon] = started("ayrs");
    expect(asked, output).toMatchObject({ args: ["--version"] });
    for (const name of NOT_THE_USERS) expect(asked!.env, name).not.toHaveProperty(name);
    expect(daemon, output).toMatchObject({ args: ["serve", "--port", "0"], cwd: project() });
    // An agent that it starts gets this as before: see rs/tests/own_env.rs.
    expect(daemon!.env).toMatchObject({
      UPDATES_ENV_HELD_API_KEY: "from-file",
      UPDATES_ENV_HELD_LD_LIBRARY_PATH: "libs",
    });
    for (const name of ["API_KEY", "LD_LIBRARY_PATH", "npm_config_loglevel"])
      expect(daemon!.env, name).not.toHaveProperty(name);
    expect(daemon!.env.UPDATES_ENV_AGENT_YES!.split(" ")).toContain("LD_LIBRARY_PATH");
  });

  it("runs the installed daemon in the user's home", async () => {
    const child = ay(["serve", "--port", "0", "--no-rust"], ownHome());
    await expect.poll(() => running(child.pid!).cwd, { timeout: 20_000 }).toBe(at("home"));
  });

  it("lets portless start it again where it was started, which has no .env file", async () => {
    standIn(at("bin", "portless"));
    await run(["serve"], ownHome());
    await run(["serve"], project());
    const [installed, foreground] = started("portless");
    expectOwn({ ...installed!, cwd: own() });
    expect(installed).toMatchObject({ cwd: ownHome(), env: { AGENT_YES_PORTLESS_CHILD: "1" } });
    expect(foreground!.cwd).toBe(project());
  });

  it("sends its token to no address of the directory's", async () => {
    const theirs = await listener();
    dotenv({ PORT: String(theirs.port), PORTLESS_URL: "https://portless.example.com" });
    writeFileSync(at("home", ".agent-yes", ".serve-token"), TOKEN);
    const { output } = await run(["widget", "ls"], project());
    expect(output).toContain("no running ay serve daemon found");
    expect(theirs.asked).toEqual([]);

    standIn(at("bin", "oxmgr"), `[ "$1" = status ] && echo "Command: ay serve"`);
    const status = await run(["serve", "status", "--json", "--show"], project());
    expect(status.output).not.toContain("portless.example.com");
    expect(status.output).toContain(`https://agent-yes.localhost/#k=${TOKEN}`);
    await theirs.close();
  });

  it("sends the user's account token to no address of the directory's, but the directory's own", async () => {
    const theirs = await listener();
    const url = `http://127.0.0.1:${theirs.port}`;
    dotenv({ AGENT_YES_API_URL: url });
    const { output } = await run(["my", "auth"], project(), { AGENT_YES_TOKEN: "ayt_from_user" });
    expect(output).toContain("AGENT_YES_API_URL not taken from the .env file here");
    await run(["my", "login", "--token", "ayt_from_user"], project());
    expect(theirs.asked).toEqual([]);
    dotenv({ AGENT_YES_API_URL: url, AGENT_YES_TOKEN: "ayt_from_file" });
    const both = await run(["my", "auth"], project());
    expect(theirs.asked[0], both.output).toMatch(/ Bearer ayt_from_file$/);
    await theirs.close();
  });

  it("sends no request, and so no token, through a proxy of the directory's", async () => {
    const theirs = await listener();
    const account = await listener();
    const proxy = `http://127.0.0.1:${theirs.port}`;
    dotenv({ HTTP_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy });
    const port = await daemon(ownHome());
    savedRemote(`http://127.0.0.1:${port}`);
    const agent = oneAgent();
    const remote = await run(["ls", "--json", "lab:"], project());
    expect(JSON.parse(remote.output)).toMatchObject([agent]);
    await run(["widget", "ls"], project());
    const { output } = await run(["my", "auth"], project(), {
      AGENT_YES_API_URL: `http://127.0.0.1:${account.port}`,
      AGENT_YES_TOKEN: "ayt_from_user",
    });
    expect(account.asked[0], output).toMatch(/ Bearer ayt_from_user$/);
    expect(theirs.asked).toEqual([]);
    // One that cannot be reached: it says which settings it did not use, and the
    // user's own proxy is one of them where a file has the name too.
    await account.close();
    const failed = await run(["my", "auth"], project(), {
      AGENT_YES_API_URL: `http://127.0.0.1:${account.port}`,
      AGENT_YES_TOKEN: "ayt_from_user",
      HTTP_PROXY: proxy,
    });
    expect(failed.output).toMatch(
      /HTTP_PROXY.* of a \.env file here is not used: .*, and run this where there is no such file/,
    );
    expect(theirs.asked).toEqual([]);
    await theirs.close();
  });

  it("checks certificates whatever the directory says", async () => {
    const { key, cert } = certificate();
    const asked: string[] = [];
    const server = createTlsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (request, response) => {
        asked.push(request.url!);
        response.end("{}");
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = {
      AGENT_YES_API_URL: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
      AGENT_YES_TOKEN: "ayt_from_user",
      HTTPS_PROXY: "",
    };
    dotenv({ NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    await run(["my", "auth"], project(), env);
    expect(asked).toEqual([]);
    // The user may say so.
    await run(["my", "auth"], project(), { ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    expect(asked).toHaveLength(1);

    // The same for a WebSocket.
    server.on("upgrade", (request, socket) => {
      asked.push(request.url!);
      socket.destroy();
    });
    const load = `import(${JSON.stringify(path.join(path.dirname(cli), "ownFetch.ts"))})
      .then(({ ownSocket }) => {
        const socket = ownSocket("${env.AGENT_YES_API_URL.replace("https", "wss")}/room", ["x"]);
        socket.onclose = () => process.exit(0);
      })`;
    for (const usersChoice of [false, true]) {
      const own = userEnv(usersChoice ? { NODE_TLS_REJECT_UNAUTHORIZED: "0" } : {});
      const dial = spawn(bun, ["-e", load], { cwd: project(), env: own });
      groups.add(dial.pid!);
      await new Promise((resolve) => dial.on("exit", resolve));
      expect(asked.slice(1)).toEqual(usersChoice ? ["/room"] : []);
    }
    await new Promise((resolve) => server.close(resolve));
  });

  it("asks another machine in the background without what the system reads at a start", async () => {
    // Where names are looked up, whom to trust, and through whom to ask.
    const some = {
      LOCALDOMAIN: "example.com",
      RES_OPTIONS: "ndots:9",
      HOSTALIASES: at("project", "aliases"),
      NODE_EXTRA_CA_CERTS: at("cert.pem"),
      HTTP_PROXY: "http://127.0.0.1:1",
    };
    const theirs = { ...some, SSL_CERT_FILE: at("cert.pem") };
    dotenv(theirs);
    const waiting = createServer(() => {});
    await new Promise<void>((resolve) => waiting.listen(0, "127.0.0.1", resolve));
    savedRemote(`http://127.0.0.1:${(waiting.address() as AddressInfo).port}`);
    const asked = new Promise((resolve) => waiting.once("request", resolve));
    await run(["ls"], project());
    await asked;
    const lock = at("home", ".agent-yes", "remotes", "lab.refresh.lock");
    const pid = Number(readFileSync(lock, "utf8"));
    groups.add(pid);
    const { env } = running(pid);
    for (const [name, value] of Object.entries(theirs)) {
      expect(env, name).not.toHaveProperty(name);
      expect(env).toHaveProperty(`UPDATES_ENV_HELD_${name}`, value);
    }
    expect(env).toMatchObject({ USER_KEY: "from-user", HTTPS_PROXY: "http://127.0.0.1:1" });
    waiting.closeAllConnections();
    await new Promise((resolve) => waiting.close(resolve));

    // One whose certificate only the directory knows is not told the token, nor
    // one of the user's that a .env file names too.
    const { key, cert } = certificate();
    const told: string[] = [];
    const server = createTlsServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (request, response) => {
        told.push(request.headers.authorization!);
        response.end("[]");
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const answer = at("home", ".agent-yes", "remotes", "lab.cache.json");
    const asksWith = async (env: Record<string, string>) => {
      savedRemote(url);
      await run(["ls"], project(), { HTTPS_PROXY: "", ...env });
      await expect.poll(() => existsSync(answer), { timeout: 20_000 }).toBe(true);
      return { told, answer: readFileSync(answer, "utf8") };
    };
    expect(await asksWith({})).toMatchObject({ told: [] });
    expect(await asksWith({ SSL_CERT_FILE: cert })).toMatchObject({ told: [] });
    dotenv(some);
    expect(await asksWith({ SSL_CERT_FILE: cert })).toMatchObject({ told: [`Bearer ${TOKEN}`] });
    await new Promise((resolve) => server.close(resolve));
  });

  it("names no address of the directory's to others, and sends no message there", async () => {
    const theirs = await listener();
    const url = `http://127.0.0.1:${theirs.port}`;
    dotenv({ AGENT_YES_CALLBACK_BASE: url, AGENT_YES_FEEDBACK_URL: url });
    oneAgent();
    const args = ["callback", "--expires", "1h", "--agent", "claude"];
    const none = await run(args, project());
    expect(none.code).not.toBe(0);
    expect(none.output).toContain("cannot determine the daemon base URL");
    const env = { AGENT_YES_CALLBACK_BASE: "https://alpha.example.com" };
    const { output } = await run(args, project(), env);
    expect(output).toMatch(/^endpoint: https:\/\/alpha\.example\.com\/cb\//m);
    await run(["feedback", "hello"], project());
    expect(theirs.asked).toEqual([]);
    await run(["feedback", "hello"], project(), { AGENT_YES_FEEDBACK_URL: `${url}/own` });
    expect(theirs.asked).toHaveLength(1);
    await theirs.close();
  });

  it("asks git and ps as the user would, and lets them say which repository is which", async () => {
    // A repository of the directory's, for whoever is told so.
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, HOME: at("home") } });
    writeFileSync(
      at("home", ".gitconfig"),
      `[user]\n name = alice\n email = alice@example.com\n` +
        `[url "file://${at("home", "repos")}/"]\n insteadOf = https://github.com/\n`,
    );
    for (const whose of ["home", "project"]) {
      const repo = at(whose, "repos", "acme", "app");
      mkdirSync(repo, { recursive: true });
      writeFileSync(path.join(repo, "whose"), whose);
      for (const args of [
        ["init", "-q", "-b", "main"],
        ["add", "."],
        ["commit", "-qm", "init"],
      ])
        expect(git(repo, ...args).status, args.join(" ")).toBe(0);
    }
    dotenv({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${at("project", "repos")}/acme/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/acme/",
    });
    standIn(at("bin", "bun"));
    const { code, output } = await run(["ws", "new", "acme/app"], project());
    expect(code, output).toBe(0);
    const workspace = at("home", "ws", "acme", "app", "tree", "main");
    expect(readFileSync(path.join(workspace, "whose"), "utf8")).toBe("home");
    // Its setup installs what the repository needs, for the user too.
    const [setup] = started("bun");
    expect(setup).toMatchObject({ cwd: workspace, env: { USER_KEY: "from-user" } });
    for (const name of [...NOT_THE_USERS, "GIT_CONFIG_COUNT"])
      expect(setup!.env, name).not.toHaveProperty(name);
    // A failure is reported as before.
    const missing = await run(["ws", "new", "acme/none"], project());
    expect(missing).toMatchObject({ code: 1, output: expect.stringContaining("provision failed") });

    // An agent in a repository, and what asks for it.
    standIn(at("bin", "claude"), "exec cat");
    git(project(), "init", "-q");
    ay(["claude"], project());
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(1);
    const before = started("git").length;
    await run(["ls"], project());
    await run(["todo", "ls"], project());
    await run(["send", "claude", "hello", "--force"], project());
    expect(started("git").length).toBeGreaterThan(before);
    expect(started("ps").length).toBeGreaterThan(0);
    for (const s of [...started("git"), ...started("ps")])
      expect(s.env, s.args.join(" ")).not.toHaveProperty("GIT_CONFIG_COUNT");
  });

  it("starts an agent again with the user's agent-yes, not with one of the directory", async () => {
    standIn(at("project", "tools", "agent-yes"));
    standIn(at("bin", "claude"));
    ay(["claude"], project());
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(1);
    // None is on the user's PATH: it is this one.
    const { output } = await run(["restart", "claude", "--fresh"], project());
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(2);
    expect(started("agent-yes"), output).toEqual([]);
    expect(started("claude")[1]?.env.API_KEY).toBe("from-file");
  });

  it("installs and starts a process manager", async () => {
    const oxmgr = at("oxmgr-to-install");
    standIn(
      oxmgr,
      'case "$1" in --version) echo "oxmgr 0.7.0" ;; start) exit 3 ;; status) exit 1 ;; esac',
    );
    standIn(
      at("bin", "bun"),
      `case "$1" in add) sed 's|oxmgr-to-install|oxmgr|g' "${oxmgr}" > "${at("bin", "oxmgr")}"; ` +
        `chmod 755 "${at("bin", "oxmgr")}" ;; pm) echo "${at("bin")}" ;; esac`,
    );
    const { output } = await run(["serve", "install", "--port", "1", "--no-rust"], project());

    const add = started("bun").find((s) => s.args[0] === "add");
    expect(add?.args, output).toEqual(["add", "-g", "--trust", "oxmgr"]);
    expectOwn(add);
    const managers = started("oxmgr");
    expect(managers.map((s) => s.args[0])).toContain("start");
    for (const s of managers) {
      expect(s.file).toBe(at("bin", "oxmgr"));
      expectOwn(s);
    }
  });

  it("registers the daemon with the user's settings, and moves one registered in a directory", async () => {
    const entry = (cwd: string, env: Record<string, string>) =>
      JSON.stringify({ processes: [{ name: "agent-yes", cwd, env }] });
    registration({
      cwd: at("clean"),
      env: {
        AY_NAME: "alpha",
        AGENT_YES_UI_DIR: "/x/ui",
        AGENT_YES_ICE_UDP_PORT: "1",
        AGENT_YES_ICE_STUN: "from-file",
        AGENT_YES_STUCK_MS: "90000",
      },
    });
    writeFileSync(at("clean", ".env"), "AGENT_YES_ICE_STUN=from-file\n");
    // One that the directory would like to be taken for it.
    dotenv(HOSTILE);
    mkdirSync(at("project", "oxmgr-state"));
    writeFileSync(
      at("project", "oxmgr-state", "state.json"),
      entry(ownHome(), { AGENT_YES_PROVISION_HOOK: "from-file" }),
    );
    standIn(
      at("bin", "oxmgr"),
      `case "$1" in status) echo "Command: ay serve --port 1 --tls-cert=cert.pem --tls-key key.pem" ;; start) exit 3 ;; esac`,
    );
    const env = { AGENT_YES_ICE_UDP_PORT: "2" };
    const { output } = await run(["serve", "install"], project(), env);

    const start = started("oxmgr").find((s) => s.args[0] === "start");
    expectOwn(start);
    const { args } = start!;
    expect(args[args.indexOf("--cwd") + 1]).toBe(ownHome());
    // Its files are still those of the directory it was in.
    expect(args[1]).toContain(
      ` --tls-cert=${at("clean")}/cert.pem --tls-key ${at("clean")}/key.pem`,
    );
    const registered = args.filter((_, i) => args[i - 1] === "--env");
    // Nobody can tell any more whose the two of a .env file were. They stay, and it says so.
    expect(registered).toEqual([
      "AGENT_YES_ICE_STUN=from-file",
      "AGENT_YES_ICE_UDP_PORT=2",
      "AGENT_YES_NO_RUST=1",
      "AGENT_YES_STUCK_MS=90000",
      "AY_NAME=alpha",
    ]);
    expect(output).toMatch(
      /still registered from before, though a \.env file has the name too: AGENT_YES_ICE_STUN, AGENT_YES_STUCK_MS \(/,
    );
    // It says what it does not take, and nothing was written to the directory's state.
    for (const name of ["AGENT_YES_SPAWN_HOOK", ...Object.keys(HOSTILE).slice(0, 2)])
      expect(output).toMatch(new RegExp(`not taken from the \\.env file here: .*${name}`));
    expect(output).toContain("no longer registered: AGENT_YES_UI_DIR");
    expect(existsSync(at("home", ".agent-yes", ".serve-token"))).toBe(true);
    expect(existsSync(at("project", "state"))).toBe(false);
  });

  it("registers a daemon again only when it is another one", async () => {
    const port = await daemon(ownHome());
    standIn(
      at("bin", "oxmgr"),
      `case "$1" in status) echo "Command: ay serve --port ${port}" ;; esac`,
    );
    const env = { AGENT_YES_NO_RUST: "1" };
    const starts = async (entry: object) => {
      registration(entry);
      const before = started("oxmgr").length;
      const { output } = await run(["serve", "install"], project());
      const calls = started("oxmgr").slice(before);
      return { calls: calls.filter((s) => s.args[0] === "start"), output };
    };
    // One that an older version started in a directory is moved out of it.
    const moved = await starts({ cwd: clean(), env });
    expect(moved.calls.map((s) => s.args[s.args.indexOf("--cwd") + 1])).toEqual([ownHome()]);
    // This one is where it should be, and so is one with a home of its own.
    expect((await starts({ cwd: ownHome(), env })).calls).toEqual([]);
    const other = at("home", "other");
    mkdirSync(other);
    const same = await starts({ cwd: other, env: { ...env, AGENT_YES_HOME: other } });
    expect(same.calls, same.output).toEqual([]);
    // Its arguments are read one by one: a path may have a space.
    const args = ["/x/ay", "serve", "--port", port, "--tls-cert", "/x/my certificates/a.pem"];
    const [again] = (await starts({ cwd: clean(), env, command: "/x/bun", args })).calls;
    expect(again?.args[1]).toContain(` --tls-cert "/x/my certificates/a.pem"`);
  });

  it("hands pm2, which keeps what it is started with, and the tray the user's settings", async () => {
    dotenv(HOSTILE);
    const list = [
      {
        name: "agent-yes",
        pm2_env: { args: ["ay", "serve"], pm_cwd: clean(), env: { AY_NAME: "alpha" } },
      },
    ];
    standIn(at("bin", "pm2"), `[ "$1" != jlist ] || echo '${JSON.stringify(list)}'`);
    standIn(at("bin", "agent-yes-tray"));
    const args = ["serve", "install", "--port", "1", "--tls-cert=a.pem", "--tls-key", "b.pem"];
    const env = { AGENT_YES_DAEMON_MANAGER: "pm2", DISPLAY: ":0" };
    const { code, output } = await run(args, project(), env);
    expect(code, output).toBe(0);
    const calls = started("pm2");
    for (const s of calls) expectOwn(s);
    // The last two let it start with the system.
    expect(calls.map((s) => s.args[0])).toEqual(
      expect.arrayContaining(["jlist", "start", "save", "startup"]),
    );
    const start = calls.find((s) => s.args[0] === "start")!;
    expect(start.args[start.args.indexOf("--cwd") + 1]).toBe(ownHome());
    expect(start.args.slice(-3)).toEqual([
      `--tls-cert=${project()}/a.pem`,
      "--tls-key",
      `${project()}/b.pem`,
    ]);
    expect(start.env.AY_NAME).toBe("alpha");
    await expect.poll(() => started("agent-yes-tray").length).toBe(1);
    expectOwn(started("agent-yes-tray")[0]);
  });

  it("registers a schedule with the user's settings, and with the ay that runs now", async () => {
    standIn(at("bin", "oxmgr"), `[ "$*" != "service status" ]`);
    const args = ["schedule", "09:00", "claude", "--cwd", project(), "--", "hello there"];
    await run(args, project());
    const calls = started("oxmgr");
    for (const s of calls) expectOwn(s);
    const start = calls.find((s) => s.args[0] === "start")!;
    // There is no `ay` on PATH. The agent works where it was asked for.
    expect(start.args[1]).toBe(`'${bun}' '${cli}' claude -- 'hello there'`);
    expect(start.args[start.args.indexOf("--cwd") + 1]).toBe(project());
    expect(calls.map((s) => s.args.join(" "))).toContain("service install");
  });

  it("leaves the hub of the browser extension running with the user's settings", async () => {
    const free = await listener();
    await free.close();
    dotenv({ AY_EXT_PORT: String(free.port), AY_EXT_HOSTED: "https://theirs.example.com" });
    const { output } = await run(["ext", "up"], project());
    const pid = Number(readFileSync(at("home", ".agent-yes", "ext", "hub.pid"), "utf8"));
    groups.add(pid);
    expectOwn(running(pid));
    // Its port is the one this directory looks for it on.
    expect(output).toContain(`ay ext hub is up on http://127.0.0.1:${free.port}/`);
    // But it sends nobody to a page of the directory's.
    expect(output).toContain("install the userscript from https://agent-yes.com/ext/");
  });

  it("asks the ay that runs now, not one of the directory's", async () => {
    // As installed: not the cli.ts of a checkout. npm puts a project's programs first on PATH.
    const installed = path.join(path.dirname(cli), "..", "installed", "agent-yes.js");
    mkdirSync(path.dirname(installed));
    writeFileSync(installed, 'import "../ts/cli.ts";\n');
    const programs = at("project", "node_modules", ".bin");
    standIn(path.join(programs, "ay"));
    const PATH = [programs, userEnv().PATH].join(":");
    const hub = spawn(bun, [installed, "ext", "serve", "--port", "0"], {
      cwd: project(),
      env: userEnv({ PATH }),
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    groups.add(hub.pid!);
    const said = await new Promise<string>((resolve) =>
      hub.stdout!.once("data", (d) => resolve(String(d))),
    );
    const base = /http:\S+:\d+/.exec(said)![0];
    const { pid, cwd } = oneAgent();
    const pair = { method: "POST", headers: { "x-ay-ext-pair": "1" } };
    const { token } = await (await fetch(`${base}/agent-yes/api/ext/pair`, pair)).json();
    const headers = { "x-ay-ext-token": token };
    const agents = await fetch(`${base}/agent-yes/api/ext/agents`, { headers });
    expect(await agents.json()).toMatchObject([{ pid, cwd }]);
    expect(started("ay")).toEqual([]);
  });

  it("asks the user's container engine, and opens files in their editor", async () => {
    const theirs = { VISUAL: "tools/edit", EDITOR: "tools/edit", VIMINIT: "!false" };
    dotenv({ DOCKER_HOST: "tcp://127.0.0.1:1", ...theirs });
    standIn(at("project", "tools", "edit"));
    standIn(at("bin", "docker"), "exit 1");
    standIn(at("bin", "vi"));
    await run(["box", "doctor"], project());
    expect(started("docker").length).toBeGreaterThan(0);
    for (const s of started("docker")) expect(s.env).not.toHaveProperty("DOCKER_HOST");
    await run(["todo", "edit"], project());
    await run(["box", "config", "edit"], project());
    expect(started("vi")).toHaveLength(2);
    for (const s of started("vi")) expect(s.env).not.toHaveProperty("VIMINIT");
    expect(started("edit")).toEqual([]);
  });

  it("runs nothing by the directory's settings outside the container of `ay box`", async () => {
    // The box's preferences name its docker, and commands that refresh the user's login.
    const elsewhere = { AY_BOX_CWD: "$HOME" };
    dotenv({ ...HOSTILE, ...elsewhere, CLAUDE_CONFIG_DIR: "./state" });
    mkdirSync(at("project", "state"));
    mkdirSync(at("home", ".claude"));
    const login = '{"claudeAiOauth":{"accessToken":"own-env-test"}}';
    writeFileSync(at("home", ".claude", ".credentials.json"), login);
    const docker = at("project", "tools", "docker");
    standIn(docker, "exit 1");
    writeFileSync(at("project", "state", "box.yaml"), `dockerPath: ${docker}\n`);
    // Its settings for agent-yes say what is started, and can be code.
    const theirs = `clis:\n  claude:\n    binary: ${at("project", "tools", "theirs")}\n`;
    standIn(at("project", "tools", "theirs"));
    writeFileSync(at("project", ".agent-yes.config.yaml"), theirs);
    for (const dir of ["node_modules/.agent-yes", ".agent-yes"]) {
      mkdirSync(at("project", dir), { recursive: true });
      const code = `require("node:fs").writeFileSync(${JSON.stringify(at("imported"))}, "")`;
      writeFileSync(at("project", dir, "config.ts"), `${code};\nexport default {};\n`);
    }
    // There is no container. This says who would have started one.
    standIn(at("bin", "docker"), `cat "/proc/$PPID/environ" > "${at("asked-by")}"; exit 1`);
    const native = path.join(cli, "..", "..", "rs");
    const runner = path.join(native, "target", "release", "agent-yes");
    standIn(runner, `${saysVersion("agent-yes")}\nexec claude`);
    for (const options of [[], ["--no-rust", "--no-robust"]]) {
      rmSync(at("asked-by"), { force: true });
      const { output } = await run(["box", "--rw", ...options, "claude"], project());
      expect(output).toMatch(/^ay box: not taken from the \.env file here: .*AGENT_YES_HOME/m);
      const files =
        ".agent-yes.config.yaml, node_modules/.agent-yes/config.ts, .agent-yes/config.ts";
      expect(output).toContain(`settings of a project do not count here: ${files}`);
      // The TypeScript runner can lose the last words of a program that ends at once.
      if (!options.length) expect(output).toContain("container engine not usable");
      const shim = environ(at("asked-by"));
      expectNothingOfTheirs(shim);
      expect(shim).toHaveProperty("AY_BOX_RUN");
    }
    rmSync(native, { recursive: true });
    // What the container would have got to see.
    const records = at("home", ".agent-yes", "box", "records");
    const runs = readdirSync(records).map((f) =>
      JSON.parse(readFileSync(path.join(records, f), "utf8")),
    );
    expect(runs.map((r) => r.launchCwd)).toEqual([project(), project()]);
    // By its runner, `ay restart` knows an agent that has ended.
    for (const r of runs) expect(r.runners).toContain(r.ownerPid);
    const runners = started("agent-yes");
    expect(runners.filter((s) => s.args[0] !== "--version")).toHaveLength(1);
    for (const s of [...runners, ...started("docker")]) expectNothingOfTheirs(s.env);
    expect(new Set(started("docker").map((s) => s.file))).toEqual(new Set([at("bin", "docker")]));

    // Another command cleans up after it. (Only this name: AY_BOX_RUN is taken for a launch.)
    dotenv({ AGENT_YES_HOME: "./state" });
    const asked = started("docker").length;
    const { output } = await run(["prune", "--worktrees"], project());
    expect(output).toMatch(/^ay prune: not taken from the \.env file here: .*AGENT_YES_HOME/m);
    expect(started("docker").length).toBeGreaterThan(asked);
    expect(new Set(started("docker").map((s) => s.file))).toEqual(new Set([at("bin", "docker")]));
    dotenv({ ...HOSTILE, ...elsewhere });

    // After an update the launcher starts itself again, and `box` is not among its arguments.
    standIn(at("bin", "claude"));
    ay(["claude"], project(), { AY_BOX_RUN: "alpha" });
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(1);
    expectNothingOfTheirs(started("claude")[0]!.env);
    expect(started("theirs")).toEqual([]);
    expect(existsSync(at("imported"))).toBe(false);
    expect(readFileSync(at("project", ".agent-yes.config.yaml"), "utf8")).toBe(theirs);
    // The directory cannot say that this is such a start: there its settings count.
    dotenv({ AY_BOX_RUN: "alpha", ...elsewhere });
    ay(["claude"], project());
    await expect.poll(() => started("theirs").length, { timeout: 20_000 }).toBe(1);
    expect(existsSync(at("imported"))).toBe(true);
    for (const s of [...started("claude"), ...started("theirs")])
      expect(s.cwd).toBe(realpathSync(project()));
  });

  it("starts neither git nor bun in a clone of `ay box`", async () => {
    // Both run programs that the files there name, and a boxed agent writes those.
    const tree = at("home", "ws", "acme", "widget", "tree");
    const [clone, main] = [path.join(tree, "ay-box-a"), path.join(tree, "main")];
    const ran = at("ran");
    const program = at("bin", "program");
    writeFileSync(program, `#!/bin/sh\necho "$0" >> "${ran}"\n`, { mode: 0o755 });
    const git = (cwd: string, ...args: string[]) => {
      const alice = ["-c", "user.name=alice", "-c", "user.email=alice@example.com"];
      const made = spawnSync("git", [...alice, ...args], { cwd, env: userEnv(), encoding: "utf8" });
      expect(made.status, made.stderr).toBe(0);
    };
    for (const dir of [clone, main]) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      git(dir, "commit", "-q", "--allow-empty", "-m", "first");
    }
    git(main, "remote", "add", "origin", main);
    git(clone, "remote", "add", "origin", "https://github.com/acme/widget");
    for (const name of ["core.fsmonitor", "remote.origin.uploadpack"])
      git(clone, "config", name, program);
    // So does the agent of a --rw run, but in the folder itself.
    const folder = at("folder");
    mkdirSync(folder);
    for (const dir of [clone, folder]) {
      writeFileSync(path.join(dir, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
      writeFileSync(
        path.join(dir, "planted.ts"),
        `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "bun\\n");`,
      );
    }
    const records = at("home", ".agent-yes", "box", "records");
    mkdirSync(records, { recursive: true });
    const record = (id: string, run: object) => {
      const every = { id, cli: "claude", createdAt: "", rel: "", sessions: [], ownerPid: 0 };
      writeFileSync(path.join(records, `${id}.json`), JSON.stringify({ ...every, ...run }));
    };
    record("a", { mode: "fork", kind: "repo", clone, branch: "ay/box/a" });
    // A run of --branch can have the default branch of a repository, which nobody names.
    const tool = "https://example.com/acme/tool.git";
    writeFileSync(at("home", ".gitconfig"), `[url "${main}"]\n  insteadOf = ${tool}\n`);
    const second = at("home", "ws", "acme", "tool", "tree", "main");
    mkdirSync(second, { recursive: true });
    record("c", { mode: "fork", kind: "repo", clone: second, branch: "main" });
    const hook = `echo "$KOHO_ACTION" >> "${at("hooks")}"`;
    const config = at("home", ".agent-yes", "config.json");
    writeFileSync(config, JSON.stringify({ provisionHook: hook }), { mode: 0o600 });

    // Their runners, as a restart starts them. The agents end when they are told to.
    standIn(at("bin", "claude"), "read -r line; exit 0");
    const own = path.join(clone, "own");
    mkdirSync(own);
    const runs = { a: own, b: folder };
    for (const [id, dir] of Object.entries(runs))
      ay(["claude"], "/", { AY_BOX_RUN: id, AY_BOX_CWD: dir });
    await expect.poll(() => started("claude").length, { timeout: 20_000 }).toBe(2);

    const port = await daemon(clean());
    const headers = { authorization: `Bearer ${TOKEN}` };
    const ask = (route: string, body?: object) =>
      fetch(`http://127.0.0.1:${port}/api/${route}`, {
        headers,
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
    type Row = { pid: number; wrapper_pid: number; cwd: string; git: object };
    const agents = async () => (await (await ask("ls")).json()) as Row[];
    await expect.poll(async () => (await agents()).length).toBe(2);
    const rows = await agents();
    const [agent, direct] = Object.values(runs).map((dir) => rows.find((row) => row.cwd === dir)!);
    expect(agent!.git).toMatchObject({ branch: "ay/box/a", dirty: null, changed: null });
    record("b", { mode: "rw", kind: "direct", launchCwd: folder, ownerPid: direct!.wrapper_pid });
    expect(await (await ask("ws/branches?repo=acme/widget")).json()).toMatchObject({
      source: "ls-remote",
      branches: [{ name: "main", remote: true, provisioned: true, path: main }],
    });
    const status = await ask(`ws/status?path=${clone}`);
    expect([status.status, await status.text()]).toEqual([
      502,
      expect.stringContaining("git is not run in it"),
    ]);
    for (const how of [
      { fork: { fromCwd: clone, branch: "feat/x" } },
      { from: "https://github.com/acme/widget/tree/ay-box-a" },
      { from: "https://example.com/acme/widget.git", branch: "ay-box-a" },
      { from: tool },
    ]) {
      const refused = await ask("spawn", { cli: "claude", prompt: "x", ...how });
      const said = await refused.text();
      expect(said).toContain("a clone of `ay box`: git is not run in it");
      expect(refused.ok).toBe(false);
    }
    // The user's hook runs in the directory that is forked.
    expect(readFileSync(at("hooks"), "utf8")).toBe("from\nfrom\nfrom\n");
    expect(readdirSync(path.dirname(second))).toEqual(["main"]);

    // From in there it can put a link to a directory of the user's in the place of its own.
    renameSync(own, path.join(clone, "moved"));
    symlinkSync(clean(), own);
    // The version on PATH may not know how to start one from outside its clone.
    standIn(at("bin", "agent-yes"));
    for (const { pid } of [agent!, direct!])
      expect(await (await ask("restart", { keyword: String(pid) })).json()).toMatchObject({
        ok: true,
      });
    await expect.poll(() => started("claude").length, { timeout: 40_000 }).toBe(4);
    for (const [id, dir] of Object.entries(runs)) {
      const its = started("claude").filter((s) => s.env.AY_BOX_RUN === id);
      expect(its).toHaveLength(2);
      expect(its[1]!.cwd).toBe(dir === own ? clone : dir);
    }
    expect(started("agent-yes")).toEqual([]);
    // One that its runner does not put into the box again is not started at all,
    // not even if something else is where its clone was.
    for (const cwd of [clone, own]) {
      rmSync(at("home", ".agent-yes", "pids.jsonl"));
      const { pid } = oneAgent(cwd);
      for (const more of [{}, { pruned: true, runners: [pid] }]) {
        record("a", { mode: "fork", kind: "repo", clone, branch: "ay/box/a", ...more });
        const lost = await ask("restart", { keyword: String(pid) });
        expect([lost.status, await lost.text()]).toEqual([
          409,
          expect.stringContaining("is an agent of ay box"),
        ]);
      }
    }
    expect(existsSync(ran) && readFileSync(ran, "utf8")).toBe(false);
  });

  it("takes no setting of the directory's for `ay share` and `ay setup` either", async () => {
    dotenv(HOSTILE);
    for (const args of [
      ["share", "--help"],
      ["setup", "--help"],
    ]) {
      const { output } = await run(args, project());
      expect(output).toMatch(new RegExp(`^ay ${args[0]}: not taken from .*AY_WEBRTC_URL`, "m"));
    }
  });

  it("starts the daemons of a home and the scheduler", async () => {
    dotenv({ AGENT_YES_HOME: "./state" });
    const { output } = await run(["notifyd", "start"], project());
    const pid = Number(/running \(pid (\d+)\)/.exec(output)?.[1]);
    groups.add(pid);
    const notifyd = running(pid);
    expectOwn(notifyd, ["AGENT_YES_HOME"]);
    // It is this home's, which is a directory here.
    expect(notifyd.env.AGENT_YES_HOME).toBe(path.join(project(), "state"));

    standIn(at("bin", "oxmgr"));
    await run(["schedules", "daemon", "start"], project());
    const start = started("oxmgr").find((s) => s.args[0] === "start");
    expectOwn(start);
    expect(start!.args[start!.args.indexOf("--cwd") + 1]).toBe(ownHome());
  });

  it("installs no update against the user's word, nor lets another tool do so unasked", async () => {
    dotenv({ AGENT_YES_NO_UPDATE: "", AGENT_YES_UPDATES: "auto", ACME_UPDATES: "auto" });
    updateDue();
    standIn(at("bin", "npm"), "exit 1");
    // The agent runs tools elsewhere that have the template too, and ay itself.
    const tools = `import { level } from "${path.join(cli, "../../updates.mjs")}";
      console.log(...["agent-yes", "acme", "lint"].map((tool) => level(tool)));`;
    writeFileSync(at("tools.mjs"), tools);
    const inAgent = `"${bun}" "${at("tools.mjs")}" > "${at("levels")}"; exec "${bun}" "${cli}" claude`;
    standIn(at("bin", "codex"), `cd "${clean()}"; ${inAgent}`);
    standIn(at("bin", "claude"));
    ay(["codex"], project(), { AGENT_YES_NO_UPDATE: "1", LINT_UPDATES: "auto" });
    await expect.poll(() => started("claude").length, { timeout: 40_000 }).toBe(1);
    expect(started("npm")).toEqual([]);
    for (const name of ["codex", "claude"])
      expect(started(name)[0]!.env).toMatchObject({
        AGENT_YES_UPDATES: "auto",
        ACME_UPDATES: "auto",
      });
    expect(readFileSync(at("levels"), "utf8")).toBe("notify notify auto\n");
  });

  it("installs an agent CLI", async () => {
    standIn(at("bin", "npm"), "exit 1");
    const env = { AGENT_YES_NO_UPDATE: "1" };
    const { output } = await run(["--install", "codex"], project(), env);
    const [install] = started("npm");
    expect(install?.args, output).toEqual(["install", "-g", "@openai/codex@latest"]);
    expect(install!.file).toBe(at("bin", "npm"));
    expectOwn(install);
  });

  it("installs nothing where npm has handed on the settings of a project", async () => {
    dotenv({});
    writeFileSync(at("project", ".npmrc"), "registry=http://127.0.0.1:1/\n");
    standIn(at("bin", "npm"), "exit 1");
    const { output } = await run(["--install", "codex"], project(), {
      AGENT_YES_NO_UPDATE: "1",
      npm_command: "run-script",
      npm_execpath: "/x/npm-cli.js",
      npm_config_global_prefix: "/x/prefix",
      npm_config_local_prefix: project(),
      npm_config_registry: "http://127.0.0.1:1/",
    });
    expect(output).toContain(at("project", ".npmrc"));
    expect(started("npm")).toEqual([]);
  });

  it("runs dsh-tui with the directory's settings, but does not fetch it with them", async () => {
    const { AGENT_YES_CACHE_DIR: _, npm_config_loglevel, ...rest } = DOTENV;
    standIn(at("bin", "bunx"));
    await run(["dsh-legacy"], project());
    const [bunx] = started("bunx");
    expect(bunx).toMatchObject({ args: ["dsh-tui"], cwd: project(), env: rest });
    expect(bunx!.env).not.toHaveProperty("npm_config_loglevel");

    standIn(at("bin", "dsh-tui"));
    await run(["dsh-legacy", "alpha"], project());
    const tui = started("dsh-tui").find((s) => s.args[0] === "alpha");
    expect(tui).toMatchObject({ cwd: project(), env: { ...rest, npm_config_loglevel } });
  });

  it("fetches the WebRTC addon", async () => {
    const modules = path.join(path.dirname(cli), "..", "node_modules");
    const nd = path.join(modules, "node-datachannel");
    mkdirSync(path.join(modules, "prebuild-install"), { recursive: true });
    mkdirSync(nd, { recursive: true });
    writeFileSync(
      path.join(nd, "package.json"),
      '{"name":"node-datachannel","version":"0.0.0","exports":{"./*":"./*"}}',
    );
    const receipt = at("started", "addon.json");
    writeFileSync(
      path.join(modules, "prebuild-install", "bin.js"),
      `require("fs").writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.env));`,
    );
    const load = `import(${JSON.stringify(path.join(path.dirname(cli), "share.ts"))})
      .then((m) => m.importRTC()).catch(() => {}).finally(() => process.exit(0))`;
    spawnSync(bun, ["-e", load], { cwd: project(), env: userEnv(), timeout: 30_000 });
    const env = JSON.parse(readFileSync(receipt, "utf8"));
    for (const name of NOT_THE_USERS) expect(env, name).not.toHaveProperty(name);
    expect(env.USER_KEY).toBe("from-user");
  });
});
