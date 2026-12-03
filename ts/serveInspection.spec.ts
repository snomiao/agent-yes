import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const inspectionHome = vi.hoisted(() => ({ value: "" }));
vi.mock("os", async () => ({
  ...(await vi.importActual("os")),
  homedir: () => inspectionHome.value,
}));

vi.mock("./nodeRuntime.ts", async () => ({
  ...(await vi.importActual("./nodeRuntime.ts")),
  resolveOxmgrBin: () => null,
}));

it("daemon inspection with no token is read-only and reports HTTP down", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-inspect-test-"));
  const previous = process.env.AGENT_YES_HOME;
  inspectionHome.value = dir;
  process.env.AGENT_YES_HOME = dir;
  try {
    if (globalThis.Bun) vi.spyOn(Bun, "which").mockReturnValue(null);
    else vi.stubGlobal("Bun", { which: () => null });
    const { inspectServeDaemon, loadTokenReadOnly } = await import("./serve.ts");
    expect(await loadTokenReadOnly()).toBeNull();
    const state = await inspectServeDaemon();
    expect(state.httpUp).toBe(false);
    expect(state.token === "").toBe(true);
    expect(state.args).toBeNull();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (previous === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
