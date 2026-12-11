import { describe, expect, it } from "vitest";
import {
  ConnectError,
  closeError,
  describeConnectFailure,
  reduceSignal,
  socketError,
  timeoutError,
  memberFailure,
  memberOf,
  mergeMemberLs,
  NO_ANSWER,
  OUTDATED_REASON,
  otherMembers,
  rosterMember,
  splitMemberKeyword,
  waitForMembers,
  type SignalState,
} from "./webrtcSignal.ts";
import { outdatedReason } from "../lab/ui/cf/roomRouting.ts";

const fresh = (): SignalState => ({ opened: false, offered: false, confirmed: false });
const opened = (): SignalState => ({ opened: true, offered: false, confirmed: false });
const offered = (): SignalState => ({ opened: true, offered: true, confirmed: false });

// Every one of these used to be a 25 s "connect timeout" followed by a hint
// that blamed a sandbox. The server says which it is; the viewer must listen.
describe("reduceSignal", () => {
  it("fails fast when the server says no host is attached", () => {
    const a = reduceSignal(opened(), { type: "welcome", hostPresent: false });
    expect(a.kind).toBe("fail");
    if (a.kind === "fail") expect(a.error.phase).toBe("no-host");
    expect(reduceSignal(opened(), { type: "welcome", hostPresent: true })).toEqual({
      kind: "ignore",
    });
    expect(reduceSignal(opened(), { type: "welcome" })).toEqual({ kind: "ignore" });
  });

  it("accepts the first offer and refuses a second one (two hosts in a room)", () => {
    expect(
      reduceSignal(opened(), { type: "offer", sdp: "v=0", iceServers: [{ urls: "stun:x" }] }),
    ).toEqual({
      kind: "offer",
      sdp: "v=0",
      iceServers: [{ urls: "stun:x" }],
      from: undefined,
    });
    expect(reduceSignal(offered(), { type: "offer", sdp: "v=0" })).toEqual({
      kind: "duplicate-offer",
    });
  });

  it("queues a candidate that arrives before the offer, applies one after", () => {
    expect(reduceSignal(opened(), { type: "candidate", candidate: { c: 1 } })).toEqual({
      kind: "candidate",
      candidate: { c: 1 },
      queue: true,
    });
    expect(reduceSignal(offered(), { type: "candidate", candidate: { c: 2 } })).toEqual({
      kind: "candidate",
      candidate: { c: 2 },
      queue: false,
    });
  });

  it("ignores anything else, including garbage", () => {
    expect(reduceSignal(opened(), { type: "peer-join" })).toEqual({ kind: "ignore" });
    expect(reduceSignal(opened(), null)).toEqual({ kind: "ignore" });
    expect(reduceSignal(opened(), "nope")).toEqual({ kind: "ignore" });
  });
});

describe("closeError / timeoutError / socketError", () => {
  it("keeps the server's close code and reason, and names the phase", () => {
    expect(closeError(fresh(), 1006, "")).toMatchObject({ phase: "ws-not-open" });
    expect(closeError(opened(), 1008, "forbidden")).toMatchObject({
      phase: "rejected",
      message: expect.stringContaining("1008: forbidden"),
    });
    expect(closeError(opened(), 1000, "room not open")).toMatchObject({ phase: "rejected" });
    expect(closeError(opened(), 1006, "")).toMatchObject({ phase: "no-host" });
    expect(closeError(offered(), 1006, "")).toMatchObject({ phase: "ice-timeout" });
  });

  it("times out into the phase the join had reached", () => {
    expect(timeoutError(fresh(), 25_000)).toMatchObject({ phase: "ws-not-open" });
    expect(timeoutError(opened(), 25_000)).toMatchObject({
      phase: "no-host",
      message: expect.stringContaining("25s"),
    });
    expect(timeoutError(offered(), 25_000)).toMatchObject({ phase: "ice-timeout" });
  });

  it("treats a socket error before open as the socket not opening", () => {
    expect(socketError(fresh(), "ECONNRESET")).toMatchObject({ phase: "ws-not-open" });
    expect(socketError(opened(), "ECONNRESET")).toMatchObject({ phase: "rejected" });
  });
});

