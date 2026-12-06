#!/usr/bin/env node
// The stand-in for the agent CLI `claude` in the hand checks. It contacts
// nothing. It appends one JSON line to standin.log in its working directory
// (its pid, its parent's pid and, on Linux and macOS, the parent's command
// name, the arguments, whether HAND_CHECK_DUMMY reached it, and which
// entries of its PATH hold a bun: their positions and the number of entries,
// never the PATH itself), prints
// claude's ready line, and then:
//   - when a file `hold` is in its working directory: waits until a file
//     `release` appears there (15 minutes at most), the long-running session
//     of check H5;
//   - else: exits after 2 seconds.
// It exits 0.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let parentComm = null;
if (process.platform !== "win32") {
  try {
    parentComm = execFileSync("ps", ["-o", "comm=", "-p", String(process.ppid)], { encoding: "utf8" }).trim();
  } catch {}
}
// Where bun is on this process's PATH (check H4: a service whose PATH has no
// bun, and what the hand-back appended to it).
const entries = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter);
const bunNames = process.platform === "win32" ? ["bun.exe", "bun.cmd", "bun"] : ["bun"];
const bunAt = entries.flatMap((dir, i) => (dir && bunNames.some((n) => fs.existsSync(path.join(dir, n))) ? [i] : []));
// What kind of place each of them is (never the path): `BUN_INSTALL` (its
// bin), `home` (~/.bun/bin), `bun-global` (a bin beside install/global/
// node_modules: bun's global layout, candidate 3 of SPEC 4.4), or `other`.
const same = (x, y) => (process.platform === "win32" ? path.resolve(x).toLowerCase() === path.resolve(y).toLowerCase() : path.resolve(x) === path.resolve(y));
const bunKinds = bunAt.map((i) => {
  const dir = entries[i];
  if (process.env.BUN_INSTALL && same(dir, path.join(process.env.BUN_INSTALL, "bin"))) return "BUN_INSTALL";
  if (same(dir, path.join(os.homedir(), ".bun", "bin"))) return "home";
  if (fs.existsSync(path.join(dir, "..", "install", "global", "node_modules"))) return "bun-global";
  return "other";
});
// Windows, when a file `chain` is in its working directory (check H4): the
// processes it was started through, from its parent up, each as its base
// name and what kind of place it lies in (never the path): `commands` (a
// launcher's commands directory, the native ay), `bun-global` (a bin beside
// install/global/node_modules: bun's global layout), `home` (~/.bun/bin), or
// `other`.
let chain = null;
if (process.platform === "win32" && fs.existsSync("chain")) {
  try {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress"],
      { encoding: "utf8", timeout: 60_000, windowsHide: true },
    );
    const procs = new Map([].concat(JSON.parse(raw)).map((p) => [p.ProcessId, p]));
    const kind = (file) => {
      if (!file) return "unknown";
      const dir = path.dirname(file);
      if (/[\\/]commands-[^\\/]*$/i.test(dir)) return "commands";
      if (same(dir, path.join(os.homedir(), ".bun", "bin"))) return "home";
      if (fs.existsSync(path.join(dir, "..", "install", "global", "node_modules"))) return "bun-global";
      return "other";
    };
    chain = [];
    let pid = process.ppid;
    for (let i = 0; i < 10 && procs.has(pid); i++) {
      const p = procs.get(pid);
      chain.push(`${p.Name}:${kind(p.ExecutablePath)}`);
      pid = p.ParentProcessId;
    }
  } catch (e) {
    chain = [`error:${String(e?.message ?? e).slice(0, 80)}`];
  }
}
fs.appendFileSync(
  "standin.log",
  JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    parentComm,
    argv: process.argv.slice(2),
    dummy: process.env.HAND_CHECK_DUMMY ?? null,
    pathEntries: entries.length,
    bunAt,
    bunKinds,
    bunInstall: Boolean(process.env.BUN_INSTALL),
    chain,
    at: Date.now(),
  }) + "\n",
);
process.stdout.write("? for shortcuts\n");

const hold = fs.existsSync("hold");
const deadline = Date.now() + (hold ? 15 * 60_000 : 2_000);
const tick = () => {
  if ((hold && fs.existsSync("release")) || Date.now() >= deadline) process.exit(0);
  setTimeout(tick, 100);
};
tick();
