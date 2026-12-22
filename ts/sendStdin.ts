import { StringDecoder } from "node:string_decoder";
import { truncateToFit, truncationKeep } from "./pipeText.ts";

/** Bounded, sequential delivery. Never split a JSONL record between messages. */
export async function sendStdinLines(
  source: AsyncIterable<Uint8Array | string>,
  send: (body: string) => Promise<number>,
  fits: (body: string) => boolean,
  {
    debounceMs = 300,
    maxWaitMs = 2000,
    oversize = "throw",
  }: {
    debounceMs?: number;
    maxWaitMs?: number;
    /**
     * A line that cannot fit one message: "throw" (default) fails the stream;
     * "truncate" cuts it to fit and ends it with `...[+N chars truncated]`, so a
     * never-ending feed survives one long record.
     */
    oversize?: "throw" | "truncate";
  } = {},
): Promise<number> {
  const iterator = source[Symbol.asyncIterator]();
  const decoder = new StringDecoder("utf8");
  let partial = "",
    batch = "";
  let first = 0,
    last = 0;
  // Characters already discarded from the line being read (truncate mode only).
  let dropped = 0;
  // True once the current line was cut: every later character of that line is
  // dropped too, however cheap it is to send, so the kept prefix never grows.
  let truncating = false;
  let pending: ReturnType<typeof iterator.next> | undefined;
  const flush = async () => {
    const body = batch;
    batch = "";
    return body.trim() ? send(body) : 0;
  };
  const tooLong = () =>
    new Error("ay send: stdin line exceeds the message limit; send a file path instead");
  const noRoom = () =>
    new Error(
      "ay send: --source/--remark leaves too little room in the message for even the truncation marker; shorten the remark or send the text another way",
    );
  const line = async (value: string) => {
    if (oversize === "truncate") {
      const cut = truncateToFit(value, fits, dropped);
      // "" for a non-blank line means not even the truncation marker fits: dropping
      // the record silently would lose data, so fail and say why.
      if (!cut && (value.trim() || dropped > 0)) throw noRoom();
      value = cut;
      dropped = 0;
      truncating = false;
    } else if (!fits(value)) throw tooLong();
    if (batch && !fits(batch + value)) {
      const code = await flush();
      if (code) return code;
    }
    if (!batch) first = Date.now();
    batch += value;
    last = Date.now();
    return 0;
  };
  try {
    while (true) {
      pending ??= iterator.next();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = batch
        ? await Promise.race([
            pending,
            new Promise<null>((resolve) => {
              timer = setTimeout(
                () => resolve(null),
                Math.max(0, Math.min(first + maxWaitMs, last + debounceMs) - Date.now()),
              );
            }),
          ]).finally(() => clearTimeout(timer))
        : await pending;
      if (result === null) {
        const code = await flush();
        if (code) return code;
        continue;
      }
      pending = undefined;
      let text = result.done
        ? decoder.end()
        : typeof result.value === "string"
          ? result.value
          : decoder.write(Buffer.from(result.value));
      if (truncating) {
        // Rest of an already-cut line: drop it up to (not including) its newline.
        const nl = text.indexOf("\n");
        const cut = nl === -1 ? text.length : nl;
        dropped += cut;
        text = text.slice(cut);
        if (nl !== -1) truncating = false;
      }
      partial += text;
      let newline: number;
      while ((newline = partial.indexOf("\n")) !== -1) {
        const value = partial.slice(0, newline + 1);
        partial = partial.slice(newline + 1);
        const code = await line(value);
        if (code) return code;
        if (Date.now() >= first + maxWaitMs) {
          const code = await flush();
          if (code) return code;
        }
      }
      if (!fits(partial)) {
        if (oversize !== "truncate") throw tooLong();
        // Keep only a prefix that can still be sent; count the rest for the marker.
        const keep = Math.max(0, truncationKeep(partial, "", fits, dropped));
        dropped += partial.length - keep;
        partial = partial.slice(0, keep);
        truncating = true;
      }
      if (result.done) {
        if (partial) {
          const code = await line(partial);
          if (code) return code;
        }
        return flush();
      }
    }
  } finally {
    // Do not await return(): an outstanding read on an open pipe can block it.
    void iterator.return?.().catch(() => {});
  }
}
