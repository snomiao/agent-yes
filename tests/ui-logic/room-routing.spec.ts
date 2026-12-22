import { describe, expect, it } from "vitest";
import {
  OUTDATED_HOST,
  cleanVersion,
  compareVersions,
  hostRoster,
  minVersion,
  onClose,
  onFrame,
  onHello,
  outdatedReason,
  type Attach,
  type Effect,
  type Sock,
  type Stored,
} from "../../lab/ui/cf/roomRouting";
import { clientHello } from "../../lab/ui/rtc.js";

// A tiny in-memory room: sockets are names, attachments and storage are kept
// the way the Durable Object keeps them. `min` is the Worker's MIN_AY_VERSION.
function room(min?: string) {
  const socks = new Map<string, Attach>();
  const stored: Stored = {};
  let now = 1000;
  let n = 0;
  const list = (): Sock<string>[] => [...socks].map(([s, a]) => ({ s, a }));
  const apply = (effects: Effect<string>[]) => {
    const sent: { to: string; msg: any }[] = [];
    const closed: { to: string; code: number }[] = [];
    const reasons: Record<string, string> = {};
    for (const e of effects) {
      if (e.kind === "attach") socks.set(e.to, e.value);
      else if (e.kind === "send") sent.push({ to: e.to, msg: e.msg });
      else {
        closed.push({ to: e.to, code: e.code });
        reasons[e.to] = e.reason;
      }
    }
    return { sent, closed, reasons };
  };
  return {
    socks,
    stored,
    hello(name: string, msg: Record<string, unknown>) {
      socks.set(name, { authed: false });
      const r = onHello(
        name,
        { type: "hello", v: 2, token: "t", ...msg },
        stored,
        list(),
        now++,
        () => `uuid${++n}`.padEnd(12, "0"),
        min,
      );
      Object.assign(stored, r.store);
      const out = apply(r.effects);
      for (const c of out.closed) if (c.to === name) socks.delete(name);
      return out;
    },
    frame(name: string, msg: Record<string, unknown>) {
      return apply(onFrame(socks.get(name)!, { ...msg }, list())).sent;
    },
    close(name: string) {
      const a = socks.get(name)!;
      socks.delete(name);
      return apply(onClose(a, list())).sent;
    },
    peer: (name: string) => socks.get(name)?.peer,
  };
}

const host = (extra: Record<string, unknown> = {}) => ({ role: "host", ...extra });
const member = (id: string, extra: Record<string, unknown> = {}) =>
  host({ multi: true, hostId: id, name: `box-${id}`, hostToken: "ht", ...extra });

