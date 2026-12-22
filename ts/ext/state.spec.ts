import { describe, expect, it } from "vitest";
import { ExtState } from "./state.ts";

function setup() {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const s = new ExtState(clock.now, 30 * 60_000, 60_000);
  return { s, clock };
}
const msg = (over: Partial<Parameters<ExtState["recordMsg"]>[0]> = {}) => ({
  msgId: "aaaaaaaa",
  tabId: "tab1",
  url: "https://example.com/p",
  agentId: "agent1",
  pid: 1111,
  evalAllowed: true,
  ...over,
});

describe("ext grant lifecycle", () => {
  it("grants on an eval-allowed message, resolvable by msg id or tab id", () => {
    const { s } = setup();
    s.recordMsg(msg());
    expect("grant" in s.resolveGrant("aaaaaaaa", { pid: 1111 })).toBe(true);
    expect("grant" in s.resolveGrant("tab1", { pid: 1111 })).toBe(true);
  });

  it("refuses other agents but trusts a caller with no agent identity", () => {
    const { s } = setup();
    s.recordMsg(msg());
    expect(s.resolveGrant("aaaaaaaa", { pid: 2222 })).toMatchObject({ status: 403 });
    expect("grant" in s.resolveGrant("aaaaaaaa", { pid: null })).toBe(true);
  });

  it("a message without eval revokes that agent's grant", () => {
    const { s } = setup();
    s.recordMsg(msg());
    s.recordMsg(msg({ msgId: "bbbbbbbb", evalAllowed: false }));
    expect(s.grants.size).toBe(0);
    expect(s.resolveGrant("aaaaaaaa", { pid: 1111 })).toMatchObject({ status: 403 });
  });

  it("expires after the idle window; new messages renew it", () => {
    const { s, clock } = setup();
    s.recordMsg(msg());
    clock.advance(20 * 60_000);
    s.seeTab("tab1", "https://example.com/p");
    s.recordMsg(msg({ msgId: "cccccccc" }));
    clock.advance(20 * 60_000);
    s.seeTab("tab1", "https://example.com/p");
    s.sweep();
    expect(s.grants.size).toBe(1);
    clock.advance(11 * 60_000);
    s.seeTab("tab1", "https://example.com/p");
    s.sweep();
    expect(s.grants.size).toBe(0);
  });

  it("drops grants when the tab stops polling or leaves the origin", () => {
    const { s, clock } = setup();
    s.recordMsg(msg());
    s.seeTab("tab1", "https://other.example/");
    expect(s.resolveGrant("aaaaaaaa", { pid: 1111 })).toMatchObject({ status: 403 });
    s.seeTab("tab1", "https://example.com/q");
    expect("grant" in s.resolveGrant("aaaaaaaa", { pid: 1111 })).toBe(true);
    clock.advance(61_000);
    s.sweep();
    expect(s.grants.size).toBe(0);
    expect(s.tabs.size).toBe(0);
  });

  it("dispatches a job once and resolves its waiter; revoke fails pending jobs", async () => {
    const { s } = setup();
    const g = s.recordMsg(msg())!;
    const done = s.enqueue(g, "job1", "1+1", 5000);
    expect(s.take("tab1").map((j) => j.jobId)).toEqual(["job1"]);
    expect(s.take("tab1")).toEqual([]);
    s.finish("job1", { ok: true, value: 2 });
    await expect(done).resolves.toEqual({ ok: true, value: 2 });
    const pending = s.enqueue(g, "job2", "x", 5000);
    s.revoke({ tabId: "tab1" }, "user");
    await expect(pending).resolves.toMatchObject({ ok: false, error: "grant revoked: user" });
  });
});
