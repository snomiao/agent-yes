import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getInstalledPackage } from "./versionChecker.ts";

// `ay serve install … --no-rust` must register the daemon WITH --no-rust: it
// is what keeps a TypeScript daemon on TypeScript, and with it its room file
// (`ay share rm` relies on it). The real CLI runs against a fake oxmgr on PATH
// in a throwaway home; no real manager, daemon or network is touched.

const cli = path.resolve(import.meta.dir, "cli.ts");
const shim = `#!${process.execPath}
import fs from "node:fs";
const file = process.env.TEST_MANAGER_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
if (args[0] === "--version") console.log("oxmgr 0.5.0");
if (args[0] === "list") console.log(JSON.stringify(state.oxmgr ? [{ name: "agent-yes" }] : []));
if (args[0] === "status" && state.oxmgr) console.log("Command: " + state.oxmgr.command + "\\nStatus: running");
if (args[0] === "start") state.oxmgr = { command: args[1] };
fs.writeFileSync(file, JSON.stringify(state));
process.exit(args[0] === "status" && !state.oxmgr ? 1 : 0);
`;

async function install(extra: string[]) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-no-rust-test-"));
  const bin = path.join(dir, "bin");
  const home = path.join(dir, "home");
  await mkdir(bin);
  await mkdir(home);
  await writeFile(path.join(home, "tray.hidden"), "");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version: getInstalledPackage().version }),
  });
  for (const name of ["oxmgr", "loginctl"]) {
    const target = path.join(bin, name);
    await writeFile(target, name === "loginctl" ? "#!/bin/sh\nexit 0\n" : shim);
    await chmod(target, 0o755);
  }
  const statePath = path.join(dir, "state.json");
  await writeFile(statePath, JSON.stringify({ calls: [], oxmgr: null }));
  try {
    const child = Bun.spawn(
      [process.execPath, cli, "serve", "install", "--port", String(server.port), ...extra],
      {
        env: {
          HOME: home,
          AGENT_YES_HOME: home,
          OXMGR_HOME: path.join(home, "oxmgr"),
          PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
          TEST_MANAGER_STATE: statePath,
          AGENT_YES_NO_PM_BOOTSTRAP: "1",
          AGENT_YES_DAEMON_MANAGER: "oxmgr",
          AGENT_YES_PORTLESS: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    // Drain the receipt privately (it would carry the synthetic token on a TTY).
    const [, , code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    return { code, command: (state.oxmgr?.command ?? "") as string };
  } finally {
    await server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("ay serve install --no-rust", () => {
  it("registers the daemon with --no-rust", async () => {
    const r = await install(["--no-rust"]);
    expect(r.code).toBe(0);
    expect(r.command).toContain(" serve ");
    expect(r.command).toContain("--no-rust");
  });

  it("and without it, registers none", async () => {
    const r = await install([]);
    expect(r.code).toBe(0);
    expect(r.command).toContain(" serve ");
    expect(r.command).not.toContain("--no-rust");
  });
});
