import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

test("fleet validation prints one JSON document and leaves project configuration intact", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fleet-alpha-"));
  try {
    const config = path.join(dir, ".agent-yes.config.json");
    const original = JSON.stringify({ clis: { codex: {} } });
    await writeFile(config, original);
    await writeFile(
      path.join(dir, ".fleet.yaml"),
      "version: 1\nfleet: alpha\nagents: {worker: {cli: codex}}",
    );
    const proc = Bun.spawn(
      [process.execPath, path.resolve(import.meta.dir, "cli.ts"), "fleet", "validate", "--json"],
      {
        cwd: dir,
        env: { ...process.env, HOME: dir, AGENT_YES_HOME: path.join(dir, "home") },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ valid: true, fleet: "alpha", roles: ["worker"] });
    expect(await readFile(config, "utf8")).toBe(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "TS serve gates remote spawn options and passes validated argv to the launcher",
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fleet-serve-"));
    const entry = path.resolve(import.meta.dir, "cli.ts");
    // Only this test launcher runs. It records the argv boundaries in its private workspace.
    await writeFile(
      path.join(dir, "ay"),
      '#!/usr/bin/env bun\nimport { writeFileSync, renameSync } from "node:fs"; writeFileSync("capture.tmp",JSON.stringify(Bun.argv.slice(2))); renameSync("capture.tmp","argv.json");\n',
      { mode: 0o700 },
    );
    const server = Bun.spawn(
      [process.execPath, entry, "serve", "--no-rust", "--port", "0", "--token", "example-only"],
      {
        cwd: dir,
        env: {
          HOME: dir,
          AGENT_YES_HOME: dir,
          PATH: [dir, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
          AGENT_YES_ALLOW_SKIP_PERMISSIONS: "0",
        },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    try {
      const reader = server.stdout.getReader();
      let output = "";
      while (!/ay serve  http:\/\/127\.0\.0\.1:\d+\n/.test(output)) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Test serve exited before listening");
        output += new TextDecoder().decode(value);
      }
      const base = output.match(/ay serve  (http:\/\/127\.0\.0\.1:\d+)/)![1];
      const headers = { Authorization: "Bearer example-only", "Content-Type": "application/json" };
      const post = (body: object) =>
        fetch(base + "/api/spawn", { method: "POST", headers, body: JSON.stringify(body) });
      expect(await (await fetch(base + "/api/spawn-config", { headers })).json()).toMatchObject({
        spawnOptions: ["model", "advisor", "effort"],
      });
      const options = {
        cli: "claude",
        model: "vendor/model:v1",
        advisor: "model@v2",
        effort: "high",
        cwd: dir,
        prompt: "Review.",
      };
      expect((await post({ ...options, args: ["--yes"] })).status).toBe(400);
      expect((await post({ ...options, model: "--yes" })).status).toBe(400);
      expect((await post({ ...options, yes: true })).status).toBe(403);
      const config = path.join(dir, "config.json");
      await writeFile(config, JSON.stringify({ minFreeMb: 2 ** 40 }));
      expect((await post(options)).status).toBe(429);
      await rm(config);
      const response = await post(options);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, agentId: expect.any(String) });
      const record = Bun.file(path.join(dir, "argv.json"));
      for (let i = 0; i < 100 && !(await record.exists()); i++) await Bun.sleep(20);
      expect(JSON.parse(await readFile(path.join(dir, "argv.json"), "utf8"))).toEqual([
        "claude",
        "--model",
        options.model,
        "--advisor",
        options.advisor,
        "--effort",
        "high",
        "--",
        "Review.",
      ]);
    } finally {
      server.kill();
      await server.exited;
      await rm(dir, { recursive: true, force: true });
    }
  },
  15000,
);
