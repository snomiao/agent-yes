import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { cmdFeedback } from "./feedback.ts";

const request = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ ok: true }));
const output = vi.fn();
function run(args: string[], input = "", isTTY = false) {
  return cmdFeedback(
    args,
    Object.assign(Readable.from([input]), { isTTY }) as typeof process.stdin,
  );
}
beforeEach(() => {
  vi.stubEnv("AGENT_YES_FEEDBACK_URL", undefined);
  vi.stubGlobal("fetch", request);
  vi.spyOn(console, "log").mockImplementation(output);
  vi.spyOn(console, "error").mockImplementation(output);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("posts only anonymous fields and prefers positional words over stdin", async () => {
  vi.stubEnv("AGENT_YES_PID", "1111");
  expect(await run(["-c", "bug", "  example", "report "], "ignored")).toBe(0);
  const [url, options] = request.mock.calls[0]!;
  expect(url).toBe("https://agent-yes.com/api/feedback");
  expect(options).toMatchObject({
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  expect(JSON.parse(String(options.body))).toEqual({
    message: "example report",
    category: "bug",
    version: pkg.version,
    os: process.platform,
  });
  expect(output).toHaveBeenCalledWith(expect.stringContaining("sent"));
});
it.each([false, true])("reads stdin with explicit dash %s", async (explicit) => {
  vi.stubEnv("AGENT_YES_FEEDBACK_URL", "https://example.test/input");
  expect(
    await run(["--no-meta", "--json", ...(explicit ? ["-"] : [])], " one\ntwo\n", explicit),
  ).toBe(0);
  expect(request).toHaveBeenCalledWith(
    "https://example.test/input",
    expect.objectContaining({ body: JSON.stringify({ message: "one\ntwo" }) }),
  );
  expect(output).toHaveBeenCalledWith('{"ok":true}');
});
it("previews without sending and overrides the environment", async () => {
  vi.stubEnv("AGENT_YES_FEEDBACK_URL", "https://example.test/env");
  expect(
    await run([
      "--dry-run",
      "--endpoint",
      "https://example.test/flag",
      "--category=praise",
      "--no-meta",
      "hello",
    ]),
  ).toBe(0);
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual({
    endpoint: "https://example.test/flag",
    payload: { message: "hello", category: "praise" },
  });
  expect(request).not.toHaveBeenCalled();
});
it.each(["-h", "--help"])("shows anonymous usage for %s", async (flag) => {
  expect(await run([flag])).toBe(0);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("anonymous"));
  expect(request).not.toHaveBeenCalled();
});
it("shows usage on an interactive terminal without input", async () => {
  expect(await run([], "", true)).toBe(1);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
});
it("rejects invalid inputs before sending", async () => {
  for (const args of [
    [],
    ["  "],
    ["x".repeat(4001)],
    ["--unknown", "message"],
    ["-x", "message"],
    ["-c", "bad", "message"],
    ["--endpoint", "invalid", "message"],
    ["--category"],
  ]) {
    expect(await run(["--json", ...args])).toBe(1);
    expect(JSON.parse(output.mock.lastCall![0])).toMatchObject({
      ok: false,
      error: expect.any(String),
    });
  }
  expect(request).not.toHaveBeenCalled();
});
it("accepts 4000 characters after trimming", async () => {
  expect(await run([" " + "x".repeat(4000)])).toBe(0);
});
it("counts supplementary Unicode code points up to 4000", async () => {
  expect(await run(["😀".repeat(2001)])).toBe(0);
  expect(await run(["😀".repeat(4000)])).toBe(0);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await run(["--json", "😀".repeat(4001)])).toBe(1);
  expect(JSON.parse(output.mock.lastCall![0])).toEqual({
    ok: false,
    error: "Message exceeds 4000 characters",
  });
  expect(request).toHaveBeenCalledTimes(2);
});
it("aborts oversized piped stdin early without consuming subsequent chunks", async () => {
  for (const chunkText of ["x".repeat(8192), " ".repeat(8192)]) {
    let chunksPulled = 0;
    const stream = Object.assign(
      Readable.from(
        (async function* () {
          while (chunksPulled < 100) {
            chunksPulled++;
            yield Buffer.from(chunkText, "utf8");
          }
        })(),
      ),
      { isTTY: false },
    ) as typeof process.stdin;
    expect(await cmdFeedback(["--json", "-"], stream)).toBe(1);
    expect(JSON.parse(output.mock.lastCall![0])).toEqual({
      ok: false,
      error: "Message exceeds 4000 characters",
    });
    expect(chunksPulled).toBeLessThan(10);
    expect(request).not.toHaveBeenCalled();
  }
});
it("reports server, protocol and transport errors", async () => {
  request
    .mockResolvedValueOnce(Response.json({ ok: false, error: "invalid" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: "rejected" }))
    .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    .mockRejectedValueOnce(new Error("offline"));
  for (const error of ["invalid", "rejected", "HTTP 503", "offline"]) {
    expect(await run(["--json", "test"])).toBe(1);
    expect(JSON.parse(output.mock.lastCall![0])).toEqual({
      ok: false,
      error: expect.stringContaining(error),
    });
  }
});
