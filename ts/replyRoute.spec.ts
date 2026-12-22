import { describe, expect, it } from "vitest";
import type { MessageRecord } from "./messageLog";
import {
  isNonce,
  redactReplyTarget,
  replyTargetFromEnvelope,
  resolveReplyRoute,
} from "./replyRoute";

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

describe("replyTargetFromEnvelope", () => {
  it("reads the target out of a stored remote envelope", () => {
    expect(
      replyTargetFromEnvelope(remoteBody('ay send fleet:pe000000bbbb "..."'), "3f9a1c2e"),
    ).toEqual({
      ok: true,
      target: "fleet:pe000000bbbb",
    });
  });
  it("decodes entities and accepts a plain ay-msg tag", () => {
    const body = remoteBody('ay send r&amp;d:pe000000bbbb "..."', "ay-msg");
    expect(replyTargetFromEnvelope(body, "3f9a1c2e")).toEqual({
      ok: true,
      target: "r&d:pe000000bbbb",
    });
  });
  it("refuses a placeholder the receiver never filled in", () => {
    const r = replyTargetFromEnvelope(
      remoteBody('ay send &lt;alias-for-room-r000&gt;:m:pid "..."'),
      "3f9a1c2e",
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/placeholder/);
  });
  it("refuses a missing or non-send reply attribute", () => {
    expect(
      replyTargetFromEnvelope('<ay-msg-3f9a1c2e from="x">\nhi\n</ay-msg-3f9a1c2e>', "3f9a1c2e").ok,
    ).toBe(false);
    expect(replyTargetFromEnvelope(remoteBody("rm -rf /"), "3f9a1c2e").ok).toBe(false);
    expect(replyTargetFromEnvelope("plain text", "3f9a1c2e").ok).toBe(false);
  });
  it("refuses local targets, CLI flags, inline URLs, or direct token@host specs in a remote envelope", () => {
    for (const bad of [
      "1111",
      "pe000000bbbb",
      ".",
      "--force",
      "-i",
      "-bad:target",
      "fleet:",
      ":1111",
      "s3cr3t@10.0.0.5:7432:pe000000bbbb",
      "fleet:s3cr3t@10.0.0.5:7432:pe000000bbbb",
      "http://tok@10.0.0.5:7432",
      "https://host.example/ay/#k=topsecret",
      "webrtc://room1:s3cr3t",
    ]) {
      const r = replyTargetFromEnvelope(remoteBody(`ay send ${bad} "..."`), "3f9a1c2e");
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/not a configured remote alias target/);
        expect(r.error).not.toContain("s3cr3t");
        expect(r.error).not.toContain("topsecret");
      }
    }
  });
});

