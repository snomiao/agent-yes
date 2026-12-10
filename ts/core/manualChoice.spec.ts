import { expect, it, vi } from "vitest";
import { loadSharedCliDefaults } from "../configShared.ts";
import { IdleWaiter } from "../idleWaiter.ts";
import { ReadyManager } from "../ReadyManager.ts";
import { XtermProxy } from "../xterm-proxy.ts";
import { sendEnter } from "./messaging.ts";

it("cancels a deferred Enter when Claude renders a manual question", async () => {
  const { claude } = await loadSharedCliDefaults(import.meta.url);
  if (!claude) throw new Error("Missing Claude defaults");
  const terminal = new XtermProxy({ writeToPty: vi.fn() });
  const output = terminal.readable.getReader();
  const render = async (frame: string) => {
    terminal.write("\x1b[2J\x1b[H" + frame);
    await output.read();
  };

  const write = vi.fn();
  const idleWaiter = new IdleWaiter();
  let finishIdle!: () => void;
  const idle = new Promise<void>((resolve) => {
    finishIdle = resolve;
  });
  vi.spyOn(idleWaiter, "wait").mockReturnValue(idle);
  const canSend = () =>
    !claude.enterExclude?.some((pattern) => pattern.test(terminal.visibleScreen()));
  try {
    await render("❯ 1. Yes, allow once\r\n  2. No");
    expect(canSend()).toBe(true);

    const send = sendEnter(
      {
        shell: { write },
        idleWaiter,
        stdinReady: new ReadyManager(),
        nextStdout: new ReadyManager(),
      },
      400,
      undefined,
      canSend,
    );

    await render("❯ 1. Yes, proceed\r\n  2. Later\r\n  3. Type something.\r\n  4. Chat about this");
    expect(canSend()).toBe(false);
    finishIdle();
    await send;
    expect(write).not.toHaveBeenCalled();
  } finally {
    output.releaseLock();
    terminal.dispose();
  }
});
