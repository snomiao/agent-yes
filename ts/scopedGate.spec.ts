import { describe, expect, it } from "vitest";
import { scopedGate } from "./serve.ts";

const scope = (caps: string[]) =>
  ({ pid: "1111", caps, exp: Math.floor(Date.now() / 1000) + 60 }) as never;
const bound = async (kw: string) => kw === "1111" || kw === "bound0000001";

describe("scopedGate: interactive tokens may inspect only their bound agent", () => {
  it("allows status for the bound agent and the version probe, never /api/ls", async () => {
    const send = scope(["tail", "size", "send", "resize"]);
    expect(await scopedGate(send, "GET", "/api/status/bound0000001", bound)).toBeNull();
    expect(await scopedGate(send, "GET", "/api/status/1111", bound)).toBeNull();
    expect(await scopedGate(send, "GET", "/api/version", bound)).toBeNull();
    // Another agent: 403. The fleet listing stays forbidden.
    expect((await scopedGate(send, "GET", "/api/status/other0000002", bound))?.status).toBe(403);
    expect((await scopedGate(send, "GET", "/api/ls", bound))?.status).toBe(403);
    expect((await scopedGate(send, "GET", "/api/ls/subscribe", bound))?.status).toBe(403);
  });

  it("keeps a view-only token out of status and version", async () => {
    const view = scope(["tail", "size"]);
    expect((await scopedGate(view, "GET", "/api/status/bound0000001", bound))?.status).toBe(403);
    expect((await scopedGate(view, "GET", "/api/version", bound))?.status).toBe(403);
    // Existing grants are unchanged.
    expect(await scopedGate(view, "GET", "/api/tail/1111", bound)).toBeNull();
  });
});
