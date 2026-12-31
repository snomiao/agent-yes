/**
 * bun puts a project's .env files into process.env (ts/ownEnv.ts). So what `ay`
 * starts for itself gets `env: ownEnv()`, what it asks for goes through
 * ownFetch, and it looks for programs with ownWhich. One forgotten call undoes
 * that, and no other test would show it. This one reads the sources. The calls
 * that do something else are listed here, each with its reason.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO = path.resolve(import.meta.dirname, "..");

const AGENT = "an agent gets the directory's values";
const SELF = "ay itself, with selfEnv";
const GIVEN = "its caller gives the environment";
const INSTALL = "ownInstall's or runClean's";

/** Text in the call, and why it does not get ownEnv. */
const PROGRAMS: Record<string, Record<string, string>> = {
  "ts/agentVersions.ts": { "(file, args, { timeout: 8000,": "ownEnv, if its caller gives none" },
  "ts/box/credentials.ts": { "env: o.env": GIVEN },
  "ts/box/dockerBackend.ts": { "env: this.env": "ownEnv, with docker's own PATH" },
  "ts/box/run.ts": {
    "env: backend.env ?? ownEnv()": "ownEnv either way",
    "(file, args,": "docker, with the env of its backend",
  },
  "ts/cli.ts": { "(rustBinary, rustArgs,": AGENT },
  "ts/cmdDsh.ts": {
    'cmd[0] === "bunx" ? bunxEnv() : agentEnv(': AGENT,
    DSH_TUI_BIN: GIVEN,
    "[...prefix, ...rest]": GIVEN,
  },
  "ts/core/spawner.ts": {
    "(niced.file, niced.args, ptyOptions)": AGENT,
    "env: own.env": INSTALL,
    "(...args)": "the function above it",
  },
  "ts/ext/hub.ts": { "...ayCmd()": SELF },
  "ts/fleetRuntime.ts": { "[entry, ...args]": SELF },
  "ts/index.ts": { restartPtyOptions: AGENT, restorePtyOptions: AGENT },
  "ts/ownEnv.ts": { '"-e", code': INSTALL },
  "ts/parentPingSend.ts": { "AGENT_YES_PID: String(opts.selfWrapperPid)": SELF },
  "ts/rustBinary.ts": {
    "(command, args, { cwd, env,": "ownEnv, if its caller gives none",
  },
  "ts/schedulesCli.ts": { "(cmd!, [...pre, ...args]": SELF },
  "ts/serve.ts": {
    "(query, {": INSTALL,
    "env: own.env": INSTALL,
    "env: opts.env ?? liveEnv()": "liveEnv is ownEnv",
    "...ayrsServeEnv()": SELF,
    "restartArgv, {": SELF,
    "hookArgv, {": AGENT,
    "agentArgv, {": "ay itself: env is selfEnv, of what the agent then gets",
  },
  "ts/share.ts": { "env: own.env": INSTALL },
  "ts/shareCmd.ts": {
    "env: env ?? liveEnv()": "liveEnv is ownEnv",
    "[ayrs, ...args]": "ayrsServeEnv, which is selfEnv, without the room's secret",
  },
  "ts/spawnHiddenDetached.ts": { "env: opts.env": GIVEN, "opts as Parameters": GIVEN },
  "ts/stream/claude.ts": { '(opts.binary ?? "claude"': AGENT },
  "ts/stream/detach.ts": {
    "spawn(options.entry, options.args,": AGENT,
    "[options.entry, ...options.args]": SELF,
  },
  "ts/stream/runner.ts": { "env: stripClaudeSessionPin(": AGENT },
  "ts/subcommands.ts": {
    '"send-drain"': SELF,
    "(cmd!, [...pre, ...args]": SELF,
    "...agentYesCommand(": SELF,
  },
  "ts/usageCli.ts": { "(cmd, args, { cwd: start.cwd,": SELF },
  "ts/versionChecker.ts": { "(installCmd, {": INSTALL, "AGENT_YES_UPDATED: version": SELF },
  "ts/wake.ts": { "spawn(command[0]!": SELF },

  "rs/src/cli.rs": { "&self.target": SELF },
  "rs/src/cli_control.rs": { "&exe": "the Rust runner of an agent" },
  "rs/src/context.rs": { "&launcher": SELF },
  "rs/src/front_door_os.rs": { "(&self.program)": SELF, 'OsStr::new("ay")': SELF },
  "rs/src/hot_upgrade.rs": { exe: "the Rust runner of an agent, which goes on as it is" },
  "rs/src/js_fallback.rs": { program: "the JavaScript, for which hand_back holds all back" },
  "rs/src/serve/control.rs": { program: "ay itself: serve has held back what is not the user's" },
  "rs/src/serve/ws.rs": { program: "as_user, which gives it own_env" },
  "rs/src/stream/runner.rs": { "&binary": AGENT },
  "rs-tray/src/main.rs": { '"ay"': "ts/trayApp.ts starts the tray with ownEnv" },
};

