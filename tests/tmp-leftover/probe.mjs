#!/usr/bin/env node
// TEMPORARY (removed before review): does an npm update on Windows leave
// node_modules\.agent-yes-<hash> behind while agent-yes runs, and which
// process holds bun-pty's rust_pty.dll?
//
//   node probe.mjs <old: agent-yes@x.y.z | path of a .tgz> <new version> <external|updater>
//
// Installs <old> with npm into a prefix of its own, starts session 1
// (`ay claude`, held by the stand-in) and `ay serve`, lists every process
// that has rust_pty.dll loaded (with its ancestry, named by the command that
// started it), then updates to <new>: `external` with `npm i -g`, `updater`
// by naming <new> in the update cache and running a second `ay claude`
// (agent-yes's own updater). While the update runs the holders are sampled.
// Afterwards: what is left in node_modules, now and after every process ended.
// Exit 1 when something is left and EXPECT_CLEAN=1.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const [oldSpec, newVersion, mode] = process.argv.slice(2);
if (!oldSpec || !newVersion || !["external", "updater"].includes(mode)) throw new Error("usage");

const W = path.join(process.env.RUNNER_TEMP ?? fs.mkdtempSync("nwl-"), "nwl");
fs.rmSync(W, { recursive: true, force: true });
const d = (...p) => {
  const x = path.join(W, ...p);
  fs.mkdirSync(x, { recursive: true });
  return x;
};
const home = d("home");
d("home", "AppData", "Roaming");
d("home", "AppData", "Local");
const prefix = d("npm");
const bin = d("bin");

const env = {};
for (const [k, v] of Object.entries(process.env)) {
  const u = k.toUpperCase();
  if (/^(BUN_|NODE_|AGENT_YES_|RUSTIFY_|NPM_CONFIG_)/.test(u) || u === "VERBOSE" || u === "DEBUG") continue;
  env[k] = v;
}
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(home, "AppData", "Local"),
  npm_config_prefix: prefix,
  npm_config_cache: d("npm-cache"),
  TERM: "xterm-256color",
});
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
env[pathKey] = [prefix, bin, env[pathKey]].join(path.delimiter);

const log = (...a) => console.log(...a);
const sh = (line, cwd, timeout = 300) => {
  log(`\n$ ${line}   (in ${path.basename(cwd)})`);
  const r = spawnSync("cmd.exe", ["/d", "/s", "/c", line], { cwd, env, encoding: "utf8", timeout: timeout * 1000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\r/g, "");
  log(out.trimEnd());
  log(`[exit ${r.status}${r.error ? ` ${r.error.code}` : ""}]`);
  return out;
};
const writeCache = (v) => {
  const dir = d("home", ".cache", "agent-yes");
  fs.writeFileSync(path.join(dir, "update-check.json"), JSON.stringify({ checkedAt: Date.now(), latestVersion: v }));
};
const nm = path.join(prefix, "node_modules");
const leftovers = () =>
  fs.existsSync(nm) ? fs.readdirSync(nm).filter((n) => n.startsWith(".agent-yes-")) : [];
const filesIn = (dir) => {
  const out = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, e.name);
      if (e.isDirectory()) walk(q);
      else out.push(path.relative(dir, q));
    }
  };
  walk(dir);
  return out;
};
const installed = () => JSON.parse(fs.readFileSync(path.join(nm, "agent-yes", "package.json"), "utf8")).version;

