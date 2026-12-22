import { describe, expect, it } from "vitest";
import { buildEnvelope } from "./subcommands.ts";

const base = {
  nonce: "deadbeef",
  cli: "claude" as const,
  identity: "alice@box:/repo/alpha:main#1111",
  replyTarget: "24db968a3ab1",
  via: "env" as const,
};

describe("buildEnvelope", () => {
  it("escapes source remarks and supports inline bodies", () => {
    const { prefix, suffix } = buildEnvelope({ ...base, remark: "Source: a'b&<c>", inline: true });
    expect(prefix).toContain("remark='Source: a&apos;b&amp;&lt;c&gt;'");
    expect(prefix + "hello" + suffix).not.toContain("\n");
    expect(suffix).toBe("</ay-msg-deadbeef>");
  });
  it("leaves the reply empty when a shell supplies a remark", () => {
    expect(buildEnvelope({ ...base, replyTarget: "", remark: "Source" }).prefix).toContain(
      "reply=''",
    );
  });
  it("wraps a local send with a reply route that works locally", () => {
    const { prefix, suffix } = buildEnvelope(base);
    expect(prefix).toContain('<ay-msg-deadbeef from="claude alice@box:/repo/alpha:main#1111"');
    expect(prefix).toContain(`reply='ay send 24db968a3ab1 "..."`);
    expect(suffix).toBe("\n</ay-msg-deadbeef>");
    expect(prefix + suffix).not.toContain("<!--");
  });

  it("marks a message that crossed a host boundary", () => {
    // The receiver has to know the sender is not on its own host, because that
    // changes how it can answer.
    const { prefix } = buildEnvelope({ ...base, remote: { senderHost: "box" } });
    expect(prefix).toContain("<ay-remote-msg-deadbeef ");
  });

  it("does NOT hand a remote receiver a bare local reply command", () => {
    // The regression that matters: the sender's agent id resolves on the
    // SENDER's host. A bare `ay send <id>` on the receiving side addresses
    // nothing there — or, worse, a local agent whose id shares the prefix.
    const { prefix } = buildEnvelope({ ...base, remote: { senderHost: "box" } });
    expect(prefix).not.toContain("reply='ay send 24db968a3ab1 ");
    expect(prefix).toContain("24db968a3ab1"); // the id is still there to route to
    expect(prefix).toContain("box"); // and the host to route through
  });

  it("never puts a capability token in the envelope", () => {
    // The receiver's route back is its own to hold; the sender's token for the
    // far side would be a credential leak into a message body.
    const { prefix, suffix } = buildEnvelope({ ...base, remote: { senderHost: "box" } });
    for (const secret of ["tok", "Bearer", "token", "webrtc://"]) {
      expect(prefix + suffix).not.toContain(secret);
    }
  });

  it("carries the attribution strength through, remote or not", () => {
    // A weakly-attributed sender must not be laundered into a strong one by
    // crossing a host boundary.
    expect(buildEnvelope({ ...base, via: "ancestry" }).prefix).toContain("via process-tree");
    expect(
      buildEnvelope({ ...base, via: "env-uncorroborated", remote: { senderHost: "box" } }).prefix,
    ).toContain("UNCORROBORATED-SENDER");
  });

  it("closes with the same nonce it opened with", () => {
    // Nonce match, not tag syntax, is what makes the block's boundaries
    // unforgeable by text inside the body.
    const { prefix, suffix } = buildEnvelope({ ...base, remote: { senderHost: "box" } });
    expect(prefix).toContain("deadbeef");
    expect(suffix).toContain("deadbeef");
  });

  it("names the shared room in the reply route, for the receiver to fill in its alias", () => {
    // Sent through a room this machine hosts in: the receiver reaches us as
    // <its alias for the room>:<our member name>:<agent>.
    const { prefix } = buildEnvelope({
      ...base,
      remote: { senderHost: "box", room: { id: "r1", member: "worker-d" } },
    });
    expect(prefix).toContain(
      `reply='ay send &lt;alias-for-room-r1&gt;:worker-d:24db968a3ab1 "..."`,
    );
  });

  it("emits a UTC ISO-8601 seconds timestamp t=... by default and accepts Date/ms/string", () => {
    const def = buildEnvelope(base);
    expect(def.prefix).toMatch(
      /^<ay-msg-deadbeef from="claude alice@box:\/repo\/alpha:main#1111" t="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z" reply='/,
    );

    const ts = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    expect(buildEnvelope({ ...base, at: new Date(ts) }).prefix).toContain(
      ' t="2026-01-02T03:04:05Z" ',
    );
    expect(buildEnvelope({ ...base, at: ts }).prefix).toContain(' t="2026-01-02T03:04:05Z" ');
    expect(buildEnvelope({ ...base, at: 'a&"b' }).prefix).toContain(' t="a&amp;&quot;b" ');
    expect(
      buildEnvelope({ ...base, remote: { senderHost: "box" }, at: new Date(ts) }).prefix,
    ).toContain(' t="2026-01-02T03:04:05Z" ');
  });
});
