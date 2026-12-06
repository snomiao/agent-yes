#!/usr/bin/env node
// The stand-in for the agent CLI `claude` in the hand checks. It contacts
// nothing. It appends one JSON line to standin.log in its working directory
// (its pid, its parent's pid and, on Linux and macOS, the parent's command
// name, the arguments, and whether HAND_CHECK_DUMMY reached it), prints
// claude's ready line, and then:
//   - when a file `hold` is in its working directory: waits until a file
//     `release` appears there (15 minutes at most), the long-running session
//     of check H5;
//   - else: exits after 2 seconds.
// It exits 0.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

let parentComm = null;
if (process.platform !== "win32") {
  try {
    parentComm = execFileSync("ps", ["-o", "comm=", "-p", String(process.ppid)], { encoding: "utf8" }).trim();
  } catch {}
}
fs.appendFileSync(
  "standin.log",
  JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    parentComm,
    argv: process.argv.slice(2),
    dummy: process.env.HAND_CHECK_DUMMY ?? null,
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
