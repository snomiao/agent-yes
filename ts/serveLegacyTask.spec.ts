import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

// `ay serve install` stops a pre-oxmgr Windows scheduled task that would keep
// hosting the WebRTC room, and says so. When `ay share new --json` drives the
// install, that notice must go to stderr with the rest of the receipt, so stdout
// stays one JSON document. Windows and schtasks are simulated; nothing real runs.

type BunLike = { spawn?: unknown };

it("the legacy-task notice goes to the stream install writes to", async () => {
  const realPlatform = process.platform;
  const hadBun = "Bun" in globalThis;
  const savedSpawn = (globalThis as { Bun?: BunLike }).Bun?.spawn;
  // Every schtasks call (query, end, delete) succeeds: the task is registered.
  const spawn = vi.fn(() => ({ exited: Promise.resolve(0), kill: () => {}, stdout: null }));
  if (!hadBun)
    Object.defineProperty(globalThis, "Bun", { value: {}, configurable: true, writable: true });
  (globalThis as { Bun: BunLike }).Bun.spawn = spawn;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  // No receipt there, so no daemon to end.
  vi.stubEnv("AGENT_YES_HOME", path.join(tmpdir(), "ay-legacy-task-no-home"));
  let out = "";
  let err = "";
  const so = vi.spyOn(process.stdout, "write").mockImplementation((s: any) => {
    out += String(s);
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((s: any) => {
    err += String(s);
    return true;
  });
  try {
    const { stopLegacyAyrsTask } = await import("./serve.ts");
    await stopLegacyAyrsTask(process.stderr);
    expect(out).toBe("");
    expect(err).toContain("stopping legacy scheduled task");
    expect(spawn).toHaveBeenCalledTimes(3); // query, end, delete

    err = "";
    await stopLegacyAyrsTask(); // plain `ay serve install`: stdout, as before
    expect(out).toContain("stopping legacy scheduled task");
    expect(err).toBe("");
  } finally {
    vi.unstubAllEnvs();
    so.mockRestore();
    se.mockRestore();
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    if (hadBun) (globalThis as { Bun: BunLike }).Bun.spawn = savedSpawn;
    else delete (globalThis as { Bun?: BunLike }).Bun;
  }
});
