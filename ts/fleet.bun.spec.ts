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
