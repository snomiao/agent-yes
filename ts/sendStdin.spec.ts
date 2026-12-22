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
  it("never grows a truncated line with cheaper characters from a later chunk", async () => {
    // `&` costs 5 units (as XML escaping does); other characters cost 1.
    const cost = (body: string) => [...body].reduce((n, c) => n + (c === "&" ? 5 : 1), 0);
    const sent: string[] = [];
    await sendStdinLines(
      (async function* () {
        yield "&".repeat(30); // far over the limit: cut to a short prefix
        yield "a".repeat(40); // cheap, but belongs to the same cut line
        yield "\nnext\n";
      })(),
      async (body) => {
        sent.push(body);
        return 0;
      },
      (body) => cost(body) <= 100,
      { oversize: "truncate" },
    );
    const text = sent.join("");
    expect(text).not.toContain("aaaa");
    expect(text).toContain("chars truncated]");
    expect(text).toMatch(/\[\+70 chars truncated\]|\[\+\d+ chars truncated\]/);
    expect(text).toContain("next\n");
  });
  it("fails explicitly when the budget cannot hold even the truncation marker", async () => {
    const sent: string[] = [];
    // Room for 5 characters: a long line cannot be cut to fit once the
    // "...[+N chars truncated]" marker alone is longer than that.
    const tooTight = (body: string) => body.length <= 5;
    await expect(
      sendStdinLines(
        (async function* () {
          yield "this line is far too long for the budget\n";
        })(),
        async (body) => {
          sent.push(body);
          return 0;
        },
        tooTight,
        { oversize: "truncate" },
      ),
    ).rejects.toThrow(/too little room.*truncation marker/);
    expect(sent).toEqual([]); // nothing was silently dropped and nothing half-sent
  });

  it("still truncates when the marker fits, and passes short lines through", async () => {
    const sent: string[] = [];
    const roomy = (body: string) => body.length <= 60;
    await sendStdinLines(
      (async function* () {
        yield "short\n" + "x".repeat(200) + "\n";
      })(),
      async (body) => {
        sent.push(body);
        return 0;
      },
      roomy,
      { oversize: "truncate" },
    );
    const text = sent.join("");
    expect(text).toContain("short\n");
    expect(text).toContain("chars truncated]");
  });
});
