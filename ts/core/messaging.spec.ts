import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdleWaiter } from "../idleWaiter.ts";
import { ReadyManager } from "../ReadyManager.ts";
import {
  exitGraceMs,
  sendEnter,
  shouldHandleRobustExit,
  shutdownAgent,
  type MessageContext,
} from "./messaging.ts";

const PROMPT = " Do you want to proceed?\n ❯ 1. Yes\n   2. No";

function harness() {
  let screen = PROMPT;
  const writes: string[] = [];
  const ctx: MessageContext = {
    shell: { write: (d) => void writes.push(d) },
    idleWaiter: new IdleWaiter(),
    stdinReady: new ReadyManager(),
    nextStdout: new ReadyManager(),
    screen: () => screen,
  };
  return { ctx, writes, setScreen: (s: string) => (screen = s) };
}

describe("sendEnter", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries a swallowed Enter when only title-spinner bytes arrive", async () => {
    const { ctx, writes } = harness();
    const done = sendEnter(ctx, 0);
    await vi.advanceTimersByTimeAsync(200);
    expect(writes).toEqual(["\r"]);
    ctx.nextStdout.ready(); // OSC title tick: bytes, but the screen is unchanged
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(writes).toEqual(["\r", "\r", "\r"]);
  });

  it("does not press again once the screen changes", async () => {
    const { ctx, writes, setScreen } = harness();
    const done = sendEnter(ctx, 0);
    await vi.advanceTimersByTimeAsync(200);
    setScreen("⏺ Bash(grep …)");
    ctx.nextStdout.ready();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(writes).toEqual(["\r"]);
  });

  it("falls back to any stdout without a screen", async () => {
    const { ctx, writes } = harness();
    ctx.screen = undefined;
    const done = sendEnter(ctx, 0);
    await vi.advanceTimersByTimeAsync(200);
    ctx.nextStdout.ready();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(writes).toEqual(["\r"]);
  });
});
afterEach(() => vi.useRealTimers());

it("shutdown reaches its deadline even if the shell never becomes ready", async () => {
  vi.useFakeTimers();
  const context = {
    shell: { write: vi.fn() },
    idleWaiter: new IdleWaiter(),
    stdinReady: new ReadyManager(),
    nextStdout: new ReadyManager(),
  };
  const kill = vi.fn();
  const exit = new Promise<void>(() => {});

  const shutdown = shutdownAgent(context, ["/exit"], exit, kill);
  await vi.advanceTimersByTimeAsync(2000);
  await shutdown;
  expect(kill).toHaveBeenCalledOnce();

  context.stdinReady.ready();
  await vi.runAllTimersAsync();
  expect(context.shell.write).not.toHaveBeenCalled();
});

it("suppresses recovery only for the PTY targeted by an intentional shutdown", () => {
  expect(shouldHandleRobustExit(true, false, 1111, 1111)).toBe(false);
  // A restart without restore arguments starts a new PTY. Its later crash can recover.
  expect(shouldHandleRobustExit(true, false, 2222, 1111)).toBe(true);
  expect(shouldHandleRobustExit(true, false, 1111, undefined)).toBe(true);
});

it("keeps fatal exit bookkeeping subject to the original robust flag", () => {
  expect(shouldHandleRobustExit(true, true, 1111, 1111)).toBe(true);
  expect(shouldHandleRobustExit(false, true, 1111, 1111)).toBe(false);
  expect(shouldHandleRobustExit(false, false, 2222, 1111)).toBe(false);
});

describe("exitGraceMs", () => {
  it("defaults to 2 s and reads AGENT_YES_EXIT_GRACE_MS", () => {
    expect(exitGraceMs(undefined)).toBe(2000);
    expect(exitGraceMs("600000")).toBe(600000);
    expect(exitGraceMs(" 0 ")).toBe(0);
    expect(exitGraceMs("")).toBe(2000);
    expect(exitGraceMs("soon")).toBe(2000);
    expect(exitGraceMs("-5")).toBe(2000);
  });
});