describe("describeConnectFailure", () => {
  const host = "s.example";
  const sandbox = async (cause: string) => `SANDBOX-HINT(${cause})`;

  it("consults the sandbox hint only for a socket that never opened", async () => {
    expect(await describeConnectFailure(new ConnectError("ws-not-open", "x"), host, sandbox)).toBe(
      "SANDBOX-HINT(x)",
    );
    // A plain Error (no phase) is treated the same way — nothing is known.
    expect(await describeConnectFailure(new Error("y"), host, sandbox)).toBe("SANDBOX-HINT(y)");
    for (const phase of ["no-host", "rejected", "ice-timeout"] as const) {
      const text = await describeConnectFailure(new ConnectError(phase, "cause"), host, sandbox);
      expect(text).not.toContain("SANDBOX");
      expect(text).not.toMatch(/sandbox.*permission/i);
      expect(text).toContain("cause");
      expect(text).toContain(host);
    }
  });

  it("tells the operator what to do on the host for each phase", async () => {
    expect(await describeConnectFailure(new ConnectError("no-host", "c"), host, sandbox)).toContain(
      "ay share ls",
    );
    expect(
      await describeConnectFailure(new ConnectError("rejected", "c"), host, sandbox),
    ).toContain("re-add the remote");
    expect(
      await describeConnectFailure(new ConnectError("ice-timeout", "c"), host, sandbox),
    ).toContain("not a sandbox");
  });
});

describe("rooms with several hosts", () => {
  const a = { peer: "h-aaaa", name: "alpha" };
  const b = { peer: "h-bbbb", name: "beta" };

  it("names the sender of a host frame, defaulting to the one host of an older server", () => {
    expect(memberOf({ type: "offer", from: "h-aaaa" })).toBe("h-aaaa");
    expect(memberOf({ type: "offer" })).toBe("host");
  });

  it("reads a leading member name off a keyword", () => {
    expect(splitMemberKeyword("beta:1111", [a, b])).toEqual({ member: b, keyword: "1111" });
    expect(splitMemberKeyword("h-aaaa:repo", [a, b])).toEqual({ member: a, keyword: "repo" });
    expect(splitMemberKeyword("alpha", [a, b])).toEqual({ member: a, keyword: undefined });
    expect(splitMemberKeyword("gamma:1111", [a, b])).toBeNull();
    expect(splitMemberKeyword("1111", [a, b])).toBeNull();
  });

  it("leaves out this machine's own member unless it is the only one", () => {
    expect(otherMembers([a, b], "alpha")).toEqual([b]);
    expect(otherMembers([a], "alpha")).toEqual([a]);
  });

  it("tags every merged row with its member", () => {
    expect(
      mergeMemberLs([
        { member: a, rows: [{ pid: 1111 }] },
        { member: b, rows: [{ pid: 2222 }] },
        { member: { peer: "h-cccc", name: "" }, rows: "not a list" },
      ]),
    ).toEqual([
      { pid: 1111, member: "alpha" },
      { pid: 2222, member: "beta" },
    ]);
  });
});

