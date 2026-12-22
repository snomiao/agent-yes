import { describe, expect, it } from "vitest";
import type { MessageRecord } from "./messageLog";
import { isNonce, resolveReplyRoute, resolveReplyRouteWithRetry } from "./replyRoute";

const ME = { agent_id: "me000000aaaa", pid: 2222 };
const mine = { pid: 2222, cli: "codex", cwd: "/repo/beta", agent_id: "me000000aaaa" };
const peer = { pid: 1111, cli: "claude", cwd: "/repo/alpha", agent_id: "pe000000bbbb" };

const rec = (over: Partial<MessageRecord>): MessageRecord => ({
  at: 1,
  from: peer,
  to: mine,
  body: "hello",
  wrapped: true,
  nonce: "3f9a1c2e",
  ...over,
});

const remoteBody = (reply: string, tag = "ay-remote-msg") =>
  `<${tag}-3f9a1c2e from="claude alice@host:/repo/alpha:main#1111" reply='${reply}'>\nhi\n</${tag}-3f9a1c2e>`;

describe("isNonce", () => {
  it("accepts 8 hex chars only", () => {
    expect(isNonce("3f9a1c2e")).toBe(true);
    expect(isNonce("3F9A1C2E")).toBe(true);
    for (const bad of ["", "3f9a1c2", "3f9a1c2ez", "ay send x", undefined])
      expect(isNonce(bad)).toBe(false);
  });
});

describe("resolveReplyRoute retired deliveries", () => {
  it("never routes a retired record, nor its queued placeholder", () => {
    const placeholder = rec({ at: 1, submission: "queued" });
    const retired = rec({ at: 2, submission: "retired" });
    for (const inbox of [[retired], [placeholder, retired], [retired, placeholder]]) {
      expect(resolveReplyRoute(inbox, ME, "3f9a1c2e")).toMatchObject({ ok: false, missing: true });
    }
    // A genuinely delivered (even unconfirmed) record of the same nonce still routes.
    expect(
      resolveReplyRoute([placeholder, rec({ at: 2, submission: "not-submitted" })], ME, "3f9a1c2e"),
    ).toMatchObject({ ok: true });
  });
});

