import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { sendStdinLines } from "./sendStdin.ts";

describe("stdin line delivery", () => {
  it("preserves UTF-8 across chunks and flushes an unterminated final line", async () => {
    const bytes = Buffer.from('小\n{"done":true}');
    const sent: string[] = [];
    await sendStdinLines(
      (async function* () {
        yield bytes.subarray(0, 1);
        yield bytes.subarray(1);
      })(),
      async (body) => {
        sent.push(body);
        return 0;
      },
      () => true,
    );
    expect(sent).toEqual(['小\n{"done":true}']);
  });
  it("flushes before EOF after an idle debounce", async () => {
    const input = new PassThrough();
    let delivered!: () => void;
    const receipt = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const sent: string[] = [];
    const run = sendStdinLines(
      input,
      async (body) => {
        sent.push(body);
        delivered();
        return 0;
      },
      () => true,
      { debounceMs: 10, maxWaitMs: 40 },
    );
    input.write("first\npartial");
    await receipt;
    expect(sent).toEqual(["first\n"]);
    input.end();
    await run;
    expect(sent).toEqual(["first\n", "partial"]);
  });
  it("flushes a continuous producer at the maximum wait", async () => {
    const input = new PassThrough();
    const interval = setInterval(() => input.write("x\n"), 5);
    const started = Date.now();
    try {
      await sendStdinLines(
        input,
        async () => {
          input.end();
          return 4;
        },
        () => true,
        { debounceMs: 1000, maxWaitMs: 30 },
      );
      expect(Date.now() - started).toBeLessThan(900);
    } finally {
      clearInterval(interval);
      input.destroy();
    }
  });
  it("splits only at line boundaries and stops when a batch is queued", async () => {
    const sent: string[] = [];
    const code = await sendStdinLines(
      (async function* () {
        yield "aa\nbb\ncc\n";
      })(),
      async (body) => {
        sent.push(body);
        return 4;
      },
      (body) => body.length <= 4,
    );
    expect(sent).toEqual(["aa\n"]);
    expect(code).toBe(4);
  });
  it("rejects oversized incomplete lines", async () => {
    await expect(
      sendStdinLines(
        (async function* () {
          yield "abcde";
        })(),
        async () => 0,
        (body) => body.length <= 4,
      ),
    ).rejects.toThrow("stdin line exceeds");
  });
});
