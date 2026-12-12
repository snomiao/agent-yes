/**
 * Piped stdin for `producer | ay <harness> [prompt words]`.
 *
 * When ay's own stdin is a pipe (or a regular file), the text reaches the agent
 * as `<ay-msg-NONCE …>` envelope messages instead of raw keystrokes, and the
 * user keeps typing through the controlling terminal (/dev/tty):
 *
 *   - the first batch (whole lines that arrive within a short window) is
 *     composed into the command-line prompt, so the agent's first turn sees the
 *     prompt and the data together (see {@link FirstBatch});
 *   - everything after that is streamed like `ay send --stdin --lines`
 *     (300 ms idle debounce, 2 s maximum wait, sequential delivery);
 *   - a finite pipe flushes at EOF and the session stays interactive.
 *
 * No flag: {@link decideStdin} picks the behaviour from what fd 0 is.
 * `AGENT_YES_STDIN=raw` restores the old raw-bytes behaviour, `off` ignores the
 * pipe. MIRRORED in rs/src/pipe_input.rs (the Rust runtime): the golden cases in
 * tests/fixtures/pipe-input/ pin both to the same bytes.
 *
 * The launcher (ts/cli.ts) must not read stdin: not in the update check, not
 * before `execReplace`, not before the spawn. It may only `fstat` it. The Rust
 * wrapper (or ts/index.ts under --no-rust) owns fd 0, and consuming bytes
 * earlier would lose the first batch. (This note lives here, not in ts/cli.ts,
 * because the front door pins that file's bytes: tests/fixtures/front-door.)
 */
import { execFileSync } from "node:child_process";
import { closeSync, fstatSync, openSync, type Stats } from "node:fs";
import tty from "node:tty";
import { sendStdinLines } from "./sendStdin.ts";
import { truncateToFit } from "./pipeText.ts";

export * from "./pipeText.ts";

// ---------------------------------------------------------------------------
// Classifying fd 0 and deciding the mode
// ---------------------------------------------------------------------------

export type StdinKind = "tty" | "pipe" | "file" | "null" | "closed";

/** Classify a `fstat` result; `undefined` means fstat failed with EBADF. */
export function classifyStat(stat: Stats | undefined, isTty: boolean): StdinKind {
  if (!stat) return "closed";
  if (isTty) return "tty";
  if (stat.isFIFO() || stat.isSocket()) return "pipe";
  if (stat.isFile()) return "file";
  return "null"; // /dev/null and any other device that is not a terminal
}

/** What fd 0 is right now. Call once at startup, before anything reads it. */
export function classifyStdin(fd = 0): StdinKind {
  try {
    return classifyStat(fstatSync(fd), tty.isatty(fd));
  } catch {
    return "closed";
  }
}

export type StdinEnv = "auto" | "raw" | "off";

export function parseStdinEnv(value: string | undefined): StdinEnv {
  const v = (value ?? "").trim().toLowerCase();
  return v === "raw" || v === "off" ? v : "auto";
}

/** Does this harness take its prompt on the command line? */
export function promptViaArgv(promptArg: string | undefined): boolean {
  return (
    promptArg === "first-arg" ||
    promptArg === "last-arg" ||
    (promptArg !== undefined && promptArg.startsWith("--"))
  );
}

export const DEFAULT_GRACE_MS = 1000;
export const DEFAULT_INITIAL_CAP = 16384;

export type StdinPlan =
  /** Today's behaviour: ay reads fd 0 as keystrokes (or nothing at all). */
  | { mode: "legacy"; why: string }
  /** `AGENT_YES_STDIN=off`: leave the pipe unread (close fd 0). */
  | { mode: "off" }
  /** Piped text becomes messages; keystrokes come from /dev/tty. */
  | { mode: "message"; compose: boolean; graceMs: number; capUnits: number };

export interface DecideInput {
  kind: StdinKind;
  env: StdinEnv;
  /** The harness's `promptArg` setting. */
  promptArg: string | undefined;
  /** A nested spawn (AGENT_YES_PID is set): never delayed. */
  nested: boolean;
  windows: boolean;
  /** `--stream` / the native stream runner. */
  stream: boolean;
  swarm: boolean;
  graceMs?: number;
  capUnits?: number;
}