// `ay ls --hosts`: one sleeping member must not hold the whole listing.
describe("waitForMembers", () => {
  // Timers that fire only when the test says so, so no case depends on real time.
  const clock = () => {
    const pending: { ms: number; fire: () => void }[] = [];
    const after = <T>(ms: number, v: T) =>
      new Promise<T>((res) => pending.push({ ms, fire: () => res(v) }));
    const fire = async (ms: number) => {
      for (const t of pending.filter((p) => p.ms === ms)) t.fire();
      await new Promise((r) => setTimeout(r, 0));
    };
    return { after, fire, pending };
  };
  const never = new Promise<never>(() => {});

  it("returns as soon as every member has settled", async () => {
    const c = clock();
    const out = waitForMembers({
      settled: Promise.resolve([]),
      first: never,
      timeoutMs: 30_000,
      graceMs: 3000,
      after: c.after,
    });
    expect(await out).toBe("settled");
  });

  it("a room that settles by failing is settled too", async () => {
    const c = clock();
    const failed = Promise.reject(new Error("no host"));
    expect(
      await waitForMembers({
        settled: failed,
        first: never,
        timeoutMs: 1,
        graceMs: 1,
        after: c.after,
      }),
    ).toBe("settled");
  });

  it("without any answer, waits out the timeout and no longer", async () => {
    const c = clock();
    const out = waitForMembers({
      settled: never,
      first: never,
      timeoutMs: 30_000,
      graceMs: 3000,
      after: c.after,
    });
    await c.fire(30_000);
    expect(await out).toBe("deadline");
  });

  it("after the first answer, the rest get only the grace", async () => {
    const c = clock();
    let answer!: () => void;
    const first = new Promise<void>((r) => (answer = r));
    const out = waitForMembers({
      settled: never,
      first,
      timeoutMs: 30_000,
      graceMs: 3000,
      after: c.after,
    });
    answer();
    await new Promise((r) => setTimeout(r, 0));
    expect(c.pending.map((p) => p.ms).sort()).toEqual([30_000, 3000].sort());
    await c.fire(3000);
    expect(await out).toBe("grace");
  });

  it("a room that settles inside the grace is settled, not grace", async () => {
    const c = clock();
    let done!: () => void;
    const settled = new Promise<void>((r) => (done = r));
    const out = waitForMembers({
      settled,
      first: Promise.resolve(),
      timeoutMs: 30_000,
      graceMs: 3000,
      after: c.after,
    });
    await new Promise((r) => setTimeout(r, 0));
    done();
    expect(await out).toBe("settled");
  });
});

describe("memberFailure", () => {
  const base = {
    dialed: true,
    pending: true,
    outcome: "grace" as const,
    connError: null,
    roomError: null,
    waitedMs: 25_000,
  };

  it("this machine's own member, never dialed, has no failure", () => {
    expect(memberFailure({ ...base, dialed: false })).toBeNull();
  });

  it("a member still silent when the grace ran out is no answer", () => {
    expect(memberFailure(base)).toBe(NO_ANSWER);
    expect(NO_ANSWER).toBe("no answer (offline or asleep)");
  });

  it("otherwise its own failure, then the room's, first line only", () => {
    const conn = new Error("no WebRTC data channel came up within 25s\nmore");
    const room = new Error("signaling closed");
    expect(memberFailure({ ...base, pending: false, connError: conn, roomError: room })).toBe(
      "no WebRTC data channel came up within 25s",
    );
    expect(memberFailure({ ...base, outcome: "settled", roomError: room })).toBe(
      "signaling closed",
    );
  });

  it("and at the deadline with nothing to say, the deadline", () => {
    expect(memberFailure({ ...base, outcome: "deadline" })).toBe("no answer within 25s");
  });
});

// A room with a minimum agent-yes version (lab/ui/cf/roomRouting.ts) refuses an
// older viewer with 1008 and a reason; this viewer must say "update", not
// "the room rotated".
describe("a join refused for this agent-yes's version", () => {
  const host = "s.example";
  const sandbox = async (cause: string) => `SANDBOX-HINT(${cause})`;

  it("recognises the signaling server's wording, with or without a version", () => {
    for (const ver of ["1.320.0", ""])
      expect(outdatedReason(ver, "1.330.0")).toMatch(OUTDATED_REASON);
    expect("room rejected: forbidden").not.toMatch(OUTDATED_REASON);
  });

  it("says to update this agent-yes instead of re-adding the remote", async () => {
    const err = closeError(opened(), 1008, outdatedReason("1.320.0", "1.330.0"));
    expect(err.phase).toBe("rejected");
    const text = await describeConnectFailure(err, host, sandbox);
    expect(text).toContain("agent-yes 1.330.0+ required, got 1.320.0");
    expect(text).toContain("older than the room admits");
    expect(text).toContain("bun add -g");
    expect(text).not.toContain("re-add the remote");
  });

  it("reads the version a roster entry carries, and leaves it out when there is none", () => {
    expect(rosterMember({ peer: "h-aaaa", name: "alpha", ver: "1.330.0" })).toEqual({
      peer: "h-aaaa",
      name: "alpha",
      ver: "1.330.0",
    });
    expect(rosterMember({ peer: "h-bbbb" })).toEqual({ peer: "h-bbbb", name: "" });
    expect(rosterMember({ peer: "h-cccc", name: "gamma", ver: 7 })).toEqual({
      peer: "h-cccc",
      name: "gamma",
    });
  });
});
