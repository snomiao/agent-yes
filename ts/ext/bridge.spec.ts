import { describe, expect, it } from "vitest";
import {
  LEASE_STALE_MS,
  MAX_REQ_AGE_MS,
  MAX_REQ_BYTES,
  RateLimiter,
  SeenIds,
  consentAllows,
  grantConsent,
  isHubVersion,
  revokeConsent,
  shouldLead,
  validateReq,
} from "./bridge.ts";

const NOW = 1_000_000;

describe("shouldLead", () => {
  it("takes a missing or stale lease", () => {
    expect(shouldLead(null, { id: "a", visible: false }, NOW)).toBe(true);
    const old = { id: "b", visible: true, at: NOW - LEASE_STALE_MS - 1 };
    expect(shouldLead(old, { id: "a", visible: false }, NOW)).toBe(true);
  });

  it("keeps its own lease and leaves a live one alone", () => {
    const mine = { id: "a", visible: false, at: NOW - 100 };
    expect(shouldLead(mine, { id: "a", visible: false }, NOW)).toBe(true);
    const theirs = { id: "b", visible: true, at: NOW - 100 };
    expect(shouldLead(theirs, { id: "a", visible: true }, NOW)).toBe(false);
    expect(shouldLead(theirs, { id: "a", visible: false }, NOW)).toBe(false);
  });

  it("a visible tab takes over from a hidden leader", () => {
    const hidden = { id: "b", visible: false, at: NOW - 100 };
    expect(shouldLead(hidden, { id: "a", visible: true }, NOW)).toBe(true);
    expect(shouldLead(hidden, { id: "a", visible: false }, NOW)).toBe(false);
  });
});

describe("validateReq", () => {
  const ok = {
    id: "r1a2b3c4",
    at: NOW,
    tabId: "t1a2b3c4",
    origin: "https://shop.example",
    op: "ch/send",
    args: { url: "https://shop.example/p", agentId: "a1a1a1a1a1a1", text: "hi" },
  };

  it("accepts a well-formed request", () => {
    expect(validateReq(ok, NOW)).toMatchObject({ op: "ch/send", origin: "https://shop.example" });
  });

  it("refuses unknown ops, bad ids and non-objects", () => {
    expect(validateReq(null, NOW)).toBeNull();
    expect(validateReq("x", NOW)).toBeNull();
    expect(validateReq({ ...ok, op: "eval-anything" }, NOW)).toBeNull();
    expect(validateReq({ ...ok, id: "../x" }, NOW)).toBeNull();
    expect(validateReq({ ...ok, tabId: 5 }, NOW)).toBeNull();
    expect(validateReq({ ...ok, args: { ...ok.args, agentId: "not-hex!" } }, NOW)).toBeNull();
  });

  it("refuses stale, future-dated and oversized requests", () => {
    expect(validateReq({ ...ok, at: NOW - MAX_REQ_AGE_MS - 1 }, NOW)).toBeNull();
    expect(validateReq({ ...ok, at: NOW + 60_000 }, NOW)).toBeNull();
    const big = { ...ok, args: { ...ok.args, text: "x".repeat(MAX_REQ_BYTES + 1) } };
    expect(validateReq(big, NOW)).toBeNull();
  });

  it("a page may only name its own origin's URLs", () => {
    expect(validateReq({ ...ok, args: { url: "https://other.example/" } }, NOW)).toBeNull();
    expect(validateReq({ ...ok, origin: "https://shop.example/path" }, NOW)).toBeNull();
    expect(validateReq({ ...ok, origin: "javascript:alert(1)" }, NOW)).toBeNull();
    expect(validateReq({ ...ok, args: { url: 7 } }, NOW)).toBeNull();
    expect(validateReq({ ...ok, args: { url: "not a url" } }, NOW)).toBeNull();
  });

  it("treats missing args as empty", () => {
    expect(validateReq({ ...ok, op: "agents", args: undefined }, NOW)?.args).toEqual({});
  });
});

describe("RateLimiter", () => {
  it("allows a burst up to the cap per tab, then refuses until the window passes", () => {
    const r = new RateLimiter(3, 1000);
    expect([1, 2, 3].map(() => r.allow("t", NOW))).toEqual([true, true, true]);
    expect(r.allow("t", NOW)).toBe(false);
    expect(r.allow("u", NOW)).toBe(true);
    expect(r.allow("t", NOW + 1001)).toBe(true);
  });
});

describe("SeenIds", () => {
  it("runs an id once within the TTL", () => {
    const s = new SeenIds(1000);
    expect(s.first("a", NOW)).toBe(true);
    expect(s.first("a", NOW + 10)).toBe(false);
    expect(s.first("a", NOW + 2000)).toBe(true);
  });
});

describe("consent", () => {
  it("is per origin and revocable", () => {
    const c = grantConsent(null, "https://shop.example", NOW);
    expect(consentAllows(c, "https://shop.example")).toBe(true);
    expect(consentAllows(c, "https://other.example")).toBe(false);
    expect(consentAllows(revokeConsent(c, "https://shop.example"), "https://shop.example")).toBe(
      false,
    );
    expect(consentAllows(undefined, "https://shop.example")).toBe(false);
  });
});

describe("isHubVersion", () => {
  it("accepts a hub with or without a local build", () => {
    expect(isHubVersion(200, { mtime: 1234.5, pid: 1111 })).toBe(true);
    expect(isHubVersion(200, { mtime: null, pid: 1111 })).toBe(true);
  });

  it("refuses another program on the hub's port", () => {
    expect(isHubVersion(403, { error: "Only for the owner" })).toBe(false);
    expect(isHubVersion(200, {})).toBe(false);
    expect(isHubVersion(200, { version: "1.0.0" })).toBe(false);
    expect(isHubVersion(200, { pid: 1111 })).toBe(false);
    expect(isHubVersion(200, "ok")).toBe(false);
    expect(isHubVersion(0, null)).toBe(false);
  });
});