/** The decision table: one pure function, tested row by row. */
export function decideStdin(input: DecideInput): StdinPlan {
  if (input.kind !== "pipe" && input.kind !== "file") return { mode: "legacy", why: input.kind };
  if (input.env === "raw") return { mode: "legacy", why: "AGENT_YES_STDIN=raw" };
  if (input.env === "off") return { mode: "off" };
  if (input.windows) return { mode: "legacy", why: "windows" };
  if (input.stream) return { mode: "legacy", why: "stream" };
  if (input.swarm) return { mode: "legacy", why: "swarm" };
  if (input.promptArg === "typed") return { mode: "legacy", why: "shell harness" };
  return {
    mode: "message",
    compose: promptViaArgv(input.promptArg),
    graceMs: input.nested ? 0 : (input.graceMs ?? DEFAULT_GRACE_MS),
    capUnits: input.capUnits ?? DEFAULT_INITIAL_CAP,
  };
}

/** Test knobs: `AGENT_YES_STDIN_GRACE_MS` and `AGENT_YES_STDIN_CAP` (both optional). */
export function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

// ---------------------------------------------------------------------------
// The first batch: a pure state machine with injected time
// ---------------------------------------------------------------------------

export type FirstBatchEvent = { type: "chunk"; text: string } | { type: "eof" } | { type: "tick" };

export interface FirstBatchDone {
  reason: "eof" | "idle" | "max-wait" | "cap" | "grace";
  /** Whole lines (plus, at EOF, the final unterminated line) to compose into the prompt. */
  batch: string;
  /** Text read but not part of the batch; it is streamed first afterwards. */
  carry: string;
  eof: boolean;
}

export interface FirstBatchOptions {
  graceMs: number;
  idleMs?: number;
  maxWaitMs?: number;
  capUnits?: number;
}

/**
 * Decides when to stop collecting the first batch. It ends at the first of:
 * EOF; at least one whole line and 300 ms without data; 2 s since the first
 * byte; the whole lines reaching the cap (a line that would cross it stays in
 * the carry-over); no byte within the grace period. A trailing partial line
 * stays in the carry-over and is never lost.
 */
export class FirstBatch {
  private acc = "";
  private rest = "";
  private firstByteAt: number | undefined;
  private lastChunkAt = 0;
  private finished = false;
  private readonly idleMs: number;
  private readonly maxWaitMs: number;
  private readonly capUnits: number;

  constructor(
    private readonly startMs: number,
    private readonly options: FirstBatchOptions,
  ) {
    this.idleMs = options.idleMs ?? 300;
    this.maxWaitMs = options.maxWaitMs ?? 2000;
    this.capUnits = options.capUnits ?? DEFAULT_INITIAL_CAP;
  }

  /** When the next `tick` could end the batch (absolute ms), or undefined once done. */
  nextDeadline(): number | undefined {
    if (this.finished) return undefined;
    if (this.firstByteAt === undefined) return this.startMs + this.options.graceMs;
    const maxWait = this.firstByteAt + this.maxWaitMs;
    return this.acc ? Math.min(maxWait, this.lastChunkAt + this.idleMs) : maxWait;
  }

  feed(nowMs: number, event: FirstBatchEvent): FirstBatchDone | undefined {
    if (this.finished) return undefined;
    if (event.type === "chunk" && event.text) {
      this.firstByteAt ??= nowMs;
      this.lastChunkAt = nowMs;
      this.rest += event.text;
      return this.drain();
    }
    if (event.type === "eof") {
      const done = this.drain();
      if (done) return done;
      if (this.rest) {
        // The stream ended: the unterminated tail is a final line, not a partial one.
        if (!this.acc || this.acc.length + this.rest.length <= this.capUnits) {
          this.acc += this.rest;
          this.rest = "";
        }
      }
      return this.finish("eof", true);
    }
    const deadline = this.nextDeadline();
    if (deadline === undefined || nowMs < deadline) return undefined;
    if (this.firstByteAt === undefined) return this.finish("grace", false);
    if (this.acc && nowMs >= this.lastChunkAt + this.idleMs) return this.finish("idle", false);
    return this.finish("max-wait", false);
  }

  private drain(): FirstBatchDone | undefined {
    let newline: number;
    while ((newline = this.rest.indexOf("\n")) !== -1) {
      const line = this.rest.slice(0, newline + 1);
      if (this.acc && this.acc.length + line.length > this.capUnits)
        return this.finish("cap", false);
      this.acc += line;
      this.rest = this.rest.slice(newline + 1);
      if (this.acc.length >= this.capUnits) return this.finish("cap", false);
    }
    return undefined;
  }

  private finish(reason: FirstBatchDone["reason"], eof: boolean): FirstBatchDone {
    this.finished = true;
    return { reason, batch: this.acc, carry: this.rest, eof };
  }
}