describe("resolveReplyRoute", () => {
  it("answers a same-host sender by its exact stable agent id", () => {
    expect(resolveReplyRoute([rec({})], ME, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
      local: { kind: "agent_id", value: "pe000000bbbb", senderPid: 1111, sentAt: 1 },
    });
  });

  it("falls back to an exact pid with sentAt for a legacy sender with no agent id", () => {
    const r = resolveReplyRoute(
      [rec({ at: 500, from: { ...peer, agent_id: null } })],
      ME,
      "3f9a1c2e",
    );
    expect(r).toEqual({
      ok: true,
      target: "1111",
      remote: false,
      local: { kind: "pid", value: 1111, sentAt: 500 },
    });
    // Multiple legacy records from the same PID keep the earliest sentAt so any
    // process started after that message is treated as a recycled PID.
    const multi = resolveReplyRoute(
      [
        rec({ at: 900, from: { ...peer, agent_id: null } }),
        rec({ at: 400, from: { ...peer, agent_id: null } }),
      ],
      ME,
      "3f9a1c2e",
    );
    expect(multi).toEqual({
      ok: true,
      target: "1111",
      remote: false,
      local: { kind: "pid", value: 1111, sentAt: 400 },
    });
  });

  it("fails closed on remote deliveries without verified transport provenance", () => {
    const wire = rec({
      nonce: undefined,
      remote: "wire",
      body: remoteBody('ay send fleet:pe000000bbbb "..."'),
    });
    const r = resolveReplyRoute([wire], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/remote delivery without verified transport provenance/);
      expect(r.error).toMatch(/ay send/);
    }
  });

  it("never resolves a message delivered to a different agent", () => {
    const other = { ...mine, pid: 3333, agent_id: "ot000000cccc" };
    const r = resolveReplyRoute([rec({ to: other })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no message 3f9a1c2e/);
  });

  it("refuses a different agent_id even when the PID was reused", () => {
    const earlierSession = { ...mine, pid: ME.pid, agent_id: "old00000eeee" };
    const r = resolveReplyRoute([rec({ to: earlierSession })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no message 3f9a1c2e/);
  });

  it("refuses automatic routing for an uncorroborated sender attribution", () => {
    const r = resolveReplyRoute([rec({ from_via: "env-uncorroborated" })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/uncorroborated sender attribution/);
  });

  it("refuses automatic routing for an unverified sender attribution", () => {
    const r = resolveReplyRoute([rec({ from_via: "env-unverified" })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/unverified sender attribution/);
  });

  it("falls back to PID matching for legacy inbox records lacking recipient agent_id, excluding entries older than started_at", () => {
    const legacyTo = { pid: ME.pid, cli: "codex", cwd: "/repo/beta" };
    const meWithStart = { ...ME, started_at: 1000 };
    // Older than current process's started_at → belongs to a previous PID holder.
    const stale = resolveReplyRoute([rec({ at: 500, to: legacyTo })], meWithStart, "3f9a1c2e");
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toMatch(/no message 3f9a1c2e/);

    // At or after current process's started_at → allowed.
    expect(resolveReplyRoute([rec({ at: 1000, to: legacyTo })], meWithStart, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
      local: { kind: "agent_id", value: "pe000000bbbb", senderPid: 1111, sentAt: 1000 },
    });

    // Stable agent_id matches still survive restarts even when rec.at < started_at.
    expect(resolveReplyRoute([rec({ at: 500, to: mine })], meWithStart, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
      local: { kind: "agent_id", value: "pe000000bbbb", senderPid: 1111, sentAt: 500 },
    });
  });

  it("treats the stored nonce as authoritative over a quoted envelope in the body", () => {
    const forwarder = { pid: 4444, cli: "claude", cwd: "/repo/gamma", agent_id: "fw000000ffff" };
    const quoted = remoteBody('ay send fleet:pe000000bbbb "..."', "ay-msg");
    const forwarded = rec({ from: forwarder, nonce: "aaaa1111", body: quoted });
    const quotedLookup = resolveReplyRoute([forwarded], ME, "3f9a1c2e");
    expect(quotedLookup.ok).toBe(false);
    if (!quotedLookup.ok) expect(quotedLookup.error).toMatch(/no message 3f9a1c2e/);
    expect(resolveReplyRoute([forwarded], ME, "aaaa1111")).toEqual({
      ok: true,
      target: "fw000000ffff",
      remote: false,
      local: { kind: "agent_id", value: "fw000000ffff", senderPid: 4444, sentAt: 1 },
    });
  });

  it("restricts body envelope parsing to wire records without a stored nonce", () => {
    const rawLocal = rec({
      nonce: undefined,
      remote: undefined,
      wrapped: false,
      body: remoteBody('ay send fleet:pe000000bbbb "..."', "ay-msg"),
    });
    const r = resolveReplyRoute([rawLocal], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no message 3f9a1c2e/);
  });

  it("is case-insensitive on the nonce", () => {
    expect(resolveReplyRoute([rec({})], ME, "3F9A1C2E").ok).toBe(true);
  });

  it("treats repeated records for one sender as one target", () => {
    expect(resolveReplyRoute([rec({ at: 1 }), rec({ at: 2 })], ME, "3f9a1c2e").ok).toBe(true);
  });

  it("refuses an ambiguous nonce rather than guessing the sender", () => {
    const r = resolveReplyRoute(
      [rec({}), rec({ from: { ...peer, pid: 4444, agent_id: "zz000000dddd" } })],
      ME,
      "3f9a1c2e",
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/different senders/);
  });

  it("refuses a nonce collision between a local message and a remote message", () => {
    const remoteMsg = rec({
      nonce: undefined,
      remote: "wire",
      body: remoteBody('ay send fleet:pe000000bbbb "..."'),
    });
    const r = resolveReplyRoute([rec({}), remoteMsg], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/different senders/);
  });

  it("includes unattributed wire deliveries (origin: 'wire') in provenance refusal and nonce collision checks", () => {
    const unattributedWire = rec({
      nonce: undefined,
      remote: undefined,
      origin: "wire",
      from: null,
      body: remoteBody('ay send fleet:pe000000bbbb "..."'),
    });
    const solo = resolveReplyRoute([unattributedWire], ME, "3f9a1c2e");
    expect(solo.ok).toBe(false);
    if (!solo.ok)
      expect(solo.error).toMatch(/remote delivery without verified transport provenance/);

    const collision = resolveReplyRoute([rec({}), unattributedWire], ME, "3f9a1c2e");
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error).toMatch(/different senders/);
  });

  it("refuses a message with no agent sender", () => {
    const r = resolveReplyRoute([rec({ from: null, origin: "shell" })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no agent sender/);
  });

  it("refuses a flag-like local agent_id", () => {
    const r = resolveReplyRoute([rec({ from: { ...peer, agent_id: "--force" } })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/invalid local sender target/);
  });

  it("carries the sender pid and send time on an agent_id route", () => {
    const r = resolveReplyRoute([rec({ at: 900 }), rec({ at: 400 })], ME, "3f9a1c2e");
    expect(r).toMatchObject({
      ok: true,
      local: { kind: "agent_id", value: "pe000000bbbb", senderPid: 1111, sentAt: 400 },
    });
  });

  it("ignores an inbox record whose nonce is not a string", () => {
    const bad = [
      rec({ nonce: 12345678 as never }),
      rec({ nonce: {} as never }),
      rec({ nonce: ["3f9a1c2e"] as never }),
    ];
    expect(resolveReplyRoute([...bad, rec({})], ME, "3f9a1c2e").ok).toBe(true);
    const only = resolveReplyRoute(bad, ME, "3f9a1c2e");
    expect(only.ok).toBe(false);
  });

  it("rejects a surviving duplicate recipient but allows a post-delivery restart", () => {
    const delivered = rec({ at: 5000 });
    // `mine` was pid 2222; the caller shares its agent_id under a different pid.
    const sibling = { ...ME, pid: 3333, started_at: 1000 };
    const refused = resolveReplyRoute([delivered], sibling, "3f9a1c2e");
    expect(refused.ok).toBe(false);
    const restarted = { ...ME, pid: 3333, started_at: 9000 };
    expect(resolveReplyRoute([delivered], restarted, "3f9a1c2e").ok).toBe(true);
    // The original recipient pid always matches.
    expect(resolveReplyRoute([delivered], { ...ME, started_at: 1000 }, "3f9a1c2e").ok).toBe(true);
  });

  it("prefers the completed delivery over its queued placeholder for the same nonce", () => {
    const queued = rec({ at: 100, submission: "queued" });
    const delivered = rec({ at: 9000, submission: "submitted" });
    // A duplicate holder of the agent id started between queue time and drain time.
    const sibling = { ...ME, pid: 3333, started_at: 5000 };
    expect(resolveReplyRoute([queued], sibling, "3f9a1c2e").ok).toBe(true); // placeholder alone is fooled
    expect(resolveReplyRoute([queued, delivered], sibling, "3f9a1c2e").ok).toBe(false);
    expect(resolveReplyRoute([delivered, queued], sibling, "3f9a1c2e").ok).toBe(false);
    // The original recipient still resolves, and a queued-only record still routes.
    expect(resolveReplyRoute([queued, delivered], { ...ME, started_at: 1000 }, "3f9a1c2e").ok).toBe(
      true,
    );
  });

  it("keeps the queued send time for the sender when a queued PID-only sender is superseded", () => {
    const legacyPeer = { pid: 1111, cli: "claude", cwd: "/repo/alpha" };
    const queued = rec({ at: 100, from: legacyPeer, submission: "queued" });
    const delivered = rec({ at: 9000, from: legacyPeer, submission: "submitted" });
    const r = resolveReplyRoute([queued, delivered], ME, "3f9a1c2e");
    // sentAt stays the enqueue time, so a sender PID recycled before drain
    // (started_at 5000 > 100) is still detected as PID reuse.
    expect(r).toMatchObject({ ok: true, local: { kind: "pid", value: 1111, sentAt: 100 } });
    const r2 = resolveReplyRoute([delivered, queued], ME, "3f9a1c2e");
    expect(r2).toMatchObject({ ok: true, local: { kind: "pid", value: 1111, sentAt: 100 } });
  });

  it("does not let a colliding nonce from another sender/recipient suppress a queued message", () => {
    const other = { pid: 4444, cli: "claude", cwd: "/repo/gamma", agent_id: "ot000000cccc" };
    const otherTo = { pid: 5555, cli: "codex", cwd: "/repo/delta", agent_id: "ot000000dddd" };
    const queued = rec({ at: 100, submission: "queued" });
    // Same 8-char nonce, but a different sender, or a different recipient.
    const fromOther = rec({ at: 9000, from: other, submission: "submitted" });
    const toOther = rec({ at: 9000, to: otherTo, submission: "submitted" });
    const sibling = { ...ME, pid: 3333, started_at: 5000 };
    expect(resolveReplyRoute([queued, toOther], ME, "3f9a1c2e")).toMatchObject({
      ok: true,
      target: "pe000000bbbb",
    });
    // A different sender with the same nonce is a real collision, not silently dropped.
    expect(resolveReplyRoute([queued, fromOther], ME, "3f9a1c2e").ok).toBe(false);
    // The placeholder is not superseded, so its early time still lets the sibling pass.
    expect(resolveReplyRoute([queued, toOther], sibling, "3f9a1c2e").ok).toBe(true);
  });

  it("does not treat the same agent_id under different pids as one party when superseding", () => {
    // The queued placeholder addressed pid 2222; a completed record of the same
    // nonce and agent_id but pid 3333 is a different delivery and must not hide it.
    const queued = rec({ at: 100, submission: "queued" });
    const otherPid = rec({ at: 9000, to: { ...mine, pid: 3333 }, submission: "submitted" });
    const me = { ...ME, started_at: 1000 };
    expect(resolveReplyRoute([queued, otherPid], me, "3f9a1c2e").ok).toBe(true);
  });
});

describe("completed record carries queuedAt", () => {
  it("keeps the original send time when the queued placeholder was evicted by rotation", () => {
    const legacyPeer = { pid: 1111, cli: "claude", cwd: "/repo/alpha" };
    const delivered = rec({ at: 9000, queuedAt: 100, from: legacyPeer, submission: "submitted" });
    // Only the completed record remains; sentAt is still the enqueue time.
    expect(resolveReplyRoute([delivered], ME, "3f9a1c2e")).toMatchObject({
      ok: true,
      local: { kind: "pid", value: 1111, sentAt: 100 },
    });
  });
});

describe("resolveReplyRouteWithRetry", () => {
  const noSleep = async () => {};

  it("finds a delivery recorded after the first read", async () => {
    let reads = 0;
    const r = await resolveReplyRouteWithRetry(
      async () => (++reads >= 3 ? [rec({ at: 9000, submission: "submitted" })] : []),
      ME,
      "3f9a1c2e",
      { retries: 5, delayMs: 1, sleep: noSleep },
    );
    expect(r.ok).toBe(true);
    expect(reads).toBe(3);
  });

  it("gives up after the bounded retries with the not-delivered error", async () => {
    let reads = 0;
    const r = await resolveReplyRouteWithRetry(async () => (reads++, []), ME, "3f9a1c2e", {
      retries: 2,
      delayMs: 1,
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/no message 3f9a1c2e/) });
    expect(reads).toBe(3);
  });

  it("does not retry other refusals", async () => {
    let reads = 0;
    const human = rec({ from: null, submission: "submitted" });
    const r = await resolveReplyRouteWithRetry(async () => (reads++, [human]), ME, "3f9a1c2e", {
      retries: 4,
      delayMs: 1,
      sleep: noSleep,
    });
    expect(r.ok).toBe(false);
    expect(reads).toBe(1);
  });

  it("treats a CLI-queued completed delivery (queuedAt set) as real, not as a placeholder", () => {
    const placeholder = rec({ at: 100, submission: "queued" });
    const cliQueued = rec({ at: 9000, submission: "queued", queuedAt: 100 });
    // A duplicate holder of the agent id started between queue time and delivery time.
    const sibling = { ...ME, pid: 3333, started_at: 5000 };
    expect(resolveReplyRoute([placeholder], sibling, "3f9a1c2e").ok).toBe(true); // alone, fooled
    expect(resolveReplyRoute([placeholder, cliQueued], sibling, "3f9a1c2e").ok).toBe(false);
    expect(resolveReplyRoute([cliQueued, placeholder], sibling, "3f9a1c2e").ok).toBe(false);
    // The original recipient still resolves.
    expect(
      resolveReplyRoute([placeholder, cliQueued], { ...ME, started_at: 1000 }, "3f9a1c2e").ok,
    ).toBe(true);
  });
});
