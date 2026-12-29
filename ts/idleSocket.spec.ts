import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { IdleHooks } from "./idleHooks.ts";
import { callIdle, listenIdle } from "./idleSocket.ts";

// Exercise framing independently of Unix socket support and OS file modes.
class Endpoint extends EventEmitter {
  peer!: Endpoint;
  setEncoding() {}
  setTimeout(_ms: number, fire: () => void) {
    this.once("timeout", fire);
  }
  pause() {
    this.removeAllListeners("data");
  }
  destroy() {
    this.emit("close");
    this.peer.emit("close");
  }
  write(data: string) {
    this.peer.emit("data", data.slice(0, 2));
    this.peer.emit("data", data.slice(2));
  }
  end(data: string) {
    this.write(data);
    this.destroy();
  }
}
let accept: (socket: Endpoint) => void;
let client: Endpoint;
let server: Endpoint;
vi.mock("node:net", () => ({
  createServer(callback: typeof accept) {
    accept = callback;
    return {
      once() {},
      listen(_file: string, ready: () => void) {
        ready();
      },
      unref() {},
      close() {},
    };
  },
  createConnection() {
    client = new Endpoint();
    server = new Endpoint();
    client.peer = server;
    server.peer = client;
    accept(server);
    queueMicrotask(() => client.emit("connect"));
    return client;
  },
}));
vi.mock("node:fs/promises", () => ({
  mkdir: async () => {},
  lstat: async (file: string) => {
    if (file.endsWith(".sock")) throw new Error("missing");
    return { isDirectory: () => true, uid: process.getuid?.(), mode: 0o700 };
  },
}));
afterEach(() => vi.unstubAllEnvs());

it("reassembles fragmented messages and rejects a stale session", async () => {
  vi.stubEnv("AGENT_YES_HOME", process.platform === "win32" ? "C:/test" : "/test");
  const hooks = new IdleHooks("current", "claude");
  const close = await listenIdle(() => hooks);
  try {
    expect(await callIdle(1111, "current", { op: "list" })).toEqual({ ok: true, hooks: [] });
    expect(await callIdle(1111, "old", { op: "list" })).toMatchObject({ ok: false });
  } finally {
    close();
  }
});

it("rejects an oversized frame or a timeout without dispatching the request", async () => {
  vi.stubEnv("AGENT_YES_HOME", process.platform === "win32" ? "C:/test" : "/test");
  const get = vi.fn(() => undefined);
  const close = await listenIdle(get);
  try {
    await expect(callIdle(1111, "a".repeat(17000), { op: "list" })).rejects.toThrow(
      /No idle response/,
    );
    const pending = callIdle(1111, "current", { op: "list" });
    server.emit("timeout");
    client.removeAllListeners("connect");
    await expect(pending).rejects.toThrow(/No idle response/);
    expect(get).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

it("rejects malformed replies and socket paths beyond the platform limit", async () => {
  vi.stubEnv("AGENT_YES_HOME", process.platform === "win32" ? "C:/test" : "/test");
  accept = (socket) => socket.once("data", () => socket.end("invalid\n"));
  await expect(callIdle(1111, "current", { op: "list" })).rejects.toThrow(SyntaxError);
  vi.stubEnv("AGENT_YES_HOME", "a".repeat(110));
  await expect(listenIdle(() => undefined)).rejects.toThrow(/path too long/);
});