/** A pull-based text source that can be peeked, so a lost race never loses a chunk. */
export class PipeSource {
  private pending: Promise<IteratorResult<string>> | undefined;
  private readonly iterator: AsyncIterator<string>;
  /**
   * `release` tears down the underlying stream (destroying fd 0). It is needed
   * because `return()` on a generator that is parked on a read of a silent pipe
   * would not run until that read ends.
   */
  constructor(
    source: AsyncIterable<string>,
    private readonly release?: () => void,
  ) {
    this.iterator = source[Symbol.asyncIterator]();
  }
  peek(): Promise<IteratorResult<string>> {
    return (this.pending ??= this.iterator.next());
  }
  take(): void {
    this.pending = undefined;
  }
  /** The carry-over first, then whatever is left of the source. */
  async *rest(carry: string): AsyncGenerator<string> {
    try {
      if (carry) yield carry;
      while (true) {
        const result = await this.peek();
        this.take();
        if (result.done) return;
        yield result.value;
      }
    } finally {
      this.close();
    }
  }
  /** Stop reading and release fd 0, so the producer sees EPIPE. */
  close(): void {
    try {
      this.release?.();
    } catch {
      // already closed
    }
    // Do not await: an outstanding read on an open pipe can block return().
    void this.iterator.return?.().catch(() => {});
  }
}

/** Run the first-batch state machine against a real source. */
export async function collectFirstBatch(
  source: PipeSource,
  options: FirstBatchOptions,
  clock: () => number = Date.now,
): Promise<FirstBatchDone> {
  const machine = new FirstBatch(clock(), options);
  while (true) {
    const deadline = machine.nextDeadline()!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      source.peek(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, deadline - clock()));
      }),
    ]).finally(() => clearTimeout(timer));
    let done: FirstBatchDone | undefined;
    if (outcome === null) {
      done = machine.feed(clock(), { type: "tick" });
    } else {
      source.take();
      done = outcome.done
        ? machine.feed(clock(), { type: "eof" })
        : machine.feed(clock(), { type: "chunk", text: outcome.value });
    }
    if (done) return done;
  }
}

// ---------------------------------------------------------------------------
// Composing the first prompt
// ---------------------------------------------------------------------------

export const STDIN_REMARK_COMPLETE = "Source: stdin (complete)";
export const STDIN_REMARK_STREAM = "Source: stdin (stream continues)";
export const STDIN_REMARK_PLAIN = "Source: stdin";

export type RenderEnvelope = (opts: { body: string; nonce?: string; remark: string }) => string;

/**
 * An envelope renderer for text piped into ay: sender `shell <identity>`, no
 * reply route, the given remark. The nonce is minted per call, after the body
 * is final, so it cannot appear in the body. Loads `buildEnvelope` lazily.
 */
export async function createEnvelopeRenderer(identity?: string): Promise<RenderEnvelope> {
  const [{ buildEnvelope }, { xmlText }, { randomBytes }, { formatIdentity }] = await Promise.all([
    import("./subcommands.ts"),
    import("./envelopeXml.ts"),
    import("node:crypto"),
    import("./identity.ts"),
  ]);
  const who = identity ?? formatIdentity({ cwd: process.cwd(), pid: process.pid });
  return ({ body, nonce, remark }) => {
    const { prefix, suffix } = buildEnvelope({
      nonce: nonce ?? randomBytes(4).toString("hex"),
      cli: "shell",
      identity: who,
      replyTarget: "",
      via: "observed",
      remark,
      inline: !/[\r\n]/.test(body),
    });
    return prefix + xmlText(body) + suffix;
  };
}

/** The whole-message check for a stream of piped lines: envelope and escaping included. */
export async function createFits(
  remark: string,
  { limit, identity }: { limit?: number; identity?: string } = {},
): Promise<(body: string) => boolean> {
  const [render, { stdinBodyFits, SEND_BODY_MAX_CHARS }] = await Promise.all([
    createEnvelopeRenderer(identity),
    import("./subcommands.ts"),
  ]);
  const overhead = render({ body: "\n", nonce: "00000000", remark }).length - 1;
  return stdinBodyFits(overhead, false, limit ?? SEND_BODY_MAX_CHARS);
}

/**
 * The prompt the agent starts with: the command-line prompt (already wrapped
 * for a nested spawn), a blank line, then the piped text inside an envelope.
 * With no command-line prompt the envelope alone is the prompt.
 *
 * The first batch is whole lines totalling at most `capUnits`, so it is not
 * cut, with one exception: a first line longer than the cap is truncated (see
 * {@link truncateToFit}) until its whole envelope fits within `capUnits`.
 */
