import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueuePending, listPending, readPending } from "./composerGuard.ts";
import { SEND_EXIT_NEEDS_INPUT, SEND_EXIT_QUEUED, streamSendBatches } from "./subcommands.ts";

const timing = { debounceMs: 5, maxWaitMs: 20 };
// One line per batch, so batching is deterministic however the input is paced.
const oneLine = (body: string) => body.split("\n").length <= 2;

/** Feed `chunks` with a pause between them so each becomes its own batch. */
function paced(chunks: string[], gapMs = 30): PassThrough {
  const input = new PassThrough();
  void (async () => {
    for (const chunk of chunks) {
      input.write(chunk);
      await new Promise((r) => setTimeout(r, gapMs));
    }
    input.end();
  })();
  return input;
}

describe("ay send --lines streaming", () => {
  let home: string;
  const prev = process.env.AGENT_YES_HOME;
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-stream-"));
    process.env.AGENT_YES_HOME = home;
    err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(async () => {
    err.mockRestore();
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  it("keeps streaming while a busy target parks every batch, in order", async () => {
    // A busy target: every batch is parked (exit 4), all in the same millisecond.
    const sent: string[] = [];
    const code = await streamSendBatches(
      paced(["one\n", "two\n", "three\n", "four\n"]),
      async (body) => {
        sent.push(body);
        await enqueuePending({
          queuedAt: 1111,
          pid: 1111,
          fifoPath: "/nonexistent",
          fullBody: body,
          trailing: "\r",
          identity: body,
          record: { body },
          dedupe: false,
        });
        return SEND_EXIT_QUEUED;
      },
      oneLine,
      timing,
    );
    expect(sent).toEqual(["one\n", "two\n", "three\n", "four\n"]);
    expect(code).toBe(SEND_EXIT_QUEUED);
    const parked = await Promise.all(
      (await listPending(1111)).map(async (n) => (await readPending(1111, n))?.fullBody),
    );
    expect(parked).toEqual(["one\n", "two\n", "three\n", "four\n"]);
  });

  it("keeps the sender alive across a CLI-queued batch so no later batch is lost or repeated", async () => {
    const sent: string[] = [];
    const results = [0, SEND_EXIT_QUEUED, 0, 0];
    const code = await streamSendBatches(
      paced(["one\n", "two\n", "three\n", "four\n"]),
      async (body) => {
        sent.push(body);
        return results.shift() ?? 0;
      },
      oneLine,
      { ...timing, onQueued: "continue" },
    );
    // Every batch exactly once, in order; the queued one only shows in the exit status.
    expect(sent).toEqual(["one\n", "two\n", "three\n", "four\n"]);
    expect(code).toBe(SEND_EXIT_QUEUED);
  });

  it("a queued-batch policy decides per batch: a draft timeout stops, a CLI queue continues", async () => {
    const sent: string[] = [];
    let draftTimedOut = false;
    const code = await streamSendBatches(
      paced(["one\n", "two\n", "three\n", "four\n"]),
      async (body) => {
        sent.push(body);
        if (body === "two\n") return SEND_EXIT_QUEUED; // CLI-queued: stream goes on
        if (body === "three\n") {
          draftTimedOut = true;
          return SEND_EXIT_QUEUED; // the draft never cleared: stop here
        }
        return 0;
      },
      oneLine,
      { ...timing, onQueued: () => (draftTimedOut ? "stop" : "continue") },
    );
    expect(sent).toEqual(["one\n", "two\n", "three\n"]);
    expect(code).toBe(SEND_EXIT_QUEUED);
  });

  it("exits 0 at EOF when every batch was sent", async () => {
    const code = await streamSendBatches(
      paced(["a\n", "b\n"]),
      async () => 0,
      () => true,
      timing,
    );
    expect(code).toBe(0);
  });

  it("stops on a hard failure and reports it", async () => {
    const sent: string[] = [];
    const results = [SEND_EXIT_QUEUED, 3];
    const code = await streamSendBatches(
      paced(["one\n", "two\n", "three\n", "four\n"]),
      async (body) => {
        sent.push(body);
        return results.shift() ?? 0;
      },
      oneLine,
      timing,
    );
    expect(code).toBe(3);
    expect(sent).toEqual(["one\n", "two\n"]);
    const msg = err.mock.calls.map((call: unknown[]) => String(call[0])).join("");
    expect(msg).toContain("stdin streaming stopped: a batch failed (exit 3)");
    expect(msg).toContain("1 earlier batch(es) were queued");
  });

  it("keeps streaming when a target is blocked at a prompt (exit 6)", async () => {
    const sent: string[] = [];
    const code = await streamSendBatches(
      paced(["one\n", "two\n", "three\n"]),
      async (body) => {
        sent.push(body);
        return SEND_EXIT_NEEDS_INPUT;
      },
      oneLine,
      timing,
    );
    expect(sent).toEqual(["one\n", "two\n", "three\n"]);
    expect(code).toBe(SEND_EXIT_NEEDS_INPUT);
  });

  it("delivers identical consecutive batches instead of dropping them", async () => {
    const sent: string[] = [];
    const code = await streamSendBatches(
      paced(["same\n", "same\n", "same\n"]),
      async (body) => {
        sent.push(body);
        return sent.length === 1 ? 0 : SEND_EXIT_QUEUED;
      },
      oneLine,
      timing,
    );
    expect(sent).toEqual(["same\n", "same\n", "same\n"]);
    expect(code).toBe(SEND_EXIT_QUEUED);
  });
});
