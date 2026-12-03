// `ay share rotate` end to end against a stand-in daemon: a local HTTP server
// that accepts one bearer token, and a fake restart that makes it load the
// token (and host the room) on disk. Nothing real is restarted; the secrets
// are synthetic and live in a throwaway AGENT_YES_HOME.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareRuntime } from "./share.ts";
import type { RotateTarget } from "./shareCore.ts";
import { formatRotation, mintJoinSecret, rotateShare, type RotateDeps } from "./shareRotate.ts";

const OLD_TOKEN = "ab".repeat(20);
const OLD_ROOM = "r000000000000";
const OLD_VIEW = "cd".repeat(32);
const OLD_JOIN = `j1.${"ef".repeat(32)}`;
const OLD_ROOM_URL = `webrtc://${OLD_ROOM}:e1.${OLD_VIEW}@s.agent-yes.com`;
const DEAD_PID = 2_147_483_646;

let home: string;
let savedHome: string | undefined;
let server: Server;
let port: number;
/** The token the stand-in daemon accepts; `extra` is also accepted when set. */
let accepted = "";
let extra = "";

beforeEach(async () => {
  savedHome = process.env.AGENT_YES_HOME;
  home = await mkdtemp(path.join(tmpdir(), "ay-rotate-"));
  process.env.AGENT_YES_HOME = home;
  accepted = OLD_TOKEN;
  extra = "";
  server = createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    const ok = auth === `Bearer ${accepted}` || (!!extra && auth === `Bearer ${extra}`);
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(ok ? `{"version":"0.0.0"}` : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (savedHome === undefined) delete process.env.AGENT_YES_HOME;
  else process.env.AGENT_YES_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

const file = (name: string) => path.join(home, name);
const readText = (name: string) => readFile(file(name), "utf-8").catch(() => null);
const listing = async () => (await readdir(home)).sort();

async function status(p: number, token: string): Promise<number | null> {
  try {
    return (
      await fetch(`http://127.0.0.1:${p}/api/version`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status;
  } catch {
    return null;
  }
}

interface Setup {
  args?: string[] | null;
  http?: boolean;
  runtime?: ShareRuntime;
  env?: Record<string, string>;
  approve?: boolean;
  /** What the fake restart does; default: load the token and host the room on disk. */
  restart?: () => Promise<number>;
}

/** A restart of the stand-in daemon: it loads the token file and hosts the room file. */
async function realisticRestart(runtime: ShareRuntime): Promise<number> {
  accepted = ((await readText(".serve-token")) ?? "").trim();
  const room = (await readText(runtime === "rust" ? ".share-room-ayrs" : ".share-room")) ?? "";
  const id = /^webrtc:\/\/([^:]+):/.exec(room)?.[1];
  if (id && runtime === "rust") {
    await rm(file(`.share-host-${OLD_ROOM}.pid`), { force: true });
    await writeFile(file(`.share-host-${id}.pid`), `${process.pid}\nhost=alpha\n`);
  }
  if (id && runtime === "ts")
    await writeFile(file(".share-link"), `https://agent-yes.com/w/#${id}:e1.x`);
  return 0;
}

function setup(s: Setup = {}) {
  const args = s.args === undefined ? ["--port", String(port)] : s.args;
  const runtime = s.runtime ?? "rust";
  const out: string[] = [];
  const err: string[] = [];
  const deps: RotateDeps = {
    async inspect() {
      const token = ((await readText(".serve-token")) ?? "").trim();
      const p = s.http === false ? null : port;
      return { args, port: p, httpUp: p !== null && (await status(p, token)) === 200 };
    },
    runtime: async () => runtime,
    daemonEnv: async () => s.env ?? {},
    confirm: vi.fn(async () => s.approve ?? true),
    restart: vi.fn(s.restart ?? (() => realisticRestart(runtime))),
    status,
    pidAlive: (pid) => pid === process.pid,
    sleep: async () => {},
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    verifyMs: 30,
  };
  const text = () => out.join("") + err.join("");
  return { deps, out: () => out.join(""), err: () => err.join(""), text };
}

/** Every secret, old and new, that output must never contain. */
async function leaks(text: string): Promise<string[]> {
  const token = (await readText(".serve-token"))?.trim();
  const room = (await readText(".share-room-ayrs")) ?? (await readText(".share-room")) ?? "";
  const view = /:e1\.([0-9a-f]+)@/.exec(room)?.[1];
  const joins = await Promise.all(
    (await listing()).filter((n) => n.startsWith(".share-join-")).map((n) => readText(n)),
  );
  return [OLD_TOKEN, OLD_VIEW, OLD_JOIN, token, view, ...joins]
    .filter((x): x is string => !!x)
    .filter((secret) => text.includes(secret));
}

const run = (target: RotateTarget, deps: RotateDeps) => rotateShare(target, deps);

describe("ay share rotate --token", () => {
  it("mints a new token, restarts, and proves the old one is refused", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN, { mode: 0o600 });
    const h = setup();
    expect(await run("token", h.deps)).toBe(0);
    const fresh = (await readText(".serve-token"))!.trim();
    expect(fresh).toMatch(/^[0-9a-f]{40}$/);
    expect(fresh).not.toBe(OLD_TOKEN);
    if (process.platform !== "win32")
      expect((await stat(file(".serve-token"))).mode & 0o777).toBe(0o600);
    expect(h.out()).toContain(`new token: ${file(".serve-token")} (0600)`);
    expect(h.out()).toContain(`verified: the new token works: 127.0.0.1:${port}/api/version`);
    expect(h.out()).toContain("verified: the old token is refused (HTTP 401)");
    expect(h.deps.restart).toHaveBeenCalledOnce();
    expect(await leaks(h.text())).toEqual([]);
  });

  it("shows the exact plan before changing anything", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup();
    await run("token", h.deps);
    const [why, cmds] = vi.mocked(h.deps.confirm).mock.calls[0]!;
    expect(why).toContain("stops working");
    expect(cmds).toEqual([
      ["rm", file(".serve-token")],
      ["ay", "serve", "restart"],
    ]);
  });

  it("changes nothing without a yes", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({ approve: false });
    expect(await run("token", h.deps)).toBe(1);
    expect(await readText(".serve-token")).toBe(OLD_TOKEN);
    expect(h.deps.restart).not.toHaveBeenCalled();
    expect(h.err()).toContain("not changed");
  });

  it("refuses without an installed daemon, before minting anything", async () => {
    const h = setup({ args: null });
    expect(await run("token", h.deps)).toBe(1);
    expect(h.err()).toContain("no serve daemon is installed");
    expect(await listing()).toEqual([]);
    expect(h.deps.confirm).not.toHaveBeenCalled();
  });

  it("says when the restart failed and where the new token already is", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({ restart: async () => 3 });
    expect(await run("token", h.deps)).toBe(3);
    expect(h.err()).toContain("did not restart (exit 3)");
    expect(h.err()).toContain("run `ay serve restart`");
    expect((await readText(".serve-token"))!.trim()).not.toBe(OLD_TOKEN);
    expect(await leaks(h.text())).toEqual([]);
  });

  it("fails when the daemon never picks up the new token", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({ restart: async () => 0 }); // "restarted", still on the old token
    expect(await run("token", h.deps)).toBe(1);
    expect(h.out()).toContain("FAILED: the daemon did not answer with the new token");
  });

  it("fails when the old token still works", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({
      restart: async () => {
        await realisticRestart("rust");
        extra = OLD_TOKEN; // a daemon that kept accepting the old token
        return 0;
      },
    });
    expect(await run("token", h.deps)).toBe(1);
    expect(h.out()).toContain("FAILED: the old token was not refused: HTTP 200, expected HTTP 401");
  });

  it("does not count no answer as a refusal", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup();
    h.deps.status = async (p, token) => (token === OLD_TOKEN ? null : status(p, token));
    expect(await run("token", h.deps)).toBe(1);
    expect(h.out()).toContain("the old token was not refused: no answer");
  });

  it("says what it could not check for a daemon without HTTP", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({ args: ["--webrtc"], http: false });
    expect(await run("token", h.deps)).toBe(0);
    expect(h.out()).toContain(
      "not verified: not checked over HTTP: the daemon serves no HTTP port",
    );
  });

  it("mints the first token when there was none, and says there was nothing to refuse", async () => {
    accepted = "";
    const h = setup();
    expect(await run("token", h.deps)).toBe(0);
    expect(h.out()).toContain("not verified: there was no old token to test");
  });

  it("refuses a daemon installed with --token: it never reads the file", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    for (const args of [
      ["--port", "7432", "--token", "synthetic"],
      ["--port", "7432", "--token=synthetic"],
    ]) {
      const h = setup({ args });
      expect(await run("token", h.deps)).toBe(1);
      expect(h.err()).toContain("installed with --token");
      expect(h.deps.confirm).not.toHaveBeenCalled();
    }
    expect(await readText(".serve-token")).toBe(OLD_TOKEN);
  });

  it("is allowed on a member host: the token is this host's own", async () => {
    await writeFile(file(".serve-token"), OLD_TOKEN);
    const h = setup({ args: ["--port", String(port), "--webrtc", "--join"] });
    expect(await run("token", h.deps)).toBe(0);
  });
});

