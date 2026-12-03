import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getInstalledPackage } from "./versionChecker.ts";

const cli = path.resolve(import.meta.dir, "cli.ts");
const shim = `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const file=process.env.TEST_MANAGER_STATE;
const state=JSON.parse(fs.readFileSync(file,"utf8"));
const manager=path.basename(process.argv[1]);
const args=process.argv.slice(2);
state.calls.push([manager,...args]);
let code=0;
if(args[0]==="--version") console.log(manager==="pm2"?"6.0.0":"oxmgr 0.5.0");
else if(manager==="pm2") {
 if(args[0]==="jlist") console.log(JSON.stringify(state.pm2?[{name:"agent-yes",pm2_env:state.pm2}]:[]));
 if(args[0]==="stop") {if(state.mode==="stop-fails")code=3;else if(state.pm2)state.pm2.status="stopped";}
 if(args[0]==="restart") {if(state.mode==="rollback-fails")code=5;else if(state.pm2)state.pm2.status="online";}
 if(args[0]==="delete") {if(state.mode==="delete-fails")code=6;else state.pm2=null;}
 if(args[0]==="save"&&state.mode==="save-fails")code=7;
} else if(manager==="oxmgr") {
 if(args[0]==="list") console.log(JSON.stringify(state.oxmgr?[{name:"agent-yes"}]:[]));
 if(args[0]==="status") {
  if(!state.oxmgr)code=1;else console.log("Command: "+state.oxmgr.command+"\\nStatus: "+state.oxmgr.status);
 }
 if(args[0]==="start") {
  if(state.mode==="start-fails"||state.mode==="rollback-fails")code=4;
  else state.oxmgr={command:args[1],status:state.mode==="exits-immediately"?"stopped":"running"};
 }
 if(args[0]==="stop"&&state.oxmgr)state.oxmgr.status="stopped";
 if(args[0]==="delete")state.oxmgr=null;
}
fs.writeFileSync(file,JSON.stringify(state));
process.exit(code);
`;

async function setup(mode: string, online = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-migration-test-"));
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
  for (const name of ["pm2", "oxmgr", "loginctl"]) {
    const target = path.join(bin, name);
    await writeFile(target, name === "loginctl" ? "#!/bin/sh\nexit 0\n" : shim);
    await chmod(target, 0o755);
  }
  const statePath = path.join(dir, "state.json");
  await writeFile(
    statePath,
    JSON.stringify({
      mode,
      calls: [],
      pm2: {
        args: [cli, "serve", "--http", "--port", String(server.port)],
        status: online ? "online" : "stopped",
        env: { AGENT_YES_TEST_SETTING: "synthetic" },
      },
      oxmgr: null,
    }),
  );
  const env = {
    HOME: home,
    AGENT_YES_HOME: home,
    OXMGR_HOME: path.join(home, "oxmgr"),
    PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
    TEST_MANAGER_STATE: statePath,
    AGENT_YES_NO_PM_BOOTSTRAP: "1",
    AGENT_YES_DAEMON_MANAGER: "oxmgr",
    AGENT_YES_PORTLESS: "0",
    LC_ALL: "en_US.UTF-8",
  };
  return {
    home,
    port: server.port,
    state: async () => JSON.parse(await readFile(statePath, "utf8")),
    mode: async (value: string) => {
      const state = JSON.parse(await readFile(statePath, "utf8"));
      state.mode = value;
      await writeFile(statePath, JSON.stringify(state));
    },
    install: async () => {
      const child = Bun.spawn([process.execPath, cli, "serve", "install"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      // Drain output privately: the installer receipt contains its synthetic token.
      const output = new Response(child.stdout).text();
      const errors = new Response(child.stderr).text();
      const code = await child.exited;
      await output;
      const error = await errors;
      return { code, error };
    },
    close: async () => {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(process.platform === "win32")("PM2 migration through the installer", () => {
  it("round-trips PM2's actual launcher shape before a verified replacement", async () => {
    const f = await setup("ok");
    try {
      expect((await f.install()).code).toBe(0);
      const state = await f.state();
      const start = state.calls.find((a: string[]) => a[0] === "oxmgr" && a[1] === "start");
      expect(start[2].split("serve").length - 1).toBe(1);
      expect(start[2].split(cli).length - 1).toBe(1);
      expect(start[2]).toContain(`--http --port ${f.port}`);
      expect(state.pm2).toBeNull();
      expect(state.oxmgr.status).toBe("running");
    } finally {
      await f.close();
    }
  }, 45000);

  it("does not start oxmgr after PM2 stop fails", async () => {
    const f = await setup("stop-fails");
    try {
      expect((await f.install()).code).toBe(3);
      const state = await f.state();
      expect(state.oxmgr).toBeNull();
      expect(state.pm2.status).toBe("online");
      expect(state.calls.some((a: string[]) => a[0] === "oxmgr" && a[1] === "start")).toBe(false);
    } finally {
      await f.close();
    }
  }, 45000);

  it.each([true, false])(
    "preserves the original PM2 run state on failed start (online=%s)",
    async (online) => {
      const f = await setup("start-fails", online);
      try {
        expect((await f.install()).code).toBe(4);
        const state = await f.state();
        expect(state.pm2.status).toBe(online ? "online" : "stopped");
        expect(state.calls.some((a: string[]) => a[0] === "pm2" && a[1] === "restart")).toBe(
          online,
        );
      } finally {
        await f.close();
      }
    },
    45000,
  );

  it("retains PM2 and rolls back if the registered replacement exits immediately", async () => {
    const f = await setup("exits-immediately");
    try {
      expect((await f.install()).code).toBe(1);
      const state = await f.state();
      expect(state.pm2.status).toBe("online");
      expect(state.oxmgr).toBeNull();
    } finally {
      await f.close();
    }
  }, 45000);

  it.each(["delete-fails", "save-fails"])(
    "reports %s and retries cleanup on the next install",
    async (mode) => {
      const f = await setup(mode);
      try {
        expect((await f.install()).code).toBe(mode === "delete-fails" ? 6 : 7);
        expect(await readFile(path.join(f.home, ".pm2-migration-pending"), "utf8")).toBe(
          "cleanup\n",
        );
        await f.mode("ok");
        expect((await f.install()).code).toBe(0);
        expect((await f.state()).pm2).toBeNull();
        expect(await Bun.file(path.join(f.home, ".pm2-migration-pending")).exists()).toBe(false);
      } finally {
        await f.close();
      }
    },
    45000,
  );

  it("reports rollback failure instead of claiming restoration", async () => {
    const f = await setup("rollback-fails");
    try {
      const result = await f.install();
      expect(result.code).toBe(5);
      expect(result.error).toContain("service was not restored");
    } finally {
      await f.close();
    }
  }, 45000);
});