export function composePrompt(opts: {
  prompt: string | undefined;
  batch: string;
  /** The stream ended with this batch and left nothing in the carry-over. */
  complete: boolean;
  render: RenderEnvelope;
  capUnits: number;
}): string {
  const remark = opts.complete ? STDIN_REMARK_COMPLETE : STDIN_REMARK_STREAM;
  let body = opts.batch;
  if (body.length > opts.capUnits)
    body = truncateToFit(
      body,
      (candidate) =>
        opts.render({ body: candidate, nonce: "00000000", remark }).length <= opts.capUnits,
    );
  const envelope = opts.render({ body, remark });
  return opts.prompt ? `${opts.prompt}\n\n${envelope}` : envelope;
}

// ---------------------------------------------------------------------------
// The controlling terminal
// ---------------------------------------------------------------------------

/** Parse `ps -o pgid=,tpgid=` output: true when the process is in the foreground. */
export function isForegroundOutput(output: string): boolean | undefined {
  const [pgid, tpgid] = output.trim().split(/\s+/).map(Number);
  if (!Number.isInteger(pgid) || !Number.isInteger(tpgid)) return undefined;
  return pgid === tpgid;
}

/**
 * Is this process in the foreground process group of its controlling terminal?
 * `cmd | ay codex &` is not: touching the tty from there stops the job
 * (SIGTTIN/SIGTTOU). Undefined when it cannot be determined.
 */
export function isForegroundProcess(
  pid = process.pid,
  run: (file: string, args: string[]) => string = (file, args) =>
    execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }),
): boolean | undefined {
  try {
    return isForegroundOutput(run("ps", ["-o", "pgid=,tpgid=", "-p", String(pid)]));
  } catch {
    return undefined;
  }
}

export interface ControllingTty {
  stream: tty.ReadStream;
  /** Restore the terminal mode and release the descriptor. Idempotent. */
  close(): void;
}

/**
 * Open /dev/tty for keystrokes when stdin is a pipe. The terminal stays in raw
 * mode until `close()`. Returns undefined (pipe-only, no error) when there is no
 * controlling terminal (ssh without -t, cron, CI), when the process is a
 * background job, or on Windows.
 */
export function openControllingTty(
  foreground: () => boolean | undefined = isForegroundProcess,
): ControllingTty | undefined {
  if (process.platform === "win32") return undefined;
  if (foreground() !== true) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync("/dev/tty", "r+");
    const stream = new tty.ReadStream(fd);
    stream.setRawMode(true);
    let closed = false;
    return {
      stream,
      close() {
        if (closed) return;
        closed = true;
        try {
          stream.setRawMode(false);
        } catch {
          /* already gone */
        }
        stream.destroy();
      },
    };
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The pump: everything after the first batch
// ---------------------------------------------------------------------------

/** How long to let the agent settle after its first ready cue before streaming. */
export const PUMP_SETTLE_MS = 200;

export interface PumpResult {
  /** 0 when the pipe ended or the agent exited; non-zero when delivery failed. */
  code: number;
  reason?: string;
}

/**
 * Stream the rest of the pipe to the agent with `ay send --stdin --lines`
 * semantics: 300 ms idle debounce, 2 s maximum wait, one message at a time,
 * stop when a delivery fails. `gate` opens once the agent is ready to take
 * messages (first ready cue, registration, prompt delivered); until then the
 * data waits in the OS pipe, so the producer blocks and nothing is dropped.
 *
 * A finite pipe flushes at EOF and the promise resolves; the agent session is
 * not affected. If `signal` aborts (the agent exited) the source is closed so
 * the producer sees EPIPE.
 */
export async function runPipePump(opts: {
  source: PipeSource;
  carry: string;
  gate: Promise<unknown>;
  deliver: (body: string) => Promise<number>;
  fits: (body: string) => boolean;
  signal: AbortSignal;
  settleMs?: number;
  debounceMs?: number;
  maxWaitMs?: number;
}): Promise<PumpResult> {
  const stop = () => opts.source.close();
  opts.signal.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([
      opts.gate,
      new Promise<void>((resolve) => opts.signal.addEventListener("abort", () => resolve())),
    ]);
    if (opts.signal.aborted) return { code: 0 };
    await new Promise((resolve) => setTimeout(resolve, opts.settleMs ?? PUMP_SETTLE_MS));
    if (opts.signal.aborted) return { code: 0 };
    const code = await sendStdinLines(
      opts.source.rest(opts.carry),
      (body) => (opts.signal.aborted ? Promise.resolve(1) : opts.deliver(body)),
      opts.fits,
      { oversize: "truncate", debounceMs: opts.debounceMs, maxWaitMs: opts.maxWaitMs },
    );
    if (opts.signal.aborted) return { code: 0 };
    return code ? { code, reason: "delivery to the agent failed" } : { code: 0 };
  } catch (error) {
    if (opts.signal.aborted) return { code: 0 };
    stop();
    return { code: 1, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    opts.signal.removeEventListener("abort", stop);
  }
}
