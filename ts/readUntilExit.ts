/**
 * Read a child's piped output until the child exits, plus a short grace for
 * bytes still in flight — never until EOF.
 *
 * EOF only comes when the LAST holder of the pipe's write end closes it, and
 * that is not always the child: a process manager's client (`oxmgr list`,
 * `pm2 jlist`) that has to cold-start its daemon hands the daemon the inherited
 * stdout, so the client exits but the pipe stays open for as long as the daemon
 * lives — forever. `await new Response(p.stdout).text()` then hangs with no
 * output (see CLAUDE.md, "never join the reader"). Everything the child itself
 * wrote is already in the pipe when it exits, so stop at exit + `graceMs` and
 * abandon the stream.
 *
 * Shared-pipe contract (what callers can and cannot trust):
 * - Callers CAN trust that all bytes the direct child wrote before exiting are
 *   drained and that the call returns within `graceMs` of child exit even when
 *   a surviving grandchild keeps stdout open.
 * - Callers CANNOT assume silence from a grandchild during `graceMs`: an OS
 *   pipe does not attribute bytes to a writer PID, so any output a grandchild
 *   writes to the inherited stdout before `graceMs` elapses is concatenated
 *   into the returned string (bytes written after `graceMs` are dropped).
 *   Callers parsing structured output (e.g. `JSON.parse` on `oxmgr list --json`
 *   or `pm2 jlist`) must handle parse failure on contaminated output rather
 *   than trusting trailing bytes from a shared pipe.
 */
export async function readUntilExit(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<unknown>,
  graceMs = 500,
  maxBytes?: number,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  let overflowError: Error | undefined;
  const drained = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (maxBytes !== undefined && totalBytes > maxBytes) {
          overflowError = new Error(`stdout exceeded maxBytes (${maxBytes})`);
          break;
        }
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      /* cancelled or broken pipe: keep what was read */
    }
  })();
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const afterExit = exited.then(() => {
    // Avoid scheduling a dangling grace timer if stdout already drained or overflowed.
    if (finished) return;
    return new Promise<void>((r) => {
      timer = setTimeout(r, graceMs);
    });
  });
  try {
    await Promise.race([drained, afterExit]);
  } finally {
    finished = true;
    clearTimeout(timer);
    // Not awaited: on the abandoned path the cancel may itself wait on the pipe.
    reader.cancel().catch(() => {});
  }
  if (overflowError) throw overflowError;
  return text + decoder.decode();
}
