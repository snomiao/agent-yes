#!/usr/bin/env node
// Run one command line of the hand checks (tests/hand-checks/checks.sh).
//
//   node run.mjs --out FILE [--timeout SEC] [--pty] [--pid-file FILE] [--quiet] -- <command line>
//
// The command line goes to the shell a user types it into: `sh -c` on Linux
// and macOS, `cmd.exe /d /s /c` on Windows, so that cmd finds `ay.cmd` or
// `ay.exe` through PATHEXT as it does for a user. Its stdout and stderr go,
// merged and with carriage returns removed, to FILE (without terminal
// escapes) and to this process's stdout. --pty (Linux and macOS) starts it on a pseudo-terminal through
// tests/front-door/pty-run.py. On a timeout the whole process tree is killed
// and the exit code is 124. The child's exit code is this process's.
// --pid-file gets the child's pid (the shell's, or pty-run.py's child's).
// --quiet writes FILE only (for output that may hold a token).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let out = null;
let timeout = 180;
let pty = false;
let pidFile = null;
let quiet = false;
while (args.length && args[0] !== "--") {
  const a = args.shift();
  if (a === "--out") out = args.shift();
  else if (a === "--timeout") timeout = Number(args.shift());
  else if (a === "--pty") pty = true;
  else if (a === "--pid-file") pidFile = args.shift();
  else if (a === "--quiet") quiet = true;
  else throw new Error(`run.mjs: unknown option ${a}`);
}
args.shift();
const line = args.join(" ");
if (!out || !line) throw new Error("run.mjs: --out FILE -- <command line>");

const win = process.platform === "win32";
let child;
let ptyPidFile = null;
if (win) {
  child = spawn("cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
    windowsVerbatimArguments: true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
} else if (pty) {
  ptyPidFile = `${out}.ptypid`;
  const ptyRun = path.join(here, "..", "front-door", "pty-run.py");
  child = spawn("python3", [ptyRun, ptyPidFile, "sh", "-c", line], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
} else {
  child = spawn("sh", ["-c", line], { stdio: ["ignore", "pipe", "pipe"], detached: true });
}

const sink = fs.createWriteStream(out);
const write = (chunk) => {
  const text = chunk.toString("utf8").replace(/\r/g, "");
  // The file without terminal escapes, so that its lines can be matched.
  sink.write(text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[=>()][0-9A-Za-z]?/g, ""));
  if (!quiet) process.stdout.write(text);
};
child.stdout.on("data", write);
child.stderr.on("data", write);

const childPid = () => {
  if (ptyPidFile) {
    try {
      return Number(fs.readFileSync(ptyPidFile, "utf8").trim()) || child.pid;
    } catch {
      return child.pid;
    }
  }
  return child.pid;
};
if (pidFile) {
  // pty-run.py writes its child's pid at once; wait a moment for it.
  const t0 = Date.now();
  const writePid = () => {
    if (ptyPidFile && !fs.existsSync(ptyPidFile) && Date.now() - t0 < 5000) {
      setTimeout(writePid, 50);
      return;
    }
    fs.writeFileSync(pidFile, String(childPid()));
  };
  writePid();
}

function killTree() {
  if (win) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  for (const pid of [childPid(), child.pid]) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
}

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  write(`\n[run.mjs] timed out after ${timeout} s; killing the process tree\n`);
  killTree();
}, timeout * 1000);

let finished = false;
const finish = (code, signal) => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  sink.end(() => {
    if (timedOut) process.exit(124);
    process.exit(code ?? (signal ? 128 : 1));
  });
};
child.on("close", finish);
// A daemon that the command starts (oxmgr's, pm2's) can inherit the output
// pipes and hold them open for as long as it lives, so that "close" never
// comes: 5 s after the command itself has exited, its output is taken as
// complete.
child.on("exit", (code, signal) => {
  setTimeout(() => finish(code, signal), 5000);
});
