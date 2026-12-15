import { describe, expect, it } from "vitest";
import type { MessageRecord } from "./messageLog";
import { isNonce, replyTargetFromEnvelope, resolveReplyRoute } from "./replyRoute";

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
});

describe("resolveReplyRoute", () => {
  it("answers a same-host sender by its stable agent id", () => {
    expect(resolveReplyRoute([rec({})], ME, "3f9a1c2e")).toEqual({
      ok: true,
      target: "pe000000bbbb",
      remote: false,
    });
  });
  it("falls back to the pid for a legacy sender with no agent id", () => {
    const r = resolveReplyRoute([rec({ from: { ...peer, agent_id: null } })], ME, "3f9a1c2e");
    expect(r).toEqual({ ok: true, target: "1111", remote: false });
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
