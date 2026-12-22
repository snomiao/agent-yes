import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readUntilExit } from "./readUntilExit.ts";

const enc = new TextEncoder();

describe("readUntilExit", () => {
  it("returns all chunks when the stream closes normally at EOF", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("a\n"));
        controller.enqueue(enc.encode("b\n"));
        controller.close();
      },
    });
    expect(await readUntilExit(stream, Promise.resolve(0))).toBe("a\nb\n");
  });

  it("stops after graceMs when the pipe stays open past child exit", async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctrl = controller;
        controller.enqueue(enc.encode("[]\n"));
      },
    });
    const t0 = Date.now();
    const lateTimer = setTimeout(() => {
      try {
        ctrl.enqueue(enc.encode("late\n"));
      } catch {
        /* stream already cancelled after grace */
      }
    }, 300);
    try {
      expect(await readUntilExit(stream, Promise.resolve(0), 60)).toBe("[]\n");
      expect(Date.now() - t0).toBeLessThan(1_000);
    } finally {
      clearTimeout(lateTimer);
    }
  });

  it("captures shared-pipe writes arriving during graceMs (and callers cannot assume JSON stays uncorrupted)", async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        ctrl = controller;
        controller.enqueue(enc.encode("[]\n"));
      },
    });
    const graceWrite = setTimeout(() => {
      try {
        ctrl.enqueue(enc.encode("started\n"));
      } catch {
        /* ignored if cancelled early */
      }
    }, 40);
    try {
      const out = await readUntilExit(stream, Promise.resolve(0), 200);
      expect(out).toBe("[]\nstarted\n");
      expect(() => JSON.parse(out)).toThrow();
    } finally {
      clearTimeout(graceWrite);
    }
  });

  it("preserves already-read output if the stream errors mid-read", async () => {
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step++ === 0) controller.enqueue(enc.encode("partial\n"));
        else controller.error(new Error("EPIPE"));
      },
    });
    expect(await readUntilExit(stream, new Promise(() => {}), 50)).toBe("partial\n");
  });

  it.skipIf(process.platform === "win32")(
    "returns promptly from a real child when a background grandchild holds stdout open",
    async () => {
      const child = spawn("sh", ["-c", "echo '[]'; sleep 30 &"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      const t0 = Date.now();
      const out = await readUntilExit(
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        exited,
        150,
      );
      expect(out).toBe("[]\n");
      expect(Date.now() - t0).toBeLessThan(5_000);
    },
  );

  it.skipIf(process.platform === "win32")(
    "includes grandchild stdout written during the grace window on a real shared pipe",
    async () => {
      const child = spawn("sh", ["-c", "echo '[]'; (sleep 0.05; echo started; sleep 30) &"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
      const t0 = Date.now();
      const out = await readUntilExit(
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        exited,
        300,
      );
      expect(out).toBe("[]\nstarted\n");
      expect(() => JSON.parse(out)).toThrow();
      expect(Date.now() - t0).toBeLessThan(5_000);
    },
  );
});
