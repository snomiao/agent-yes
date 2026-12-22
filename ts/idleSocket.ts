import { createConnection, createServer, type Socket } from "node:net";
import { mkdir, lstat, unlink } from "node:fs/promises";
import path from "node:path";
import { agentYesHome } from "./agentYesHome.ts";
import type { IdleRequest, IdleReply, IdleHooks } from "./idleHooks.ts";

function socketPath(pid: number) {
  const file = path.resolve(agentYesHome(), "idle", pid + ".sock");
  if (Buffer.byteLength(file) >= (process.platform === "darwin" ? 104 : 108))
    throw new Error("Idle socket path too long. Use a shorter AGENT_YES_HOME");
  return file;
}

function receive(socket: Socket, max: number, parse: (line: string) => void) {
  socket.setTimeout(3000, () => socket.destroy());
  let data = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    data += chunk;
    if (Buffer.byteLength(data) > max) {
      socket.destroy();
      return;
    }
    const end = data.indexOf("\n");
    if (end < 0) return;
    socket.pause();
    parse(data.slice(0, end));
  });
}

export async function listenIdle(get: () => IdleHooks | undefined, pid = process.pid) {
  const file = socketPath(pid);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error("Idle socket directory must be private");
  // A PID can be reused after a crash. Only remove a stale socket in
  // the private directory, never a regular file or a symlink.
  if ((await lstat(file).catch(() => null))?.isSocket()) await unlink(file);
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    receive(socket, 16384, (line) => {
      let reply: IdleReply;
      try {
        const req = JSON.parse(line);
        const hooks = get();
        if (!hooks || req.agentId !== hooks.agentId) throw new Error("Agent session changed");
        reply = hooks.request(req);
      } catch (error) {
        reply = { ok: false, error: error instanceof Error ? error.message : "Invalid request" };
      }
      socket.end(JSON.stringify(reply) + "\n");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(file, resolve);
  });
  server.unref();
  return () => server.close();
}

export function callIdle(pid: number, agentId: string, request: IdleRequest): Promise<IdleReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(pid));
    socket.on("error", reject);
    socket.on("close", () =>
      reject(new Error("No idle response. Check the current list before retrying.")),
    );
    receive(socket, 65536, (line) => {
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
    socket.on("connect", () => socket.write(JSON.stringify({ ...request, agentId }) + "\n"));
  });
}
