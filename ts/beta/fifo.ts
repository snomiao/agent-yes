import { execaSync } from "execa";
import { closeSync, constants, mkdirSync, openSync, readSync } from "fs";
import { unlink } from "fs/promises";
import { dirname } from "path";
import { StringDecoder } from "string_decoder";
import { logger } from "../logger.ts";
import { createServer } from "net";
import { ownEnv } from "../ownEnv.ts";

/**
 * Creates an IPC stream (FIFO on Linux and macOS, Named Pipes on Windows) for additional stdin input
 * @param cli - The CLI name for logging purposes
 * @param customPath - Optional custom path for the IPC file; if provided, uses this instead of generating a path
 * @returns An object with stream and cleanup function, or null if failed
 */
export async function createFifoStream(
  cli: string,
  customPath?: string,
): Promise<(AsyncDisposable & { stream: ReadableStream<string> }) | null> {
  if (process.platform === "win32") {
    return await createWindowsNamedPipe(cli, customPath);
  } else if (process.platform === "linux" || process.platform === "darwin") {
    return await createUnixFifo(cli, customPath);
  } else {
    logger.warn(`[${cli}-yes] IPC not supported on platform: ${process.platform}`);
    return null;
  }
}

/**
 * Creates a Windows named pipe for IPC
 */
async function createWindowsNamedPipe(
  cli: string,
  customPath?: string,
): Promise<(AsyncDisposable & { stream: ReadableStream<string> }) | null> {
  try {
    // Use customPath directly if provided (should already be in Windows pipe format)
    // Otherwise generate a new pipe path
    let pipePath: string;
    if (customPath) {
      pipePath = customPath;
    } else {
      const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17);
      const randomSuffix = Math.random().toString(36).substring(2, 5);
      pipePath = `\\\\.\\pipe\\agent-yes-${timestamp}${randomSuffix}`;
    }

    logger.info(`[${cli}-yes] Creating Windows named pipe at ${pipePath}`);

    const server = createServer();
    let connection: any = null;
    let isClosing = false;

    // Create a ReadableStream that handles data from the named pipe
    const stream = new ReadableStream<string>({
      start(controller) {
        server.on("connection", (socket) => {
          connection = socket;
          logger.info(`[${cli}-yes] Client connected to named pipe`);

          socket.on("data", (chunk) => {
            const data = chunk.toString();
            logger.debug(`[${cli}-yes] Received data via named pipe: ${data}`);
            controller.enqueue(data);
          });

          socket.on("end", () => {
            logger.debug(`[${cli}-yes] Client disconnected from named pipe`);
            connection = null;
          });

          socket.on("error", (error) => {
            logger.warn(`[${cli}-yes] Named pipe socket error:`, error);
            if (!isClosing) {
              controller.error(error);
            }
          });
        });

        server.on("error", (error) => {
          logger.warn(`[${cli}-yes] Named pipe server error:`, error);
          if (!isClosing) {
            controller.error(error);
          }
        });

        server.listen(pipePath, () => {
          logger.info(`[${cli}-yes] Named pipe server listening at ${pipePath}`);
        });
      },

      cancel() {
        isClosing = true;
        if (connection) {
          connection.end();
        }
        server.close();
      },
    });

    const cleanup = async () => {
      isClosing = true;
      if (connection) {
        connection.end();
      }
      server.close();
      logger.info(`[${cli}-yes] Cleaned up Windows named pipe at ${pipePath}`);
    };

    // Cleanup on process exit
    process.on("exit", () => cleanup().catch(() => null));
    process.on("SIGINT", () => cleanup().catch(() => null));
    process.on("SIGTERM", () => cleanup().catch(() => null));

    return {
      stream: stream,
      [Symbol.asyncDispose]: cleanup,
    };
  } catch (error) {
    logger.warn(`[${cli}-yes] Failed to create Windows named pipe:`, error);
    return null;
  }
}

/**
 * Read a non-blocking FIFO descriptor as a stream of strings, by polling.
 *
 * `fs.createReadStream` on an O_NONBLOCK descriptor is not usable here: an empty
 * FIFO answers read() with EAGAIN, which bun (Linux) and node both surface as a
 * stream error that closes the stream on the spot. The stream then ends at once
 * and, merged into the keyboard stream, takes keystrokes down with it (`ay`
 * on Linux stopped forwarding typed and piped input). EAGAIN here only means
 * "nothing yet", so it is retried on the next tick.
 *
 * The descriptor is closed by `stop()`; the stream ends then.
 */
