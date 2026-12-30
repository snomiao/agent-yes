import { execFileSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFifoStream, pollFifoStream } from "./fifo.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fifoPath = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ay-fifo-"));
  dirs.push(dir);
  const p = path.join(dir, "in.stdin");
  execFileSync("mkfifo", [p]);
  return p;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Drain a stream in the background; read what it has delivered so far at any time. */
function collect(stream: ReadableStream<string>) {
  const state = { text: "", ended: false };
  const reader = stream.getReader();
  void (async () => {
    for (;;) {
      const r = await reader.read().catch(() => ({ done: true, value: undefined }) as const);
      if (r.done) {
        state.ended = true;
        return;
      }
      state.text += r.value;
    }
  })();
  return state;
}

// A FIFO needs mkfifo: POSIX only.
describe.skipIf(process.platform === "win32")("polling a non-blocking FIFO", () => {
  it("an empty FIFO is not the end: the stream stays open and delivers what comes later", async () => {
    // fs.createReadStream turned the EAGAIN of an empty non-blocking FIFO into
    // a stream error that closed it at once (bun, Linux), which silently took
    // the keyboard stream down with it.
    const p = fifoPath();
    const readFd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeFd = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
    const { stream, stop } = pollFifoStream(readFd, 10);
    try {
      const got = collect(stream);
      await sleep(120);
      expect(got).toEqual({ text: "", ended: false }); // still open, nothing yet
      writeSync(writeFd, "hello fifo\n");
      await sleep(60);
      writeSync(writeFd, "second\n");
      await sleep(120);
      expect(got).toEqual({ text: "hello fifo\nsecond\n", ended: false });
    } finally {
      stop();
      closeSync(writeFd);
      closeSync(readFd);
    }
  });

  it("keeps a multi-byte character that is split across writes whole", async () => {
    const p = fifoPath();
    const readFd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeFd = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
    const { stream, stop } = pollFifoStream(readFd, 10);
    try {
      const got = collect(stream);
      const bytes = Buffer.from("héllo", "utf8"); // é is two bytes
      writeSync(writeFd, bytes.subarray(0, 2));
      await sleep(60);
      writeSync(writeFd, bytes.subarray(2));
      await sleep(120);
      expect(got.text).toBe("héllo");
    } finally {
      stop();
      closeSync(writeFd);
      closeSync(readFd);
    }
  });

  it("ends the stream when stopped, and when the descriptor is gone", async () => {
    const p = fifoPath();
    const fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
    const keep = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
    const stopped = pollFifoStream(fd, 10);
    stopped.stop();
    stopped.stop(); // idempotent
    const first = collect(stopped.stream);
    await sleep(60);
    expect(first.ended).toBe(true);

    const gone = collect(pollFifoStream(fd, 10).stream);
    closeSync(fd); // closed under the poller: a real error ends the stream
    await sleep(120);
    expect(gone.ended).toBe(true);
    closeSync(keep);
  });

  it("pauses FIFO reads while the consumer is not pulling (backpressure)", async () => {
    const p = fifoPath();
    const readFd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeFd = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
    const { stream, stop } = pollFifoStream(readFd, 10);
    const reader = stream.getReader();
    try {
      writeSync(writeFd, "a");
      await sleep(60); // the first chunk fills the queue (desiredSize <= 0)
      writeSync(writeFd, "b");
      await sleep(60);
      writeSync(writeFd, "c");
      await sleep(60);
      // Nobody pulled yet: b and c stayed in the FIFO instead of being queued
      // as separate chunks, so they arrive together once the consumer reads.
      const first = await reader.read();
      expect(first.value).toBe("a");
      const second = await reader.read();
      expect(second.value).toBe("bc");
    } finally {
      reader.releaseLock();
      stop();
      closeSync(writeFd);
      closeSync(readFd);
    }
  });

  it("a cancelled reader stops the poller", async () => {
    const p = fifoPath();
    const fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK);
    const keep = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
    const { stream } = pollFifoStream(fd, 10);
    await stream.cancel();
    closeSync(keep);
    closeSync(fd);
  });
});

describe.skipIf(!["linux", "darwin"].includes(process.platform))(
  "the Unix FIFO behind `ay send`",
  () => {
    it("delivers what an external writer sends, and survives that writer closing", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "ay-fifo-"));
      dirs.push(dir);
      const p = path.join(dir, "agent.stdin");
      const fifo = await createFifoStream("test", p);
      expect(fifo).not.toBeNull();
      try {
        expect(statSync(p).mode & 0o777).toBe(0o600);
        const got = collect(fifo!.stream);
        await sleep(80);
        const w1 = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
        writeSync(w1, "first\n");
        closeSync(w1); // the dummy write end keeps the reader from seeing EOF
        await sleep(80);
        const w2 = openSync(p, constants.O_WRONLY | constants.O_NONBLOCK);
        writeSync(w2, "second\n");
        closeSync(w2);
        await sleep(120);
        expect(got.text).toBe("first\nsecond\n");
      } finally {
        await fifo![Symbol.asyncDispose]();
      }
    });
  },
);
