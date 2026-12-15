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
 * abandon the stream; the daemon's later writes (normally none) are not ours.
 */
export async function readUntilExit(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<unknown>,
  graceMs = 500,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const drained = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      /* cancelled or broken pipe: keep what was read */
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const afterExit = exited.then(() => new Promise<void>((r) => (timer = setTimeout(r, graceMs))));
  await Promise.race([drained, afterExit]);
  clearTimeout(timer);
  // Not awaited: on the abandoned path the cancel may itself wait on the pipe.
  reader.cancel().catch(() => {});
  return text + decoder.decode();
}
