// What the binary printed in the cases of rs/parity/known.mjs, for run.mjs.
//
//   node recorded.mjs --listen <file> <command…>   run the command, add what it says to the file
//   node recorded.mjs --say <file> <argument…>     say what the file has for these arguments
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const [mode, file, ...rest] = process.argv.slice(2);
let said;
if (mode === "--listen") {
  // env NAME=value binary argument…
  const [program, ...args] = rest;
  const { status, stdout, stderr } = spawnSync(program, args, { encoding: "utf8" });
  said = { stdout, stderr, status };
  fs.appendFileSync(file, JSON.stringify({ args: args.slice(2), ...said }) + "\n");
} else {
  said = JSON.parse(fs.readFileSync(file, "utf8"))[rest.join(" ")];
}
if (!said) {
  console.error(`nothing recorded for: ${rest.join(" ")}`);
  process.exit(99);
}
fs.writeSync(1, said.stdout);
fs.writeSync(2, said.stderr);
process.exitCode = said.status;
