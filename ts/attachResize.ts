import { rm, writeFile } from "fs/promises";

export interface AttachTerminalSize {
  cols: number;
  rows: number;
}

export interface AttachResizeControllerOptions {
  pid: number;
  winsizePath: string;
  daemonBase: string | null;
  daemonToken: string;
  capViewer: string;
  verbose: boolean;
  getSize: () => AttachTerminalSize;
  fetchImpl?: typeof fetch;
  writeFileImpl?: (filePath: string, data: string) => Promise<void>;
  rmImpl?: (filePath: string, options?: { force?: boolean }) => Promise<void>;
  killImpl?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
  writeStderr?: (chunk: string) => unknown;
  now?: () => number;
  platform?: NodeJS.Platform;
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
  sleep?: (ms: number) => Promise<void>;
}

export interface AttachResizeController {
  logMode: () => void;
  sendResize: (options?: { heartbeat?: boolean }) => Promise<void>;
  nudgeWin32DirectIfNeeded: () => Promise<void>;
  startHeartbeat: () => void;
  withdraw: () => Promise<void>;
  isCapMode: () => boolean;
}

const CAP_HEARTBEAT_MS = 5000;
const DIRECT_HEARTBEAT_MS = 10_000;

/**
 * Coordinates PTY size reporting for `ay attach` across daemon cap mode and
 * direct winsize-file fallback without spamming stderr in interactive sessions.
 */
export function createAttachResizeController(
  opts: AttachResizeControllerOptions,
): AttachResizeController {
  const {
    pid,
    winsizePath,
    daemonBase,
    daemonToken,
    capViewer,
    verbose,
    getSize,
    fetchImpl = fetch,
    writeFileImpl = (filePath, data) => writeFile(filePath, data),
    rmImpl = (filePath, options) => rm(filePath, options),
    killImpl = (targetPid, signal) => process.kill(targetPid, signal),
    writeStderr = (chunk) => process.stderr.write(chunk),
    now = () => Date.now(),
    platform = process.platform,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = opts;

  let capMode = Boolean(daemonBase);
  let sizeWarned = false;
  let lastLoggedKey: string | null = null;
  let lastDirectWriteAt = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let withdrawn = false;

  const logResizeOnce = (key: string, line: string, heartbeat: boolean) => {
    if (!verbose) return;
    if (heartbeat && key === lastLoggedKey) return;
    lastLoggedKey = key;
    writeStderr(line);
  };

  const writeWinsizeDirect = async (cols: number, rows: number, heartbeat = false) => {
    try {
      const ts = now();
      await writeFileImpl(winsizePath, `${cols} ${rows} ${ts}\n`);
      lastDirectWriteAt = ts;
      logResizeOnce(
        `direct:${cols}x${rows}`,
        `[api/resize] pid=${pid} ${cols}x${rows} src=ay-attach-direct\n`,
        heartbeat,
      );
      try {
        killImpl(pid, "SIGWINCH");
      } catch {
        /* agent died — handled by alive check */
      }
    } catch {
      /* ignore */
    }
  };

  const logMode = () => {
    if (!verbose) return;
    writeStderr(
      `[ay-attach] pid=${pid} daemon=${daemonBase ?? "none"} ` +
        `token=${daemonToken ? "yes" : "empty"} mode=${capMode ? "cap" : "direct"}\n`,
    );
  };

  const sendResize = async (options?: { heartbeat?: boolean }) => {
    const heartbeat = options?.heartbeat ?? false;
    const { cols, rows } = getSize();
    // Size not ready yet (a freshly-allocated pty — e.g. under script(1) — reports
    // 0x0 for a beat): skip rather than drive the agent to 0x0.
    if (cols < 1 || rows < 1) {
      if (verbose && !sizeWarned) {
        sizeWarned = true;
        writeStderr(
          `[ay-attach] pid=${pid} terminal size unavailable (${cols}x${rows}) — not reporting yet\n`,
        );
      }
      return;
    }

    // Cap path: POST /api/resize (cap-report; the daemon publishCap+scheduleNego's it).
    // "" is a valid token (a localhost daemon without .serve-token accepts it as
    // master) — gate on daemonBase rather than token.
    if (capMode && daemonBase) {
      try {
        const res = await fetchImpl(
          `${daemonBase}/api/resize/${encodeURIComponent(String(pid))}?token=${encodeURIComponent(daemonToken)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ cols, rows, viewer: capViewer }),
          },
        );
        if (res.ok) {
          logResizeOnce(
            `cap:${cols}x${rows}`,
            `[api/resize] pid=${pid} ${cols}x${rows} src=ay-attach-cap\n`,
            heartbeat,
          );
          return;
        }
      } catch {
        /* daemon vanished mid-session — fall through to the direct write */
      }
      capMode = false; // stop retrying the daemon; drive the winsize ourselves
    }

    await writeWinsizeDirect(cols, rows, heartbeat);
  };

  const nudgeWin32DirectIfNeeded = async () => {
    // Windows: ConPTY only ever emits DIFFS against its own model of the screen,
    // so a size CHANGE makes ConPTY repaint the whole viewport with absolute
    // addressing before we report the real size.
    if (platform === "win32" && !capMode) {
      const { cols, rows } = getSize();
      if (cols > 0 && rows > 1) {
        await writeWinsizeDirect(cols, rows - 1);
        await sleep(400);
      }
    }
  };

  const tickHeartbeat = async () => {
    if (withdrawn) return;
    if (capMode) {
      await sendResize({ heartbeat: true });
      return;
    }
    // Keep the direct winsize file fresh while attached (WINSIZE_STALE_MS is 30s) —
    // timestamp only, no SIGWINCH, so an unchanged size never triggers a redraw.
    const ts = now();
    if (ts - lastDirectWriteAt < DIRECT_HEARTBEAT_MS) return;
    const { cols, rows } = getSize();
    if (cols > 0 && rows > 0) {
      lastDirectWriteAt = ts;
      await writeFileImpl(winsizePath, `${cols} ${rows} ${ts}\n`).catch(() => {});
    }
  };

  const startHeartbeat = () => {
    if (heartbeatTimer !== null || withdrawn) return;
    heartbeatTimer = setIntervalImpl(() => {
      void tickHeartbeat();
    }, CAP_HEARTBEAT_MS);
  };

  const withdraw = async () => {
    withdrawn = true;
    if (heartbeatTimer !== null) {
      clearIntervalImpl(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (!capMode) {
      await rmImpl(winsizePath, { force: true }).catch(() => {});
      try {
        killImpl(pid, "SIGWINCH");
      } catch {
        /* agent gone, or no SIGWINCH on this platform — the poll/TTL handles it */
      }
    }
    if (!daemonBase) return;
    try {
      // Withdraw by reporting presence for THIS pid with NO cap so the daemon
      // removes our entry and re-negotiates immediately.
      await fetchImpl(`${daemonBase}/api/presence?token=${encodeURIComponent(daemonToken)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ viewer: capViewer, agent: pid }),
      });
    } catch {
      /* daemon gone — its TTL will prune our cap */
    }
  };

  return {
    logMode,
    sendResize,
    nudgeWin32DirectIfNeeded,
    startHeartbeat,
    withdraw,
    isCapMode: () => capMode,
  };
}