/** The files that run in a browser, or in a page. */
const IN_A_PAGE = /(^|\/)(browser|callbackCore|landing|guide|bridge|bridgehost)\.ts$/;

function files(dir: string, kind: RegExp): string[] {
  const entries = readdirSync(path.join(REPO, dir), { withFileTypes: true });
  const found = entries.flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "tests" ? [] : files(file, kind);
    return kind.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name) ? [file] : [];
  });
  return found.sort(); // bun does not sort what is in a directory
}

/** What of `file` is run: no comments, and no tests at the end of a Rust file. */
function code(file: string): string {
  const text = readFileSync(path.join(REPO, file), "utf8").replaceAll("\r\n", "\n");
  const [shipped] = file.endsWith(".rs")
    ? text.split(/^#\[cfg\(test\)\]\n(?:mod|pub mod) /m)
    : [text];
  return shipped!.replace(/\/\*[\s\S]*?\*\/|(?<=^|[\s;{(])\/\/[^\n]*/g, "");
}

/** The calls in `text` that `start` finds, with their arguments, on one line each. */
function calls(text: string, start: RegExp): string[] {
  return [...text.matchAll(start)].flatMap((m) => {
    let depth = 0;
    let end = m.index + m[0].length - 1;
    do {
      if ("([{".includes(text[end]!)) depth++;
      if (")]}".includes(text[end]!)) depth--;
    } while (++end < text.length && depth > 0);
    // `fetch(req): Response {` in an object is no call: a server answers with it.
    if (/^\s*(:\s*\w[\w\s<>|,.[\]]*)?\{/.test(text.slice(end, end + 200))) return [];
    return [text.slice(m.index, end).replace(/\s+/g, " ")];
  });
}

const IMPORTED =
  /(?:import|const) (\{[^{}]*\}) (?:from|= await import\()\s?"(?:node:)?(?:child_process|execa)"/g;
/** The names by which `text` starts programs: also its own for those of child_process and execa. */
function starters(text: string): string[] {
  const names = new Set(["spawn", "spawnSync", "spawnHiddenDetached", "execReplace"]);
  for (const [, list] of text.matchAll(IMPORTED))
    for (const [, name, own] of list!.matchAll(
      /(?<=[{,]\s*)(\w+)(?:(?: as |: )(\w+))?\s*(?=[,}])/g,
    ))
      if (name !== "parseCommandString") names.add(own ?? name!);
  // Handed on as a value: `run = spawnSync`, `const exec = promisify(execFile)`.
  const known = [...names].join("|");
  const again = new RegExp(
    `(\\w+)(?:\\??: typeof \\w+)? = (?:promisify\\()?(?:${known})\\b(?!\\()`,
    "g",
  );
  for (const [, name] of text.matchAll(again)) names.add(name!);
  return [...names];
}
const runs = (text: string) =>
  new RegExp(
    String.raw`(?<![\w$.]|function |private |async )(?:(?:Bun|pty|adapter)\.)?` +
      String.raw`(?:${starters(text).join("|")})\((?!opts: |options: )`,
    "g",
  );
const OWN_TS =
  /\.\.\.outsideProject\(\)|env: (\{ (LC_ALL: "C", )?\.\.\.)?(ownEnv|liveEnv|gitEnv|gitCleanEnv)\(/;
const RUN_RS = /(\w+\(\s*(&mut )?)?(std::process::|tokio::process::)?Command::new\(/g;
const OWN_RS = /^(own_env|in_home)\(/;
/** Ways to start a program under which `starters` would not find it. */
const UNSEEN =
  /["'`](?:node:)?(?:child_process|execa)["'`]|\bBun\.\$|=\s*(?:globalThis\.)?Bun\s*[;,)]/g;

/** What `text` asks for with bun's own fetch or WebSocket, hands on to ask with, or could ask with. */
function requests(text: string): string[] {
  const others =
    /\b(?:globalThis|window|self|Bun)\.(?:fetch|WebSocket)\b|\bnew WebSocket\(|typeof fetch|(?<=[=?:(,{[]\s*)fetch(?=\s*[,;)\]}])/g;
  const modules =
    /(?:\bfrom |\bimport |(?:\bimport|\brequire|\))\()["'](?:node:)?(?:https?|http2|undici)["']/g;
  const found = [...(text.match(others) ?? []), ...(text.match(modules) ?? [])];
  return [...calls(text, /(?<![\w$."'-])fetch\(/g), ...found];
}
/** All of process.env, for something else. */
const ALL =
  /\.\.\.process\.env\b(?!\.)|Object\.assign\((?!process\.env)[^;]*?\bprocess\.env\b(?!\.)|structuredClone\(process\.env\)/g;
/** Ways to start a program in Rust under which RUN_RS would not find it. */
const UNSEEN_RS = /\bCommand as \w+|\bprocess::(?:\*|\{[^}]*\bself\b)|\bprocess as \w+/g;

/** The calls of `all` that neither `own` nor the list allows, and what the list has in vain. */
function check(all: Map<string, string[]>, own: RegExp): { wrong: string[]; unused: string[] } {
  const wrong: string[] = [];
  const unused: string[] = [];
  for (const [file, found] of all) {
    const others = found.filter((call) => !own.test(call));
    for (const call of found)
      if (call.startsWith("execa") && !call.includes("extendEnv: false"))
        wrong.push(`${file}: adds process.env: ${call}`);
    const listed = Object.entries(PROGRAMS[file] ?? {});
    for (const call of others) {
      const reason = listed.find(([text]) => call.includes(text))?.[1];
      const self = /\b(selfEnv|ayrsServeEnv)\(\)/.test(call);
      if (!reason || (file.endsWith(".ts") && self !== (reason === SELF)))
        wrong.push(`${file}: ${call}`);
      // Without `env` Bun.spawn gives the values of the .env file, but not their marks.
      else if (call.startsWith("Bun.") && !/\b(env|opts)\b/.test(call))
        wrong.push(`${file}: no env: ${call}`);
    }
    for (const [text] of listed)
      if (!others.some((call) => call.includes(text))) unused.push(`${file}: ${text}`);
  }
  return { wrong, unused };
}

const ts = files("ts", /\.tsx?$/).filter((file) => !IN_A_PAGE.test(file));
const sources = new Map(ts.map((file) => [file, code(file)]));
const rust = [...files("rs/src", /\.rs$/), ...files("rs-tray/src", /\.rs$/)];

describe("what agent-yes starts and asks for", () => {
  it("is found in the sources", () => {
    const text = `import { execFile, spawn as start, type ChildProcess } from "node:child_process";
      const p = Bun.spawn(["ps", f(1)], { env: ownEnv(), cwd }); x.exec(y); start("a");
      const later = promisify(execFile); await later("b"); function f(run: typeof start = start) { run("c") }
      const { spawnSync: now } = await import("child_process"); now("d");`;
    const all = ['Bun.spawn(["ps", f(1)], { env: ownEnv(), cwd })', 'start("a")', 'later("b")'];
    expect(calls(text, runs(text))).toEqual([...all, 'run("c")', 'now("d")']);
    const asks = `Bun.serve({ async fetch(req: Request): Promise<Response> { return fetch(req) } });
      a ? fetch(b) : { c }; globalThis.fetch(d); new WebSocket(e); new globalThis.WebSocket(f);
      g({ fetch }); const h = fetch; ownFetch(i); type T = typeof fetch;
      import j from "node:https"; (await import('http')).get(k); l("http");`;
    expect(requests(asks)).toHaveLength(10);
    const unseen = `import * as a from "node:child_process"; import b from 'child_process';
      createRequire(c)("child_process"); await Bun.$\`d\`; const { spawn } = Bun;`;
    expect(unseen.match(UNSEEN)).toHaveLength(5);
    const handed = `f({ ...process.env }); Object.assign({ g }, process.env); structuredClone(process.env);
      Object.assign(process.env, h); Object.assign({}, process.env.HOME); f({ ...process.env.HOME });`;
    expect(handed.match(ALL)).toHaveLength(3);
    const rs = `use std::process::Command as Cmd; use std::process::*; use tokio::process as p;
      use std::process::{Command, Stdio}; use std::process::{self, Command};`;
    expect(rs.match(UNSEEN_RS)).toHaveLength(4);
    expect(ts.length).toBeGreaterThan(100);
  });

  it("starts programs with the user's own environment (TypeScript)", () => {
    const all = new Map([...sources].map(([file, text]) => [file, calls(text, runs(text))]));
    expect(check(all, OWN_TS)).toEqual({ wrong: [], unused: [] });
  });

  it("starts programs with the user's own environment (Rust)", () => {
    const all = new Map(rust.map((file) => [file, calls(code(file), RUN_RS)]));
    expect(check(all, OWN_RS)).toEqual({ wrong: [], unused: [] });
  });

  it("starts them in no other way", () => {
    for (const [file, text] of sources) {
      // At build time, in this repository.
      const others = file === "ts/postbuild.ts" ? ["Bun.$"] : [];
      const seen = text.replace(IMPORTED, "").replace(/\bimport type [^;]*;/g, "");
      expect(seen.match(UNSEEN) ?? [], file).toEqual(others);
    }
    for (const file of rust) expect(code(file).match(UNSEEN_RS) ?? [], file).toEqual([]);
  });

  it("gives the path of a program where the name is not enough on Windows", () => {
    // Not started on Windows, but for cargo in a checkout. `ay ext` builds in its own directory.
    const others = /^\w+\( ?"(cargo|codesign|id|mkfifo|ps|sh|stty|tar)"|cwd: dir\b/;
    const named = [...sources].flatMap(([file, text]) =>
      calls(text, runs(text))
        .filter((call) => /^\w+\( ?"[\w.-]+"/.test(call) && !others.test(call))
        .map((call) => `${file}: ${call}`),
    );
    // `ay box` is not for Windows. The others use programInPath (ts/windowsPrograms.ts).
    expect(named.filter((call) => !call.startsWith("ts/box/"))).toEqual([]);
  });

  it("makes every request with ownFetch and every WebSocket with ownSocket", () => {
    // Code for another process, which runClean starts with the user's environment.
    const elsewhere = /`fetch\(process\.argv\[1\]/g;
    for (const [file, text] of sources)
      if (file !== "ts/ownFetch.ts")
        expect(requests(text.replace(elsewhere, "")), file).toEqual([]);
  });

  it("makes requests in Rust only in the daemon, which holds back what is not the user's", () => {
    const client = /\bureq::|\breqwest::|\bconnect_async\b|\bhyper::client\b/;
    const asking = rust.filter((file) => client.test(code(file)));
    expect(asking).toEqual(["rs/src/serve/expose.rs", "rs/src/serve/share.rs"]);
    expect(code("rs/src/serve/cli.rs")).toContain("own_env::hold();");
  });

  it("looks for programs on the user's own PATH, and for the user's own ones", () => {
    const named = /\bBun\.which\(|process\.env\.(SHELL|EDITOR|VISUAL|BROWSER|PAGER)\b/;
    for (const [file, text] of sources)
      if (file !== "ts/ownEnv.ts") expect(text, file).not.toMatch(named);
  });

  it("hands all of process.env on to agents alone", () => {
    const found = [...sources].filter(([, text]) => text.match(ALL));
    expect(found.map(([file]) => file).sort()).toEqual(["ts/cmdDsh.ts", "ts/stream/runner.ts"]);
  });
});
