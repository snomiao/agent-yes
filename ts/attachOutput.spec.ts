import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  detectAltScreenActive,
  followAttachOutput,
  formatAttachDetachReset,
  formatAttachReplay,
} from "./attachOutput.ts";

it("bounds the backlog under a blocked consumer and delivers each byte once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ay-attach-output-"));
  const log = join(dir, "session.raw.log");
  const replayed = Buffer.from("replayed");
  const backlog = Buffer.alloc(2 * 1024 * 1024, 65);
  const appended = Buffer.from("appended during backpressure");
  await writeFile(log, Buffer.concat([replayed, backlog]));
  const received: Buffer[] = [];
  const errors: unknown[] = [];
  let unblock = () => {};
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const stop = followAttachOutput(log, replayed.length, async (chunk) => {
    received.push(Buffer.from(chunk));
    await blocked;
  }, (error) => errors.push(error));
  try {
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]!.length).toBeLessThanOrEqual(64 * 1024);
    await appendFile(log, appended);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(received).toHaveLength(1);
    unblock();
    const merged = Buffer.concat([backlog, appended]);
    await expect.poll(() => Buffer.concat(received).length).toBe(merged.length);
    expect(Buffer.concat(received).equals(merged)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    stop();
    unblock();
    await rm(dir, { recursive: true, force: true });
  }
});

it("detects alt-screen even when 1049h was emitted in the log header before the replay tail", () => {
  const head = Buffer.from("startup\x1b[?1049h\x1b[?25l");
  const tail = Buffer.from("\x1b[?2026h\x1b[1;1Hframe\x1b[?2026l");
  expect(detectAltScreenActive(tail, head)).toBe(true);
  expect(detectAltScreenActive(Buffer.concat([tail, Buffer.from("\x1b[?1049l")]), head)).toBe(false);
  expect(detectAltScreenActive(tail)).toBe(false);
});

it("formats attach replay and detach reset sequences for alt-screen TUIs", () => {
  expect(formatAttachReplay("frame", true, true)).toBe("\x1b[?1049h\x1b[2J\x1b[Hframe");
  expect(formatAttachReplay("frame", true, false)).toBe("\x1b[2J\x1b[Hframe");
  expect(formatAttachReplay("frame", false, true)).toBe("frame\n");

  const altReset = formatAttachDetachReset(true);
  expect(altReset).toContain("\x1b[?1049l");
  expect(altReset).toContain("\x1b[?25h");
  expect(altReset).toContain("\x1b[?1006l");
  expect(altReset).toContain("\x1b[?2004l");
  expect(altReset).toContain("\x1b[>4;0m");

  const normalReset = formatAttachDetachReset(false);
  expect(normalReset).not.toContain("\x1b[?1049l");
  expect(normalReset).toContain("\x1b[?25h");
});
