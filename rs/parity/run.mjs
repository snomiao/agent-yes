#!/usr/bin/env node
// Runs rs/parity.json: the binary against the TypeScript, on Linux and macOS.
//
//   node rs/parity/run.mjs --runner <parity.mjs> [--native <binary>] [--record] [-- <option for parity.mjs>…]
//
// <parity.mjs> is rustify's runner (templates/parity/parity.mjs), <binary> the
// built `agent-yes`. With a binary there are three runs: the binary against
// the TypeScript; the binary alone, which must hand back exactly the cases
// marked `handback`; and the known differences (rs/parity/known.mjs), which must
// still be there and print what rs/parity/known.json says (--record writes that
// file from the binary). Without one, the TypeScript runs against itself: what fails
// then is a case that is not repeatable. Build dist/ first.
//
// The agents of the cases are stand-ins this script starts (`sleep`, holding a
// FIFO) and stops. The binary runs under the name the command has when it is
// installed, from a directory of its own. Everything lives in one temporary
// directory; no real HOME, registry or agent is looked at.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import known from "./known.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const SPEC = path.join(HERE, "..", "parity.json");
const KNOWN = path.join(HERE, "known.json");

const argv = process.argv.slice(2);
const split = argv.includes("--") ? argv.indexOf("--") : argv.length;
const extra = argv.slice(split + 1);
const option = (name) => {
  const at = argv.slice(0, split).indexOf(name);
  return at < 0 ? undefined : path.resolve(argv[at + 1] ?? "");
};
const runner = option("--runner");
const native = option("--native");
if (!runner || process.platform === "win32") {
  console.error(
    "usage (Linux, macOS): node rs/parity/run.mjs --runner <parity.mjs> [--native <binary>] [-- …]",
  );
  process.exit(2);
}
execFileSync(process.execPath, [path.join(HERE, "cases.mjs"), "--check"], { stdio: "inherit" });

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ay-parity-")));
const standIns = {};
let failed = false;
try {
  const fifos = { none: path.join(work, "none.stdin") };
  execFileSync("mkfifo", [fifos.none]);
  // r1 to r24: as many as rs/parity/cases.mjs has MANY.
  const many = Array.from({ length: 24 }, (_, i) => `r${i + 1}`);
  for (const name of ["a", "b", "c", ...many]) {
    fifos[name] = path.join(work, `${name}.stdin`);
    execFileSync("mkfifo", [fifos[name]]);
    const child = spawn("sh", ["-c", 'exec sleep 86400 3<>"$1"', "sh", fifos[name]], {
      stdio: "ignore",
      env: { PATH: process.env.PATH },
    });
    standIns[name] = child;
  }
  // Let each `sh` become its `sleep`.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);

  const start = Date.now();
  const fill = (text) =>
    text.replace(/\{\{(\w+):([^}]*)\}\}/g, (all, kind, of) => {
      if (kind === "pid") return String(standIns[of]?.pid ?? all);
      if (kind === "fifo") return fifos[of] ?? path.join(work, "no-such.stdin");
      if (kind === "ms") return String(start + Number(of) * 1000);
      if (kind === "env") return process.env[of] ?? "";
      if (kind === "s") return String((start + Number(of) * 1000) / 1000 + 0.0004321);
      return all;
    });
  const spec = JSON.parse(fs.readFileSync(SPEC, "utf8"));
  const write = (name, cases) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, fill(JSON.stringify({ ...spec, cases })));
    return file;
  };
  // An installed package: a checkout (with .git) runs ts/ instead of dist/, and
  // the binary answers nothing itself for one.
  const root = path.join(work, "agent-yes");
  fs.mkdirSync(root);
  for (const name of [
    "package.json",
    "default.config.yaml",
    "agent-yes.config.schema.json",
    "dist",
  ])
    fs.cpSync(path.join(REPO, name), path.join(root, name), { recursive: true });
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"));
  // The binary answers for a package of its own version only, and a pull
  // request's binaries are built as <version>-ci.<n>.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  if (native) {
    const env = { PATH: process.env.PATH, HOME: work };
    const said = execFileSync(native, ["--version"], { cwd: work, env, encoding: "utf8" });
    pkg.version = said.trim().split(/\s+/)[1].replace(/^v/, "");
  }
  const manifest = JSON.stringify(pkg, null, 2);
  fs.writeFileSync(path.join(root, "package.json"), manifest);
  const ts = `bun "${path.join(root, "dist", "agent-yes.js")}"`;
  // Its output goes to files: the runner exits as soon as it is done, and what
  // a pipe has not taken by then (a long difference fills one) would be lost.
  const run = (file, ...args) => {
    const said = ["stdout", "stderr"].map((name) => path.join(work, `runner.${name}`));
    const to = said.map((name) => fs.openSync(name, "w"));
    const all = [runner, "--cases", file, ...args, ...extra];
    const { status } = spawnSync(process.execPath, all, { cwd: work, stdio: ["ignore", ...to] });
    to.forEach((fd) => fs.closeSync(fd));
    const [stdout, stderr] = said.map((name) => fs.readFileSync(name, "utf8"));
    return { status, stdout, stderr };
  };
  const say = (title, { status, stdout, stderr }) => {
    const lines = `${stdout}${stderr}`.trimEnd().split("\n");
    const shown =
      extra.length || status !== 0
        ? lines.filter((l) => extra.length || !/^ {2}same /.test(l))
        : lines.slice(-1);
    console.log(`${title}\n${shown.join("\n")}\n`);
  };
  const report = (title, result) => {
    failed ||= result.status !== 0;
    say(title, result);
  };

  const cases = write("cases.json", spec.cases);
  if (!native) {
    report("TypeScript against TypeScript", run(cases, "--ts", ts, "--rs", ts));
  } else {
    // The names the installed package gives them (rs/src/front_door_os.rs).
    fs.copyFileSync(native, path.join(work, "agent-yes-native"));
    fs.chmodSync(path.join(work, "agent-yes-native"), 0o755);
    fs.symlinkSync("agent-yes-native", path.join(work, "ay"));
    const ay = `"${path.join(work, "ay")}"`;
    const rs = `env "AGENT_YES_PACKAGE_ROOT=${root}" ${ay}`;
    let compared = run(cases, "--ts", ts, "--rs", rs);
    const unlike = compared.stdout.matchAll(/^ {2}(?:DIFFER|BROKEN) {2}(.*?)(?: {2}\(.*)?$/gm);
    const names = Array.from(unlike, ([, name]) => name);
    // It says this at its end, so it has come to its end.
    const count = Number(compared.stdout.match(/^([0-9]+) of [0-9]+ case\(s\) differ$/m)?.[1]);
    if (names.length === count && count <= 5) {
      // Some cases let a thing happen after some seconds, and on a busy machine a
      // program can start later than that. A real difference is there again.
      say("These are run once more", compared);
      const again = spec.cases.filter(({ name }) => names.includes(name));
      compared = run(write("again.json", again), "--ts", ts, "--rs", rs);
    }
    report("The binary against the TypeScript", compared);

    // Which cases the binary answers itself: with a package whose JavaScript
    // only says that it was reached, a case that is handed back prints the
    // same as that JavaScript. (The runner's own --handback uses a package
    // that is not agent-yes, for which rs/src/front_door.rs hands back all.)
    const stub = path.join(work, "stub");
    fs.mkdirSync(path.join(stub, "dist"), { recursive: true });
    fs.writeFileSync(path.join(stub, "package.json"), manifest);
    fs.writeFileSync(
      path.join(stub, "dist", "agent-yes.js"),
      'console.log("reached the JavaScript");\n',
    );
    const js = `bun "${path.join(stub, "dist", "agent-yes.js")}"`;
    const verdicts = new Map();
    const reach = (file) => {
      const { stdout, stderr } = run(file, "--ts", js, "--rs", rs.replace(root, stub));
      const end = /^(?:all|[0-9]+ of) ([0-9]+) case\(s\) (?:behave the same|differ)$/m;
      const said = stdout.replace(end, "").split(/^ {2}(?=(?:same|DIFFER|BROKEN) )/m);
      for (const text of said.slice(1)) {
        const [, verdict, name, why] = text.match(/^(\w+) +(.*?)(?: {2}\(.*)?$([^]*)/m);
        verdicts.set(name, verdict === "BROKEN" ? why.trim() : verdict);
      }
      if (Number(stdout.match(end)?.[1]) === said.length - 1) return;
      failed = true;
      console.log(`The runner did not come to its end:\n${stdout}${stderr}`);
    };
    reach(cases);
    const broken = () =>
      Array.from(verdicts).filter(([, verdict]) => !["same", "DIFFER"].includes(verdict));
    // On a busy machine, as above.
    if (broken().length && broken().length <= 5) {
      const names = new Map(broken());
      console.log(`Run once more, for they did not come to their end:`);
      for (const [name, why] of names) console.log(`  ${name}: ${why}`);
      const again = spec.cases.filter(({ name }) => names.has(name));
      reach(write("reach-again.json", again));
    }
    const answers = { same: "handed back", DIFFER: "answered" };
    const chosen = spec.cases.filter(({ name }) => !extra.length || verdicts.has(name));
    const wrong = chosen
      .map(({ name, handback }) => [name, verdicts.get(name), handback ? "same" : "DIFFER"])
      .filter(([, verdict, due]) => verdict !== due);
    if (wrong.length || !chosen.length) {
      failed = true;
      console.log(
        "The binary answers other cases itself than rs/parity/cases.mjs says (`handback`):",
      );
      for (const [name, verdict = "was not run"] of wrong)
        console.log(`  ${name}: ${answers[verdict] ?? verdict}`);
    } else {
      const back = chosen.filter(({ handback }) => handback).length;
      console.log(
        `${chosen.length - back} case(s) answered by the binary, ${back} handed back, as the cases say`,
      );
    }

    // A --filter is about the cases above.
    if (!extra.length) {
      const knownCases = write("known-cases.json", known);
      const differ = run(knownCases, "--ts", ts, "--rs", rs);
      const count = differ.stdout.match(/^ {2}DIFFER /gm)?.length ?? 0;
      if (count === known.length)
        console.log(`${count} known difference(s) are as recorded in rs/parity/known.mjs`);
      else {
        failed = true;
        console.log("rs/parity/known.mjs is out of date; each of its cases should differ:");
        console.log(differ.stdout + differ.stderr);
      }

      // And how: the binary against a program that repeats what was recorded.
      const heard = path.join(work, "heard.jsonl");
      if (argv.slice(0, split).includes("--record")) {
        fs.writeFileSync(heard, "");
        const listen = `node "${path.join(HERE, "recorded.mjs")}" --listen "${heard}" ${rs}`;
        run(knownCases, "--ts", listen, "--rs", listen);
        const out = {};
        for (const line of fs.readFileSync(heard, "utf8").trimEnd().split("\n")) {
          let text = line;
          for (const [name, child] of Object.entries(standIns))
            text = text.replaceAll(String(child.pid), `{{pid:${name}}}`);
          text = text.replaceAll(String(start - 9000 * 1000), "{{ms:-9000}}");
          const { args, ...said } = JSON.parse(text);
          out[args.join(" ")] = said;
        }
        fs.writeFileSync(KNOWN, JSON.stringify(out, null, 2) + "\n");
        console.log(`recorded ${Object.keys(out).length} in ${KNOWN}`);
      }
      const recorded = path.join(work, "recorded.json");
      fs.writeFileSync(recorded, fill(fs.readFileSync(KNOWN, "utf8")));
      const said = `node "${path.join(HERE, "recorded.mjs")}" --say "${recorded}"`;
      report("The known differences as recorded", run(knownCases, "--ts", said, "--rs", rs));
    }
  }
} finally {
  for (const child of Object.values(standIns)) child.kill("SIGKILL");
  fs.rmSync(work, { recursive: true, force: true });
}
// Not `process.exit`: what a pipe has not taken yet would be lost.
process.exitCode = failed ? 1 : 0;
