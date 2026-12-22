import { afterEach, describe, expect, it } from "bun:test";
import { outdatedReason } from "../lab/ui/cf/roomRouting.ts";
import { getInstalledPackage } from "./versionChecker.ts";
import { probeWebrtcRoom } from "./webrtcRemote.ts";

// `ay ls --hosts` against a fake signaling server on loopback (webrtcRemote
// dials plain ws:// for localhost). Members here never offer, so no WebRTC is
// involved: these cover what the probe reports, and that it always returns
// within its budget. Bun-only: it needs Bun.serve's WebSocket server.

const ROOM = "r0alpha1";
const SECRET = "feedface".repeat(8);

type Script = (ws: any, msg: any) => void;
let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  server?.stop(true);
  server = null;
});

/** A signaling server that runs `onHello` for the client's hello (and `onMsg` for every frame). */
function signaling(onHello: Script, onMsg: Script = () => {}): string {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (
        srv.upgrade(req, { headers: { "Sec-WebSocket-Protocol": "ay-signal-1" }, data: undefined })
      )
        return;
      return new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.type === "hello") onHello(ws, m);
        onMsg(ws, m);
      },
    },
  });
  return `webrtc://${ROOM}:e1.${SECRET}@127.0.0.1:${server.port}`;
}

const roster = (...names: string[]) => names.map((name) => ({ peer: `h-${name}`, name }));
const welcome = (extra: Record<string, unknown>) => (ws: any) =>
  ws.send(JSON.stringify({ type: "welcome", peer: "c1", role: "client", v: 2, ...extra }));

describe("probeWebrtcRoom", () => {
  it("lists every roster member, and returns at the deadline when none answers", async () => {
    const link = signaling(welcome({ hostPresent: true, hosts: roster("beta", "gamma") }));
    const t0 = Date.now();
    const p = await probeWebrtcRoom(link, { timeoutMs: 1000, graceMs: 100 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(p.roster).toBe(true);
    expect(p.members.map((m) => [m.member.name, m.dialed, m.connected, m.error])).toEqual([
      ["beta", true, false, "no answer within 1s"],
      ["gamma", true, false, "no answer within 1s"],
    ]);
    expect(p.error).toBe("no host answered within 1s");
  });

  it("this machine's own member is listed but never dialed", async () => {
    const prev = process.env.AY_NAME;
    process.env.AY_NAME = "alpha";
    try {
      const joins: string[] = [];
      const link = signaling(
        welcome({ hostPresent: true, hosts: roster("alpha", "beta") }),
        (_, m) => {
          if (m.type === "join") joins.push(m.to);
        },
      );
      const p = await probeWebrtcRoom(link, { timeoutMs: 1000, graceMs: 100 });
      const alpha = p.members.find((m) => m.member.name === "alpha")!;
      expect(alpha).toMatchObject({ self: true, dialed: false, connected: false, error: null });
      expect(p.members.find((m) => m.member.name === "beta")!.dialed).toBe(true);
      expect(joins).toEqual(["h-beta"]);
    } finally {
      if (prev === undefined) delete process.env.AY_NAME;
      else process.env.AY_NAME = prev;
    }
  });

  it("an open room with no host fails fast with the server's reason", async () => {
    const link = signaling(welcome({ hostPresent: false, hosts: [] }));
    const t0 = Date.now();
    const p = await probeWebrtcRoom(link, { timeoutMs: 10_000, graceMs: 3000 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(p).toMatchObject({ members: [], phase: "no-host", roster: true });
    expect(p.error).toContain("no host is attached");
  });

  it("a rejected join is phase `rejected`", async () => {
    const link = signaling((ws) => ws.close(1008, "forbidden"));
    const p = await probeWebrtcRoom(link, { timeoutMs: 10_000, graceMs: 3000 });
    expect(p).toMatchObject({ members: [], phase: "rejected", roster: false });
    expect(p.error).toContain("forbidden");
    expect(p.error).not.toContain(SECRET);
  });

  it("says its agent-yes version in the hello, and keeps each member's from the roster", async () => {
    let hello: any = null;
    const link = signaling((ws, m) => {
      hello = m;
      welcome({ hostPresent: true, hosts: [{ peer: "h-beta", name: "beta", ver: "1.0.0" }] })(ws);
    });
    const p = await probeWebrtcRoom(link, { timeoutMs: 1000, graceMs: 100 });
    expect(hello).toMatchObject({ type: "hello", role: "client", v: 2, multi: true });
    expect(hello.ver).toBe(getInstalledPackage().version);
    expect(hello.web).toBeUndefined(); // the minimum applies to the CLI
    expect(p.members[0]!.member).toEqual({ peer: "h-beta", name: "beta", ver: "1.0.0" });
  });

  it("a join refused for this agent-yes's version is `rejected`, with the reason", async () => {
    const link = signaling((ws) => ws.close(1008, outdatedReason("1.0.0", "9.0.0")));
    const p = await probeWebrtcRoom(link, { timeoutMs: 10_000, graceMs: 3000 });
    expect(p).toMatchObject({ members: [], phase: "rejected", roster: false });
    expect(p.error).toContain("agent-yes 9.0.0+ required, got 1.0.0");
  });

  it("an older server (no roster) whose host never offers is a room-level failure", async () => {
    const link = signaling(welcome({ hostPresent: true }));
    const p = await probeWebrtcRoom(link, { timeoutMs: 1000, graceMs: 100 });
    expect(p).toMatchObject({ members: [], roster: false, error: "no host answered within 1s" });
  });

  it("a link that is not a room is reported, not thrown", async () => {
    expect(await probeWebrtcRoom("http://10.0.0.5:7432", { timeoutMs: 1000, graceMs: 0 })).toEqual({
      members: [],
      error: "not a WebRTC share link",
      phase: null,
      roster: false,
    });
    const bad = `webrtc://${ROOM}:e1.short@127.0.0.1:1`;
    expect((await probeWebrtcRoom(bad, { timeoutMs: 1000, graceMs: 0 })).error).toBe(
      "not a WebRTC share link",
    );
  });
});