export function pollFifoStream(
  fd: number,
  pollMs = 25,
): { stream: ReadableStream<string>; stop: () => void } {
  let stop = () => {};
  const stream = new ReadableStream<string>({
    start(controller) {
      const decoder = new StringDecoder("utf8");
      const buffer = Buffer.alloc(65536);
      let stopped = false;
      // Downstream backpressure: while the stream's queue is full (nobody is pulling),
      // leave the bytes in the FIFO instead of buffering without bound in memory.
      const full = () => controller.desiredSize !== null && controller.desiredSize <= 0;
      const timer = setInterval(() => {
        try {
          for (;;) {
            if (full()) return;
            const n = readSync(fd, buffer, 0, buffer.length, null);
            if (n === 0) return; // no writer at the moment: nothing yet
            const text = decoder.write(buffer.subarray(0, n));
            if (text) controller.enqueue(text);
            if (n < buffer.length) return;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EAGAIN") return; // empty
          stop(); // closed under us, or a real error: end the stream
        }
      }, pollMs);
      timer.unref?.();
      stop = () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
    },
    cancel() {
      stop();
    },
  });
  return { stream, stop: () => stop() };
}

/**
 * Creates a FIFO for IPC on Linux and macOS
 */
async function createUnixFifo(
  cli: string,
  customPath?: string,
): Promise<(AsyncDisposable & { stream: ReadableStream<string> }) | null> {
  let fifoPath: string | null = null;
  let stopReading: (() => void) | null = null;

  logger.debug(`[${cli}-yes] Creating FIFO with customPath: ${customPath}`);

  try {
    if (customPath) {
      fifoPath = customPath;
    } else {
      const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17);
      const randomSuffix = Math.random().toString(36).substring(2, 5);
      fifoPath = `/tmp/agent-yes-${timestamp}${randomSuffix}.stdin`;
    }

    // Ensure the directory exists
    try {
      mkdirSync(dirname(fifoPath), { recursive: true });
    } catch (dirError) {
      logger.warn(`[${cli}-yes] Failed to create FIFO directory: ${dirError}`);
      return null;
    }

    // Create the named pipe. Pass the path as a single argv entry (array form) —
    // NOT a command string: execaCommandSync splits on whitespace and does NOT
    // interpret shell quotes, so a quoted `mkfifo '<path>'` string handed mkfifo
    // the literal quotes, turning an absolute path into a bogus relative one
    // ("No such file or directory" even though the dir exists). argv form needs
    // no quoting and handles spaces/special chars in the path safely.
    const mkfifoResult = execaSync("mkfifo", ["-m", "600", fifoPath], {
      env: ownEnv(),
      extendEnv: false,
      reject: false,
    });

    if (mkfifoResult.exitCode !== 0) {
      logger.warn(`[${cli}-yes] mkfifo command failed with exit code ${mkfifoResult.exitCode}`);
      logger.warn(`[${cli}-yes] Command: mkfifo ${fifoPath}`);
      if (mkfifoResult.stderr) {
        logger.warn(`[${cli}-yes] mkfifo stderr: ${mkfifoResult.stderr}`);
      }
      if (mkfifoResult.stdout) {
        logger.warn(`[${cli}-yes] mkfifo stdout: ${mkfifoResult.stdout}`);
      }
      return null;
    }

    logger.info(`[${cli}-yes] Created FIFO at ${fifoPath}`);

    // Open the FIFO for reading.
    // Use O_NONBLOCK so open() returns immediately without waiting for a writer.
    // Then open the write-end in this process and keep it open for the session lifetime
    // so that external writers closing does not deliver EOF to the reader.
    try {
      const readFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
      const polled = pollFifoStream(readFd);
      stopReading = () => {
        polled.stop();
        try {
          closeSync(readFd);
        } catch {}
      };

      // Keep write-end open in this process. O_NONBLOCK succeeds immediately because
      // the read-end is already open above.
      const dummyWriteFd = openSync(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK);

      logger.info(`[${cli}-yes] FIFO opened for reading`);

      // Cleanup FIFO function
      const cleanupFifo = async () => {
        try {
          closeSync(dummyWriteFd);
        } catch {}
        if (stopReading) {
          try {
            stopReading();
            logger.debug(`[${cli}-yes] Closed FIFO stream`);
          } catch (error) {
            logger.debug(`[${cli}-yes] Error closing FIFO stream:`, { error });
          }
        }
        if (fifoPath) {
          try {
            await unlink(fifoPath).catch(() => null);
            logger.info(`[${cli}-yes] Cleaned up FIFO at ${fifoPath}`);
          } catch {}
        }
      };

      process.on("exit", () => {
        if (fifoPath) unlink(fifoPath).catch(() => null);
      });
      process.on("SIGINT", async () => {
        await cleanupFifo();
      });
      process.on("SIGTERM", async () => {
        await cleanupFifo();
      });

      return {
        stream: polled.stream,
        [Symbol.asyncDispose]: cleanupFifo,
      };
    } catch (error) {
      logger.warn(`[${cli}-yes] Failed to open FIFO at ${fifoPath}:`, {
        error,
      });
      if (error instanceof Error) {
        logger.warn(`[${cli}-yes] Error details: ${error.message}`);
        if (error.stack) {
          logger.debug(`[${cli}-yes] Stack trace: ${error.stack}`);
        }
      }
      // Clean up the FIFO if we failed to open it
      if (fifoPath) {
        unlink(fifoPath).catch(() => null);
      }
      return null;
    }
  } catch (error) {
    logger.warn(`[${cli}-yes] Failed to create FIFO:`, { error });
    if (error instanceof Error) {
      logger.warn(`[${cli}-yes] Error details: ${error.message}`);
    }
    if (fifoPath) {
      unlink(fifoPath).catch(() => null);
    }
    return null;
  }
}