describe("resolveReplyRoute", () => {
  it("answers a same-host sender by its exact stable agent id", () => {
    expect(resolveReplyRoute([rec({})], ME, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
      local: { kind: "agent_id", value: "pe000000bbbb" },
    });
  });
  it("falls back to an exact pid for a legacy sender with no agent id", () => {
    const r = resolveReplyRoute([rec({ from: { ...peer, agent_id: null } })], ME, "3f9a1c2e");
    expect(r).toEqual({
      ok: true,
      target: "1111",
      remote: false,
      local: { kind: "pid", value: 1111 },
    });
  });
  it("finds the message by the envelope tag when no nonce was stored (wire delivery)", () => {
    const r = resolveReplyRoute(
      [
        rec({
          nonce: undefined,
          remote: "wire",
          body: remoteBody('ay send fleet:pe000000bbbb "..."'),
        }),
      ],
      ME,
      "3f9a1c2e",
    );
    expect(r).toEqual({ ok: true, target: "fleet:pe000000bbbb", remote: true });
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
  it("falls back to PID matching for legacy inbox records lacking recipient agent_id", () => {
    const legacyTo = { pid: ME.pid, cli: "codex", cwd: "/repo/beta" };
    expect(resolveReplyRoute([rec({ to: legacyTo })], ME, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
      local: { kind: "agent_id", value: "pe000000bbbb" },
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
      local: { kind: "agent_id", value: "fw000000ffff" },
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
  it("refuses a nonce collision between a local message and an unroutable remote message", () => {
    const unroutableRemote = rec({
      nonce: undefined,
      remote: "wire",
      body: remoteBody('ay send &lt;alias-for-room-r000&gt;:m:1111 "..."'),
    });
    const r = resolveReplyRoute([rec({}), unroutableRemote], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/different senders/);
  });
  it("refuses a remote wire message whose reply attribute targets a local PID, agent_id, CLI flag, or inline URL", () => {
    for (const bad of [
      "1111",
      "pe000000bbbb",
      "--force",
      "-i",
      "s3cr3t@10.0.0.5:7432:pe000000bbbb",
      "fleet:s3cr3t@10.0.0.5:7432:pe000000bbbb",
      "https://host.example/ay/#k=topsecret",
      "webrtc://room1:s3cr3t",
    ]) {
      const r = resolveReplyRoute(
        [
          rec({
            nonce: undefined,
            remote: "wire",
            body: remoteBody(`ay send ${bad} "..."`),
          }),
        ],
        ME,
        "3f9a1c2e",
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/not a configured remote alias target/);
        expect(r.error).not.toContain("s3cr3t");
        expect(r.error).not.toContain("topsecret");
      }
    }
  });
  it("rejects a remote reply target whose trailing keyword disagrees with rec.from", () => {
    const spoofed = rec({
      nonce: undefined,
      remote: "wire",
      from: peer,
      body: remoteBody('ay send fleet:zz999999xxxx "..."'),
    });
    const r = resolveReplyRoute([spoofed], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/does not match recorded sender pe000000bbbb/);

    // A legacy remote sender with no agent_id must match its recorded pid.
    const legacyOk = rec({
      nonce: undefined,
      remote: "wire",
      from: { ...peer, agent_id: null },
      body: remoteBody('ay send fleet:worker:1111 "..."'),
    });
    expect(resolveReplyRoute([legacyOk], ME, "3f9a1c2e")).toEqual({
      ok: true,
      target: "fleet:worker:1111",
      remote: true,
    });
  });
  it("detects collisions when different senders advertise the same remote target", () => {
    const attributed = rec({
      nonce: undefined,
      remote: "wire",
      from: peer,
      body: remoteBody('ay send fleet:pe000000bbbb "..."'),
    });
    const unattributed = rec({
      nonce: undefined,
      remote: "wire",
      from: null,
      body: remoteBody('ay send fleet:pe000000bbbb "..."'),
    });
    const r = resolveReplyRoute([attributed, unattributed], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/different senders/);
  });
  it("redacts inline credentials from reply targets and diagnostics", () => {
    expect(redactReplyTarget("s3cr3t@10.0.0.5:7432:pe000000bbbb")).toBe(
      "***@10.0.0.5:7432:pe000000bbbb",
    );
    expect(redactReplyTarget("https://host.example/ay/#k=topsecret")).toBe(
      "https://host.example/ay/#***",
    );
    expect(redactReplyTarget("http://tok@10.0.0.5:7432")).toBe("http://***@10.0.0.5:7432");
    expect(redactReplyTarget("webrtc://room1:s3cr3t")).toBe("webrtc://room1:***");
    expect(redactReplyTarget("fleet:pe000000bbbb")).toBe("fleet:pe000000bbbb");

    const rejectedDirect = resolveReplyRoute(
      [
        rec({
          nonce: undefined,
          remote: "wire",
          from: peer,
          body: remoteBody('ay send s3cr3t@10.0.0.5:7432:other999 "..."'),
        }),
      ],
      ME,
      "3f9a1c2e",
    );
    expect(rejectedDirect.ok).toBe(false);
    if (!rejectedDirect.ok) {
      expect(rejectedDirect.error).not.toContain("s3cr3t");
      expect(rejectedDirect.error).toContain("***@10.0.0.5:7432:other999");
    }

    const collision = resolveReplyRoute(
      [
        rec({}),
        rec({
          nonce: undefined,
          remote: "wire",
          from: null,
          body: remoteBody('ay send https://host.example/ay/#k=topsecret "..."'),
        }),
      ],
      ME,
      "3f9a1c2e",
    );
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error).not.toContain("topsecret");
      expect(collision.error).toMatch(/different senders/);
    }
  });
  it("refuses a message with no agent sender", () => {
    const r = resolveReplyRoute([rec({ from: null, origin: "shell" })], ME, "3f9a1c2e");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no agent sender/);
  });
  it("surfaces why a remote route is unusable", () => {
    const r = resolveReplyRoute(
      [rec({ remote: "wire", body: "no envelope here" })],
      ME,
      "3f9a1c2e",
    );
    expect(r.ok).toBe(false);
  });
});