describe("signaling room routing", () => {
  it("keeps the single-host wire as it was", () => {
    const r = room();
    r.hello("H", host());
    expect(r.peer("H")).toBe("host");
    const { sent } = r.hello("C", { role: "client" });
    const c = r.peer("C")!;
    expect(sent).toContainEqual({ to: "H", msg: { type: "peer-join", peer: c } });
    expect(sent.find((s) => s.to === "C")!.msg).toMatchObject({
      type: "welcome",
      hostPresent: true,
    });
    expect(r.frame("H", { type: "offer", to: c, sdp: "o" })).toEqual([
      { to: "C", msg: { type: "offer", to: c, sdp: "o", from: "host" } },
    ]);
    expect(r.frame("C", { type: "answer", sdp: "a" })).toEqual([
      { to: "H", msg: { type: "answer", sdp: "a", from: c } },
    ]);
    expect(r.close("C")).toEqual([{ to: "H", msg: { type: "peer-leave", peer: c } }]);
  });

  it("lets a multi-host viewer reach every member separately", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    r.hello("B", member("bbbb"));
    expect([r.peer("A"), r.peer("B")]).toEqual(["h-aaaa", "h-bbbb"]);
    const { sent } = r.hello("C", { role: "client", multi: true });
    const c = r.peer("C")!;
    expect(sent.find((s) => s.to === "C")!.msg.hosts).toEqual([
      { peer: "h-aaaa", name: "box-aaaa" },
      { peer: "h-bbbb", name: "box-bbbb" },
    ]);
    // Nobody offers until the viewer asks a member to.
    expect(sent.filter((s) => s.msg.type === "peer-join")).toEqual([]);
    expect(r.frame("C", { type: "join", to: "h-bbbb" })).toEqual([
      { to: "B", msg: { type: "peer-join", peer: c } },
    ]);
    // Each member's frames say who sent them; the answer goes to one member only.
    expect(r.frame("B", { type: "offer", to: c })[0]!.msg.from).toBe("h-bbbb");
    expect(r.frame("C", { type: "answer", to: "h-bbbb" }).map((s) => s.to)).toEqual(["B"]);
  });

  it("hands an older viewer to the longest-present member only", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    r.hello("B", member("bbbb"));
    const { sent } = r.hello("C", { role: "client" });
    expect(sent.filter((s) => s.msg.type === "peer-join").map((s) => s.to)).toEqual(["A"]);
    expect(sent.find((s) => s.to === "C")!.msg.hosts).toBeUndefined();
    expect(r.frame("C", { type: "candidate" }).map((s) => s.to)).toEqual(["A"]);
  });

  it("never relays a viewer's frame to another viewer", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    r.hello("C", { role: "client", multi: true });
    r.hello("D", { role: "client", multi: true });
    expect(r.frame("C", { type: "relay", to: r.peer("D") })).toEqual([]);
  });

  it("requires the join secret's token once a member pinned it", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    expect(r.stored.hostToken).toBe("ht");
    // The view token alone (a viewer, or an older host) cannot host any more.
    expect(r.hello("X", host()).closed).toEqual([{ to: "X", code: 1008 }]);
    expect(r.hello("Y", member("yyyy", { hostToken: "guess" })).closed).toEqual([
      { to: "Y", code: 1008 },
    ]);
    expect(r.hello("B", member("bbbb")).closed).toEqual([]);
  });

  it("lets a room that single hosts used so far become a members' room", () => {
    const r = room();
    r.hello("H", host());
    r.close("H");
    expect(r.stored.hostToken).toBeUndefined();
    expect(r.hello("A", member("aaaa")).closed).toEqual([]);
    expect(r.stored.hostToken).toBe("ht");
  });

  it("replaces a member's old socket on re-hello without telling viewers it left", () => {
    const r = room();
    r.hello("A1", member("aaaa"));
    r.hello("C", { role: "client", multi: true });
    const { closed } = r.hello("A2", member("aaaa"));
    expect(closed).toEqual([{ to: "A1", code: 4000 }]);
    expect(r.close("A1")).toEqual([]);
    expect(r.close("A2")).toEqual([{ to: "C", msg: { type: "host-leave", peer: "h-aaaa" } }]);
  });

  it("introduces a late member to the viewers already in the room", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    r.hello("C", { role: "client", multi: true });
    r.hello("old", { role: "client" });
    const { sent } = r.hello("B", member("bbbb"));
    expect(sent).toContainEqual({
      to: "C",
      msg: { type: "host-join", peer: "h-bbbb", name: "box-bbbb" },
    });
    expect(sent.some((s) => s.msg.type === "peer-join")).toBe(false);
    expect(sent.some((s) => s.to === "old")).toBe(false);
  });

  it("still opens and relays mesh rooms symmetrically", () => {
    const r = room();
    r.hello("P", { role: "client", mesh: true });
    const { sent } = r.hello("Q", { role: "client", mesh: true });
    expect(sent.find((s) => s.to === "Q")!.msg.peers).toEqual([r.peer("P")]);
    expect(sent).toContainEqual({ to: "P", msg: { type: "peer-join", peer: r.peer("Q") } });
    expect(r.frame("P", { type: "offer", to: r.peer("Q") }).map((s) => s.to)).toEqual(["Q"]);
  });

  it("rejects a viewer opening a star room", () => {
    const r = room();
    expect(r.hello("C", { role: "client" }).closed).toEqual([{ to: "C", code: 1008 }]);
  });
});

