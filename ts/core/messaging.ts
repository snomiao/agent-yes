import { IdleWaiter } from "../idleWaiter.ts";
import { ReadyManager } from "../ReadyManager.ts";
import { logger } from "../logger.ts";

/**
 * Message sending utilities for agent CLI interaction
 */

export interface MessageContext {
  shell: { write: (data: string) => void };
  idleWaiter: IdleWaiter;
  stdinReady: ReadyManager;
  nextStdout: ReadyManager;
  /** Rendered screen. When set, sendEnter judges "responded" by a screen change, not by bytes. */
  screen?: () => string;
}

/**
 * Send Enter key to the shell after waiting for idle state
 * @param context Message context with shell and state managers
 * @param waitms Milliseconds to wait for idle before sending Enter (default: 1000)
 */
export async function sendEnter(
  context: MessageContext,
  waitms = 1000,
  signal?: AbortSignal,
  canSend = () => true,
) {
  const st = Date.now();
  await context.idleWaiter.wait(waitms, signal);
  if (signal?.aborted || !canSend()) return;
  logger.debug(`sendEnter| idleWait took ${String(Date.now() - st)}ms`);
  context.nextStdout.unready();
  context.shell.write("\r");
  context.idleWaiter.ping(); // mirrors sendMessage — a programmatic Enter is activity too

  // The CLI responded only if the rendered screen changed: claude's title spinner
  // (OSC 0) streams bytes while a dialog that swallowed the Enter sits unanswered.
  // Without a (non-empty) screen, fall back to "any stdout".
  const screenAtEnter = context.screen?.() || undefined;
  const responded = () =>
    screenAtEnter === undefined ? context.nextStdout.isReady : context.screen?.() !== screenAtEnter;

  // Retry Enter if the CLI hasn't responded within escalating timeouts
  for (const ms of [1000, 3000]) {
    const deadline = Date.now() + ms;
    while (!signal?.aborted && !responded() && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, Math.min(100, deadline - Date.now())));
    if (signal?.aborted || responded() || !canSend()) return;
    context.shell.write("\r");
    context.idleWaiter.ping();
  }
}

/**
 * Send a message to the shell
 * @param context Message context with shell and state managers
 * @param message Message string to send
 * @param options Options for message sending
 */
export async function sendMessage(
  context: MessageContext,
  message: string,
  {
    waitForReady = true,
    signal,
    canSend,
  }: {
    waitForReady?: boolean;
    signal?: AbortSignal;
    canSend?: () => boolean;
  } = {},
) {
  if (waitForReady) await context.stdinReady.wait(signal);
  if (signal?.aborted) return;
  if (canSend && !canSend()) return;
  // show in-place message: write msg and move cursor back start
  logger.debug(`send  |${message}`);
  context.nextStdout.unready();
  context.shell.write(message);
  context.idleWaiter.ping(); // just sent a message, wait for echo
  logger.debug(`waiting next stdout|${message}`);
  const echo = new AbortController();
  const echoTimeout = setTimeout(() => echo.abort(), 30_000);
  try {
    await context.nextStdout.wait(signal ? AbortSignal.any([signal, echo.signal]) : echo.signal);
    if (signal?.aborted) return;
    if (echo.signal.aborted) logger.warn("Timed out waiting for message echo");
  } finally {
    clearTimeout(echoTimeout);
  }
  logger.debug(`sending enter`);
  await sendEnter(context, 1000, signal, canSend);
  logger.debug(`sent enter`);
}

/** A shutdown request only suppresses crash recovery for the PTY it targeted. */
export function shouldHandleRobustExit(
  robust: boolean,
  fatal: boolean,
  exitedPid: number,
  shutdownPid: number | undefined,
) {
  return robust && (fatal || exitedPid !== shutdownPid);
}

/** Give the child two seconds to exit, including time spent waiting for input readiness. */
/**
 * How long a CLI may take to exit after its exit command before it is killed:
 * `AGENT_YES_EXIT_GRACE_MS`, default 2 s. `ay box` sets it long enough for a
 * run to hand its work back. Mirrors `exit_grace` in rs/src/context.rs.
 */
export function exitGraceMs(v = process.env.AGENT_YES_EXIT_GRACE_MS): number {
  const n = Number(v?.trim());
  return v?.trim() && Number.isFinite(n) && n >= 0 ? n : 2000;
}

export async function shutdownAgent(
  context: MessageContext,
  commands: readonly string[],
  exited: Promise<unknown>,
  kill: () => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      try {
        kill();
        resolve();
      } catch (error) {
        reject(error);
      }
    }, exitGraceMs());
  });
  const sendExitCommands = async () => {
    for (const command of commands) {
      await sendMessage(context, command, { signal: controller.signal });
    }
  };
  void sendExitCommands().catch(() => logger.warn("Failed to send graceful exit commands"));
  try {
    await Promise.race([exited, deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Deliver a `typingRespond` match: `raw` rules write the keys as-is (no automatic
 * Enter), every other rule goes through {@link sendMessage}.
 */
export async function sendTypingMatch(
  context: MessageContext,
  match: { sendString: string; raw: boolean },
  options: { canSend?: () => boolean } = {},
) {
  if (!match.raw) {
    return await sendMessage(context, match.sendString, { waitForReady: false, ...options });
  }
  if (options.canSend && !options.canSend()) return;
  context.nextStdout.unready();
  context.shell.write(match.sendString);
  context.idleWaiter.ping();
}
