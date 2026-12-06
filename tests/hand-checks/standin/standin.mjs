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