describe("agent-yes versions in the room", () => {
  const OLD = "1.320.0";
  const NEW = "1.330.0";

  it("passes each member's version on in the roster and in host-join", () => {
    const r = room();
    r.hello("A", member("aaaa", { ver: NEW }));
    r.hello("C", { role: "client", multi: true });
    const { sent } = r.hello("B", member("bbbb", { ver: OLD }));
    expect(sent).toContainEqual({
      to: "C",
      msg: { type: "host-join", peer: "h-bbbb", name: "box-bbbb", ver: OLD },
    });
    const welcome = r.hello("D", { role: "client", multi: true }).sent.find((s) => s.to === "D")!;
    expect(welcome.msg.hosts).toEqual([
      { peer: "h-aaaa", name: "box-aaaa", ver: NEW },
      { peer: "h-bbbb", name: "box-bbbb", ver: OLD },
    ]);
  });

  it("keeps an older member's roster entry exactly as before (no ver key)", () => {
    const r = room();
    r.hello("A", member("aaaa"));
    expect(hostRoster([...r.socks].map(([s, a]) => ({ s, a })))).toEqual([
      { peer: "h-aaaa", name: "box-aaaa" },
    ]);
    expect(r.socks.get("A")!.ver).toBeUndefined();
  });

  it("keeps only a short version from a safe alphabet", () => {
    const r = room();
    r.hello("A", member("aaaa", { ver: '<img src=x onerror="alert(1)">' }));
    r.hello("B", member("bbbb", { ver: "9".repeat(40) }));
    r.hello("E", member("eeee", { ver: 7 }));
    for (const s of ["A", "B", "E"]) expect(r.socks.get(s)!.ver).toBeUndefined();
    expect(cleanVersion(" 1.330.0-beta.2 ")).toBe("1.330.0-beta.2");
  });

  it("does not enable admission checks for malformed SemVer minimums", () => {
    for (const min of ["1.325.0-rc..1", "1.325.0+build..1", "01.325.0", "1.325.0-rc.01"]) {
      const r = room(min);
      expect(r.hello("H", { ...host(), ver: "1.325.0-rc.1" }).closed).toEqual([]);
    }
  });

  it("orders large numeric prerelease identifiers without rounding", () => {
    expect(compareVersions("1.325.0-9007199254740992", "1.325.0-9007199254740993")).toBe(-1);
    expect(compareVersions("v1.325.0-rc.1+build.01", "1.325.0-rc.1")).toBe(0);
  });

  it("admits every hello as before when no minimum is set, or it is not a version", () => {
    for (const min of [undefined, "", "  ", "latest", "1.x"]) {
      const r = room(min);
      expect(r.hello("H", host()).closed).toEqual([]);
      expect(r.stored).toMatchObject({ token: "t", proto: 2 });
      expect(r.hello("C", { role: "client" }).closed).toEqual([]);
      expect(r.hello("O", { role: "client", ver: "0.0.1" }).closed).toEqual([]);
    }
    expect(minVersion("latest")).toBe("");
    expect(minVersion(" v1.330.0 ")).toBe("v1.330.0");
  });

  it("refuses a host older than the minimum with 4426, without opening the room", () => {
    const r = room(NEW);
    const old = r.hello("H", host({ ver: OLD }));
    expect(old.closed).toEqual([{ to: "H", code: OUTDATED_HOST }]);
    expect(old.reasons.H).toBe(outdatedReason(OLD, NEW));
    expect(r.stored).toEqual({});
    expect(r.socks.has("H")).toBe(false);
  });

  it("counts a hello without a version as older: a host from before this field", () => {
    const r = room(NEW);
    const { closed, reasons } = r.hello("H", host());
    expect(closed).toEqual([{ to: "H", code: OUTDATED_HOST }]);
    expect(reasons.H).toContain("got none");
    expect(r.hello("X", host({ ver: "not-a-version" })).closed).toEqual([
      { to: "X", code: OUTDATED_HOST },
    ]);
  });

  it("refuses an older viewer with 1008, the close whose reason viewers show", () => {
    const r = room(NEW);
    r.hello("H", host({ ver: NEW }));
    const { closed, reasons } = r.hello("C", { role: "client", multi: true });
    expect(closed).toEqual([{ to: "C", code: 1008 }]);
    expect(reasons.C).toBe(outdatedReason("", NEW));
    expect(r.hello("P", { role: "client", mesh: true, ver: OLD }).closed).toEqual([
      { to: "P", code: 1008 },
    ]);
  });

  it("admits members at or above the minimum, a later prerelease, and web pages", () => {
    const r = room(NEW);
    expect(r.hello("H", host({ ver: NEW })).closed).toEqual([]);
    expect(r.hello("A", member("aaaa", { ver: "1.331.0-beta.3" })).closed).toEqual([]);
    expect(r.hello("C", { role: "client", multi: true, ver: "1.400.0" }).closed).toEqual([]);
    // The console: no ver at all (served raw), or a build older than the minimum.
    expect(r.hello("W", { role: "client", multi: true, web: true }).closed).toEqual([]);
    expect(r.hello("V", { role: "client", web: true, ver: OLD }).closed).toEqual([]);
    expect(r.hello("Z", member("zzzz", { ver: "1.330.0-rc.1" })).closed).toEqual([
      { to: "Z", code: OUTDATED_HOST },
    ]);
  });

  it("does not let a refused re-hello replace the member already in the room", () => {
    const r = room();
    r.hello("A1", member("aaaa"));
    const gated = room(NEW);
    Object.assign(gated.stored, r.stored);
    for (const [s, a] of r.socks) gated.socks.set(s, a);
    const { closed } = gated.hello("A2", member("aaaa"));
    expect(closed).toEqual([{ to: "A2", code: OUTDATED_HOST }]);
    expect(gated.socks.get("A1")!.peer).toBe("h-aaaa");
  });

  it("mixes old and new members: each side ignores the field it does not know", () => {
    const r = room();
    r.hello("old-host", host()); // before this change: no ver
    const { sent } = r.hello("new-viewer", { role: "client", multi: true, ver: NEW });
    expect(sent.find((s) => s.to === "new-viewer")!.msg.hosts).toEqual([
      { peer: "host", name: "" },
    ]);
    const old = r.hello("old-viewer", { role: "client" }); // single-host wire, no roster
    expect(old.sent).toContainEqual({
      to: "old-host",
      msg: { type: "peer-join", peer: r.peer("old-viewer") },
    });
  });

  it("admits the console's own hello under a minimum (rtc.js clientHello)", () => {
    const r = room(NEW);
    r.hello("H", host({ ver: NEW }));
    expect(clientHello("tok", "")).toEqual({
      type: "hello",
      role: "client",
      v: 2,
      token: "tok",
      multi: true,
      web: true,
    });
    const { token: _t, ...hello } = clientHello("tok", "1.325.0");
    expect(hello.ver).toBe("1.325.0");
    expect(r.hello("C", hello).closed).toEqual([]);
  });

  it("words the refusal with both versions and how to update, within 123 bytes", () => {
    const why = outdatedReason(OLD, NEW);
    expect(why).toBe(
      "agent-yes 1.330.0+ required, got 1.320.0. Restart to update, or: " +
        "bun add -g agent-yes@latest / npm i -g agent-yes@latest",
    );
    const long = "1.330.0-beta.1234567890123456789";
    for (const [v, m] of [
      ["", NEW],
      [long, NEW],
      [long, long],
    ]) {
      const s = outdatedReason(v!, m!);
      expect(new TextEncoder().encode(s).length).toBeLessThanOrEqual(123);
      expect(s).toMatch(/^agent-yes \S+\+ required/);
      expect(s).toContain("bun add -g agent-yes@latest");
    }
    expect(outdatedReason(long, NEW)).toContain("Update: bun add -g agent-yes@latest /");
    expect(outdatedReason(long, long)).toMatch(/Update: bun add -g agent-yes@latest$/);
  });

  it("orders versions like semver: numeric parts, then a prerelease below its release", () => {
    const sorted = [
      "1.330.0",
      "1.9.0",
      "1.330.0-beta.2",
      "1.330.0-beta.10",
      "1.330.0-alpha",
      "1.330.0-beta",
      "1.330.1",
      "v1.100.0",
    ].sort((a, b) => compareVersions(a, b)!);
    expect(sorted).toEqual([
      "1.9.0",
      "v1.100.0",
      "1.330.0-alpha",
      "1.330.0-beta",
      "1.330.0-beta.2",
      "1.330.0-beta.10",
      "1.330.0",
      "1.330.1",
    ]);
    expect(compareVersions("1.330.0+build.1", "1.330.0")).toBe(0);
    expect(compareVersions("1.330.0-1", "1.330.0-x")).toBe(-1);
    expect(compareVersions("1.330", "1.330.0")).toBeNull();
    expect(compareVersions("", NEW)).toBeNull();
  });
});
