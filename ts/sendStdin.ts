import { StringDecoder } from "node:string_decoder";

/** Bounded, sequential delivery. Never split a JSONL record between messages. */
export async function sendStdinLines(
  source: AsyncIterable<Uint8Array | string>,
  send: (body: string) => Promise<number>,
  fits: (body: string) => boolean,
  { debounceMs = 300, maxWaitMs = 2000 } = {},
): Promise<number> {
  const iterator = source[Symbol.asyncIterator]();
  const decoder = new StringDecoder("utf8");
  let partial = "",
    batch = "";
  let first = 0,
    last = 0;
  let pending: ReturnType<typeof iterator.next> | undefined;
  const flush = async () => {
    const body = batch;
    batch = "";
    return body.trim() ? send(body) : 0;
  };
  const line = async (value: string) => {
    if (!fits(value))
      throw new Error("ay send: stdin line exceeds the message limit; send a file path instead");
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
      partial += result.done
        ? decoder.end()
        : typeof result.value === "string"
          ? result.value
          : decoder.write(Buffer.from(result.value));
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
      if (!fits(partial))
        throw new Error("ay send: stdin line exceeds the message limit; send a file path instead");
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