describe("ay share rotate --room / --join", () => {
  const owner = ["--webrtc"];
  const roomFile = (runtime: ShareRuntime = "rust") =>
    file(runtime === "rust" ? ".share-room-ayrs" : ".share-room");
  const newRoomId = async (runtime: ShareRuntime = "rust") =>
    /^webrtc:\/\/([^:]+):/.exec((await readFile(roomFile(runtime), "utf-8")).trim())?.[1];

  async function ownerRoom(opts: { join?: boolean; runtime?: ShareRuntime } = {}) {
    await writeFile(roomFile(opts.runtime), OLD_ROOM_URL, { mode: 0o600 });
    // The old host: a dead pid, as after the restart killed it.
    await writeFile(file(`.share-host-${OLD_ROOM}.pid`), `${DEAD_PID}\n`);
    if (opts.join) await writeFile(file(`.share-join-${OLD_ROOM}`), OLD_JOIN, { mode: 0o600 });
  }

  it("--room moves to a new room on the same signaling host and verifies who hosts it", async () => {
    await ownerRoom();
    const h = setup({ args: owner, http: false });
    expect(await run("room", h.deps)).toBe(0);
    const room = await newRoomId();
    expect(room).toMatch(/^r[0-9a-f]{12}$/);
    expect(room).not.toBe(OLD_ROOM);
    expect(await readFile(roomFile(), "utf-8")).toMatch(/@s\.agent-yes\.com$/);
    const out = h.out();
    expect(out).toContain(`rotated the room: ${OLD_ROOM} -> ${room}`);
    expect(out).toContain(`verified: ${roomFile()} holds the new room`);
    expect(out).toContain(`verified: pid ${process.pid} hosts the new room`);
    expect(out).toContain(`verified: no live process hosts the old room ${OLD_ROOM}`);
    expect(out).toContain(`Every viewer link of room ${OLD_ROOM} stops working.`);
    expect(out).not.toContain("invite --member");
    // No join requirement appears out of nowhere.
    expect((await listing()).filter((n) => n.startsWith(".share-join-"))).toEqual([]);
    expect(await leaks(h.text())).toEqual([]);
  });

  it("--room keeps a room's join requirement: it mints a join secret for the new room", async () => {
    await ownerRoom({ join: true });
    const h = setup({ args: owner, http: false });
    expect(await run("room", h.deps)).toBe(0);
    const room = (await newRoomId())!;
    const join = await readText(`.share-join-${room}`);
    expect(join).toMatch(/^j1\.[0-9a-f]{64}$/);
    expect(join).not.toBe(OLD_JOIN);
    if (process.platform !== "win32")
      expect((await stat(file(`.share-join-${room}`))).mode & 0o777).toBe(0o600);
    expect(await readText(`.share-join-${OLD_ROOM}`)).toBeNull();
    const out = h.out();
    expect(out).toContain(`new join secret: ${file(`.share-join-${room}`)} (0600)`);
    expect(out).toContain("verified: the old room's join secret is deleted");
    expect(out).toContain("every member must re-join");
    expect(out).toContain("run `ay share invite --member` for each member");
    const [, cmds] = vi.mocked(h.deps.confirm).mock.calls[0]!;
    expect(cmds[0]).toEqual(["rm", roomFile(), file(`.share-join-${OLD_ROOM}`)]);
    expect(await leaks(h.text())).toEqual([]);
  });

  it("keeps the old join secret until the restart succeeded: the old daemon still reads it", async () => {
    await ownerRoom({ join: true });
    let presentAtRestart: string | null = null;
    const h = setup({
      args: owner,
      http: false,
      restart: async () => {
        presentAtRestart = await readText(`.share-join-${OLD_ROOM}`);
        return 2;
      },
    });
    expect(await run("room", h.deps)).toBe(2);
    expect(presentAtRestart).toBe(OLD_JOIN);
    // The restart failed: the old daemon keeps hosting with its join secret.
    expect(await readText(`.share-join-${OLD_ROOM}`)).toBe(OLD_JOIN);
    expect(h.err()).toContain("did not restart (exit 2)");
    expect(await leaks(h.text())).toEqual([]);
  });

  it("--join is a new room and a new join secret, and says every link breaks", async () => {
    await ownerRoom();
    const h = setup({ args: owner, http: false });
    expect(await run("join", h.deps)).toBe(0);
    const room = (await newRoomId())!;
    expect(room).not.toBe(OLD_ROOM);
    expect(await readText(`.share-join-${room}`)).toMatch(/^j1\.[0-9a-f]{64}$/);
    const [why] = vi.mocked(h.deps.confirm).mock.calls[0]!;
    expect(why).toContain("pins a room's host token");
    expect(why).toContain("moves to a new room as well");
    expect(why).toContain("Every viewer link and every member invite");
    expect(h.out()).toContain("every member must re-join");
    expect(await leaks(h.text())).toEqual([]);
  });

  it("the TypeScript host is verified by the link it announces", async () => {
    await ownerRoom({ runtime: "ts" });
    const h = setup({ args: owner, http: false, runtime: "ts" });
    expect(await run("room", h.deps)).toBe(0);
    expect(h.out()).toContain(`verified: the daemon serves the new room (${file(".share-link")})`);
  });

  it("fails when the daemon never takes the new room", async () => {
    await ownerRoom();
    const h = setup({ args: owner, http: false, restart: async () => 0 });
    expect(await run("room", h.deps)).toBe(1);
    expect(h.out()).toContain("FAILED: the daemon did not take the new room");
  });

  it("fails when the old room is still hosted", async () => {
    await ownerRoom();
    const h = setup({
      args: owner,
      http: false,
      restart: async () => {
        await realisticRestart("rust");
        await writeFile(file(`.share-host-${OLD_ROOM}.pid`), `${process.pid}\n`);
        return 0;
      },
    });
    expect(await run("room", h.deps)).toBe(1);
    expect(h.out()).toContain(`FAILED: pid ${process.pid} still hosts the old room ${OLD_ROOM}`);
  });

  const refusals: [string, RotateTarget, Partial<Setup>, string][] = [
    [
      "a member host",
      "room",
      { args: ["--webrtc", "--join"] },
      "only the room's owner can rotate it",
    ],
    [
      "a member host",
      "join",
      { args: ["--webrtc", "--join"] },
      "only the room's owner can rotate it",
    ],
    ["a daemon without webrtc", "room", { args: ["--port", "7432"] }, "doesn't share over webrtc"],
    [
      "a room fixed by the install args",
      "room",
      { args: ["--webrtc", `https://agent-yes.com/w/#${OLD_ROOM}:e1.${OLD_VIEW}`] },
      "fixed by its install args",
    ],
    ["--join on the TypeScript host", "join", { runtime: "ts" }, "only the Rust daemon (ayrs)"],
    [
      "an AY_JOIN_SECRET in the daemon env",
      "join",
      { env: { AY_JOIN_SECRET: OLD_JOIN } },
      "environment sets AY_JOIN_SECRET",
    ],
  ];
  it.each(refusals)("refuses %s (%s) before changing anything", async (_, target, s, message) => {
    await ownerRoom({ runtime: s.runtime });
    const before = await listing();
    const h = setup({ args: owner, http: false, ...s });
    expect(await run(target, h.deps)).toBe(1);
    expect(h.err()).toContain(message);
    expect(h.deps.confirm).not.toHaveBeenCalled();
    expect(h.deps.restart).not.toHaveBeenCalled();
    expect(await listing()).toEqual(before);
    expect(await readFile(roomFile(s.runtime), "utf-8")).toBe(OLD_ROOM_URL);
    expect(await leaks(h.text())).toEqual([]);
  });

  it("AY_JOIN_SECRET does not block --room on a room without a join secret", async () => {
    await ownerRoom();
    const h = setup({ args: owner, http: false, env: { AY_JOIN_SECRET: OLD_JOIN } });
    expect(await run("room", h.deps)).toBe(0);
  });

  it("refuses when no room has been minted yet", async () => {
    const h = setup({ args: owner, http: false });
    expect(await run("room", h.deps)).toBe(1);
    expect(h.err()).toContain("no room has been minted yet");
    expect(await listing()).toEqual([]);
  });

  it("changes nothing without a yes", async () => {
    await ownerRoom({ join: true });
    const before = await listing();
    const h = setup({ args: owner, http: false, approve: false });
    expect(await run("join", h.deps)).toBe(1);
    expect(await listing()).toEqual(before);
    expect(await readFile(roomFile(), "utf-8")).toBe(OLD_ROOM_URL);
    expect(await readText(`.share-join-${OLD_ROOM}`)).toBe(OLD_JOIN);
  });
});

describe("helpers", () => {
  it("mints join secrets in the format ayrs reads", () => {
    const a = mintJoinSecret();
    expect(a).toMatch(/^j1\.[0-9a-f]{64}$/);
    expect(mintJoinSecret()).not.toBe(a);
  });

  it("formats each check by its outcome", () => {
    expect(
      formatRotation(
        ["rotated x"],
        [
          { ok: true, text: "a" },
          { ok: false, text: "b" },
          { ok: null, text: "c" },
        ],
        "next\n",
      ),
    ).toBe("rotated x\n  verified: a\n  FAILED: b\n  not verified: c\n\nnext\n");
  });
});
