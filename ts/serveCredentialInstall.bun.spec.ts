import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

describe.skipIf(process.platform === "win32")(
  "room credentials in actual daemon install arguments",
  () => {
    for (const source of ["current", "prior", "up-to-date prior"] as const) {
      it(`does not pass ${source} room credentials as oxmgr --env arguments`, async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "ay-room-install-"));
        let server: Bun.Server<undefined> | undefined;
        try {
          const bin = path.join(dir, "bin");
          const managerHome = path.join(dir, "manager");
          const receipt = path.join(dir, "start-args.json");
          await mkdir(bin);
          await mkdir(managerHome);
          if (source === "up-to-date prior") {
            const pkg = JSON.parse(
              await readFile(new URL("../package.json", import.meta.url), "utf8"),
            );
            server = Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: () => Response.json({ version: pkg.version }),
            });
          }
          const port = String(server?.port ?? 0);
          const home = path.join(dir, "home");
          const credentials = {
            AY_ROOM_URL: "webrtc://room:e1.synthetic:j1.synthetic@s.example",
            AY_ROOM: "webrtc://room:e1.synthetic@s.example",
            AY_JOIN_SECRET: "j1.synthetic",
          };
          if (source !== "current") {
            await writeFile(
              path.join(managerHome, "state.json"),
              JSON.stringify({
                processes: [{ name: "agent-yes", env: { ...credentials, AGENT_YES_HOME: home } }],
              }),
            );
          }
          const manager = path.join(bin, "oxmgr");
          await writeFile(
            manager,
            `#!${process.execPath}
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("oxmgr 0.5.0");
else if (args[0] === "status") {
  ${source !== "current" ? `console.log("Command: bun /repo/entry serve --webrtc --join --port ${port}\\nStatus: ${server ? "running" : "stopped"}");` : "process.exit(1);"}
} else if (args[0] === "start") {
  writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(args));
  process.exit(3);
}
`,
          );
          await chmod(manager, 0o755);
          const proc = Bun.spawn(
            [
              process.execPath,
              path.resolve("ts/cli.ts"),
              "serve",
              "install",
              "--webrtc",
              "--join",
              "--port",
              port,
            ],
            {
              env: {
                HOME: dir,
                PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
                AGENT_YES_HOME: home,
                OXMGR_HOME: managerHome,
                AGENT_YES_DAEMON_MANAGER: "oxmgr",
                AGENT_YES_NO_PM_BOOTSTRAP: "1",
                ...(source === "current" ? credentials : {}),
              },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
          // The fake manager refuses startup after recording argv, so no daemon
          // or boot service is started, and the installer still exercises its
          // real registration-to-argument path.
          expect(await proc.exited).toBe(3);
          const args: string[] = JSON.parse(await readFile(receipt, "utf8"));
          expect(args[0]).toBe("start");
          for (const [name, value] of Object.entries(credentials)) {
            expect(args.some((arg) => arg.includes(name) || arg.includes(value))).toBe(false);
          }
          expect(args.some((arg) => arg.includes("--join"))).toBe(true);
        } finally {
          server?.stop(true);
          await rm(dir, { recursive: true, force: true });
        }
      }, 20000);
    }
  },
);
