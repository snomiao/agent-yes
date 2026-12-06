// Temporary probe: which bun-pty spawns work on this machine.
import { spawn } from "bun-pty";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
const pkgDir = dirname(require.resolve("bun-pty/package.json"));
const rel = join(pkgDir, "rust-pty", "target", "release");
console.log("arch", process.arch, "bun", Bun.version, "pkg", require("bun-pty/package.json").version);
for (const f of ["rust_pty.dll", "rust_pty_arm64.dll"]) console.log(f, existsSync(join(rel, f)));
const standin = process.argv[2];
const cases: [string, string, string[], any][] = [
  ["cmd bare, no env", "cmd.exe", ["/c", "echo hi"], {}],
  ["cmd full, no env", "C:\\Windows\\System32\\cmd.exe", ["/c", "echo hi"], {}],
  ["cmd full, env", "C:\\Windows\\System32\\cmd.exe", ["/c", "echo hi"], { env: { ...process.env } }],
  ["cmd full, env, cwd", "C:\\Windows\\System32\\cmd.exe", ["/c", "echo hi"], { env: { ...process.env }, cwd: process.cwd(), cols: 80, rows: 24, name: "xterm-256color" }],
  ["standin, no env", standin, ["--version"], {}],
  ["standin, env", standin, ["--version"], { env: { ...process.env }, cwd: process.cwd(), cols: 80, rows: 24 }],
];
for (const [label, file, args, opts] of cases) {
  try {
    const p = spawn(file, args, opts);
    let out = "";
    p.onData((d: string) => (out += d));
    const code = await new Promise<number>((r) => { p.onExit((e: any) => r(e.exitCode)); setTimeout(() => r(-999), 8000); });
    console.log(`OK   ${label}: pid ${p.pid} exit ${code} out ${JSON.stringify(out.slice(-80))}`);
  } catch (e: any) {
    console.log(`FAIL ${label}: ${e?.message}`);
  }
}
process.exit(0);
