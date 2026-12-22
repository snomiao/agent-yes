import { describe, expect, it } from "bun:test";
import { readUntilExit } from "./readUntilExit.ts";

const run = (script: string) =>
  Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });

describe("readUntilExit", () => {
  it("returns everything a child writes before it exits", async () => {
    const p = run("printf 'a\\n'; printf 'b\\n'");
    expect(await readUntilExit(p.stdout, p.exited)).toBe("a\nb\n");
  });

  it("stops at the child's exit when a grandchild still holds the pipe", async () => {
    // Like a manager client cold-starting its daemon: the client prints and
    // exits, the background `sleep` inherits stdout and keeps it open.
    const t0 = Date.now();
    const p = run("echo listed; sleep 30 &");
    expect(await readUntilExit(p.stdout, p.exited, 200)).toBe("listed\n");
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("includes grandchild output written during the grace period on a shared pipe", async () => {
    // Pipes do not attribute bytes by PID: bytes a grandchild writes inside
    // `graceMs` are concatenated into stdout (breaking strict JSON parsing),
    // while writes after `graceMs` are dropped once the reader is abandoned.
    const t0 = Date.now();
    const p = run("echo '[]'; (sleep 0.05; echo started; sleep 0.5; echo late) &");
    const out = await readUntilExit(p.stdout, p.exited, 250);
    expect(out).toBe("[]\nstarted\n");
    expect(() => JSON.parse(out)).toThrow();
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