// Which processes have rust_pty.dll loaded, and what started each of them.
const roots = new Map(); // pid of a cmd.exe this script started -> its role
const holders = () => {
  const ps = `
$h = @(Get-Process | ForEach-Object { $p = $_; try { $m = $p.Modules | Where-Object { $_.ModuleName -ieq 'rust_pty.dll' } | Select-Object -First 1; if ($m) { [pscustomobject]@{ pid = $p.Id; dll = $m.FileName } } } catch {} })
$all = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; name = $_.Name } })
[pscustomobject]@{ holders = $h; procs = $all } | ConvertTo-Json -Depth 4 -Compress`;
  const j = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8" }));
  const procs = new Map((j.procs ?? []).map((p) => [p.pid, p]));
  return (j.holders ?? []).map((h) => {
    const chain = [];
    let role = "not started by this probe";
    for (let pid = h.pid, n = 0; pid && n < 12; n++) {
      const p = procs.get(pid);
      if (!p) break;
      chain.push(`${p.name}(${p.pid})`);
      if (roots.has(pid)) {
        role = roots.get(pid);
        break;
      }
      pid = p.ppid;
    }
    return { role, chain: chain.join(" <- "), dll: path.relative(prefix, h.dll) };
  });
};
const showHolders = (when) => {
  const hs = holders();
  log(`\n--- processes holding rust_pty.dll ${when}: ${hs.length}`);
  for (const h of hs) log(`  [${h.role}] ${h.chain}  dll: ${h.dll}`);
  return hs;
};
const start = (role, line, cwd, outFile) => {
  const out = fs.openSync(outFile, "w");
  const c = spawn("cmd.exe", ["/d", "/s", "/c", line], { cwd, env, stdio: ["pipe", out, out] });
  roots.set(c.pid, role);
  log(`\n--- [${role}] started in the background: ${line}`);
  return c;
};
const until = async (cond, sec) => {
  for (let i = 0; i < sec * 2; i++) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return cond();
};

// The stand-in claude.exe.
execFileSync("bun", ["build", "--compile", path.join(here, "standin.mjs"), "--outfile", path.join(bin, "claude.exe")], {
  stdio: "inherit",
});

const work = d("w");
sh(`npm i -g ${oldSpec}`, work, 600);
const N = installed();
writeCache(N);
sh("ay --version", work);
sh("ay claude", d("warm"), 300);

const s1 = d("s1");
fs.writeFileSync(path.join(s1, "hold"), "");
const session1 = start("session 1: ay claude", "ay claude", s1, path.join(W, "s1.out"));
const s1up = await until(() => fs.existsSync(path.join(s1, "standin.log")), 180);
log(`session 1's agent started: ${s1up}`);
// `ay serve` output is not shown: it may hold a token.
const serve = start("ay serve", "ay serve --port 18761", d("sv"), path.join(W, "serve.out"));
await new Promise((r) => setTimeout(r, 20_000));
const before = showHolders("before the update (session 1 and ay serve running)");

const seen = new Map();
let updating = true;
const sampler = (async () => {
  while (updating) {
    try {
      for (const h of holders()) seen.set(`${h.role} | ${h.chain} | ${h.dll}`, h);
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
})();
if (mode === "external") {
  sh(`npm i -g agent-yes@${newVersion}`, work, 600);
} else {
  writeCache(newVersion);
  const s2 = d("s2");
  const updater = start("updater: 2nd ay claude", "ay claude", s2, path.join(W, "s2.out"));
  await new Promise((r) => updater.on("exit", r));
  log(fs.readFileSync(path.join(W, "s2.out"), "utf8").replace(/\r/g, "").trimEnd());
}
updating = false;
await sampler;
log(`\n--- processes seen holding rust_pty.dll while the update ran: ${seen.size}`);
for (const k of seen.keys()) log(`  ${k}`);
showHolders("after the update");

const left1 = leftovers();
log(`\n--- installed: ${installed()} (was ${N}); left in node_modules right after the update: ${JSON.stringify(left1)}`);
for (const l of left1) log(`  ${l}: ${filesIn(path.join(nm, l)).slice(0, 10).join(", ")}`);

fs.writeFileSync(path.join(s1, "release"), "");
await until(() => session1.exitCode !== null, 60);
log(`session 1 exit: ${session1.exitCode}`);
spawnSync("taskkill", ["/T", "/F", "/PID", String(serve.pid)]);
await until(() => serve.exitCode !== null, 30);
await new Promise((r) => setTimeout(r, 3000));
showHolders("after every process ended");
const left2 = leftovers();
log(`--- left in node_modules after every process ended: ${JSON.stringify(left2)}`);

const verdict = left1.length || left2.length ? "LEFTOVER" : "CLEAN";
const held = before.map((h) => h.role).join(", ") || "none";
const line = `RESULT ${verdict} old=${oldSpec.includes("@") ? oldSpec : `packed ${N}`} new=${newVersion} mode=${mode}; rust_pty.dll held before the update by: ${held}; during: ${[...new Set([...seen.values()].map((h) => h.role))].join(", ") || "none"}; left: ${JSON.stringify(left1)}`;
log(`\n${line}`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
process.exit(verdict === "LEFTOVER" && process.env.EXPECT_CLEAN === "1" ? 1 : 0);
