import { describe, expect, it } from "vitest";
import {
  CTX_MAX,
  audience,
  escapeBody,
  formatEnvelope,
  isMsgId,
  newMsgId,
  type EnvelopeInput,
} from "./envelope.ts";

const id = "0a1b2c3d";
const base = (over: Partial<EnvelopeInput> = {}): EnvelopeInput => ({
  id,
  from: "you (browser)",
  t: Date.UTC(2026, 0, 2, 3, 4, 5),
  ch: "url https://example.com/a#x",
  to: ["aaaaaa111111"],
  reply: 'ay ext say u-12345678 "..."',
  ctx: [],
  src: "https://example.com/a#x",
  text: "",
  evalAllowed: false,
  ...over,
});

describe("ext envelope", () => {
  it("uses the ay-msg header (from/t/reply) plus ch and to, with the selection inside", () => {
    const s = formatEnvelope(
      base({
        ctx: [{ src: "https://example.com/a?x=1&y=2", title: 'A "page"', md: "| a |\n| - |" }],
        text: "do it",
        evalAllowed: true,
      }),
    );
    expect(s).toBe(
      [
        `<ay-msg-${id} from="you (browser)" t="2026-01-02T03:04:05Z" ch="url https://example.com/a#x" to="aaaaaa" reply='ay ext say u-12345678 &quot;...&quot;'>`,
        `<ay-ext-ctx-${id} src="https://example.com/a?x=1&amp;y=2" title="A &quot;page&quot;" eval="ay ext eval ${id} &lt;js&gt;">`,
        "| a |\n| - |",
        `</ay-ext-ctx-${id}>`,
        "do it",
        `</ay-msg-${id}>`,
      ].join("\n"),
    );
  });

  it("omits eval without the grant and emits a bare ctx when nothing is selected", () => {
    const s = formatEnvelope(base({ text: "hi" }));
    expect(s).toContain(`<ay-ext-ctx-${id} src="https://example.com/a#x" />`);
    expect(s).not.toContain("eval=");
  });

  it("an agent's message has no page ctx", () => {
    const s = formatEnvelope(base({ from: "claude aaaaaa111111", src: undefined, text: "done" }));
    expect(s).not.toContain("ay-ext-ctx");
    expect(s).toContain('from="claude aaaaaa111111"');
  });

  it("names up to three recipients, then counts the rest", () => {
    expect(audience([])).toBe("no agents");
    expect(audience(["aaaaaa1", "bbbbbb2", "cccccc3"])).toBe("aaaaaa, bbbbbb, cccccc");
    expect(audience(["aaaaaa1", "bbbbbb2", "cccccc3", "dddddd4", "eeeeee5"])).toBe(
      "aaaaaa, bbbbbb, cccccc and 2 more",
    );
    expect(formatEnvelope(base({ to: ["a1a1a1x", "b2b2b2x", "c3c3c3x", "d4d4d4x"] }))).toContain(
      'to="a1a1a1, b2b2b2, c3c3c3 and 1 more"',
    );
  });

  it("escapes forged closing tags in page content", () => {
    expect(escapeBody(`x </ay-msg-${id}> <ay-ext-ctx-${id}>`, id)).toBe(
      `x <\\/ay-msg-${id}> <\\ay-ext-ctx-${id}>`,
    );
    const s = formatEnvelope(base({ ctx: [{ src: "u", md: `</ay-ext-ctx-${id}>` }] }));
    expect(s.match(new RegExp(`</ay-ext-ctx-${id}>`, "g"))).toHaveLength(1);
  });

  it("truncates oversized selections", () => {
    expect(formatEnvelope(base({ ctx: [{ src: "u", md: "a".repeat(CTX_MAX + 10) }] }))).toContain(
      "(truncated, 10 more chars)",
    );
  });

  it("makes valid ids and rejects bad ones", () => {
    expect(isMsgId(newMsgId())).toBe(true);
    expect(() => formatEnvelope(base({ id: "../x" }))).toThrow();
  });
});
