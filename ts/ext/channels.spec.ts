import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { ChannelStore, channel, channelsFor, chLabel, replyCmd } from "./channels.ts";

const store = () => new ChannelStore(mkdtempSync(path.join(tmpdir(), "ay-ext-ch-")));

describe("ext channels", () => {
  it("a page has url (hash included), origin and all channels", () => {
    const [u, o, a] = channelsFor("https://example.com/p?q=1#sec");
    expect(u).toMatchObject({ kind: "url", key: "https://example.com/p?q=1#sec" });
    expect(o).toMatchObject({ kind: "origin", key: "https://example.com" });
    expect(a).toEqual({ id: "all", kind: "all", key: "" });
    expect(u!.id).toMatch(/^u-[0-9a-f]{8}$/);
    expect(channelsFor("https://example.com/p?q=1#other")[0]!.id).not.toBe(u!.id);
    expect(channelsFor("https://example.com/elsewhere")[1]!.id).toBe(o!.id);
    expect(channelsFor("https://example.com/p#")[0]!.id).toBe(
      channelsFor("https://example.com/p")[0]!.id,
    );
    expect(chLabel(o!)).toBe("origin https://example.com");
    expect(replyCmd(u!)).toBe(`ay ext say ${u!.id} "..."`);
  });

  it("resolves ids, prefixed refs and bare URLs", () => {
    const s = store();
    const u = s.touch(channel("url", "https://example.com/p"));
    expect(s.resolve(u.id)).toEqual(u);
    expect(s.resolve("https://example.com/p")).toEqual(u);
    expect(s.resolve("origin:https://example.com/anything")).toMatchObject({
      kind: "origin",
      key: "https://example.com",
    });
    expect(s.resolve("all")!.id).toBe("all");
    expect(s.resolve("u-ffffffff")).toBeNull();
  });

  it("membership persists and prunes exited agents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ay-ext-ch-"));
    const s = new ChannelStore(dir);
    const c = channel("origin", "https://example.com");
    expect(s.join(c, "a1")).toBe(true);
    expect(s.join(c, "a1")).toBe(false);
    s.join(c, "b2");
    expect(new ChannelStore(dir).members(c.id)).toEqual(["a1", "b2"]);
    expect(s.prune(new Set(["b2"]))).toEqual(["a1"]);
    expect(s.members(c.id)).toEqual(["b2"]);
    expect(s.leave(c, "b2")).toBe(true);
    expect(s.members(c.id)).toEqual([]);
  });

  it("keeps history per channel, readable since a timestamp", () => {
    const s = store();
    const c = channel("all");
    s.append(c, { mid: "m1", t: 1, from: { kind: "user", label: "you" }, text: "hi", to: ["a1"] });
    s.append(c, {
      mid: "m2",
      t: 2,
      from: { kind: "agent", agentId: "a1", label: "claude a1" },
      text: "yo",
      to: [],
    });
    expect(s.history("all").map((e) => e.mid)).toEqual(["m1", "m2"]);
    expect(s.history("all", { since: 1 }).map((e) => e.mid)).toEqual(["m2"]);
    s.clear("all");
    expect(s.history("all")).toEqual([]);
  });
});
