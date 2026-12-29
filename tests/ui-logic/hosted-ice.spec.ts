import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.useRealTimers();
});

const urlOf = (input: unknown) => String(input);

/** A fetch stub that answers /api/turn/status and routes credentials to `creds`. */
function stubFetch(
  status: { configured: boolean; signedIn: boolean },
  creds: (...args: unknown[]) => Promise<Response>,
) {
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) =>
    urlOf(input).endsWith("/api/turn/status") ? Response.json(status) : creds(input, init),
  );
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
const credentialCalls = (fetcher: ReturnType<typeof vi.fn>) =>
  fetcher.mock.calls.filter(([u]) => urlOf(u).endsWith("/api/turn/credentials")).length;

it("never sends hosted requests from a self-hosted console", async () => {
  vi.stubGlobal("location", { origin: "https://console.example" });
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const { hostedIceServers, hostedTurnStatus } = await import("../../lab/ui/turn.js");
  expect(await hostedIceServers()).toEqual([]);
  expect(await hostedTurnStatus()).toEqual({ configured: false, signedIn: false });
  expect(fetcher).not.toHaveBeenCalled();
});

it("stays dormant while the server reports hosted TURN unconfigured", async () => {
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  const creds = vi.fn();
  const fetcher = stubFetch({ configured: false, signedIn: false }, creds);
  const { hostedIceServers, hostedTurnStatus } = await import("../../lab/ui/turn.js");
  expect(await hostedIceServers()).toEqual([]);
  expect(await hostedIceServers()).toEqual([]);
  expect(await hostedTurnStatus()).toEqual({ configured: false, signedIn: false });
  expect(creds).not.toHaveBeenCalled();
  // "unconfigured" is sticky for the page, so later connects make no request at all.
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("skips the credential request for signed-out browsers", async () => {
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  const creds = vi.fn();
  stubFetch({ configured: true, signedIn: false }, creds);
  const { hostedIceServers } = await import("../../lab/ui/turn.js");
  expect(await hostedIceServers()).toEqual([]);
  expect(creds).not.toHaveBeenCalled();
});

it("treats a failing or missing status endpoint as unconfigured", async () => {
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockRejectedValueOnce(new Error("offline")),
  );
  const { hostedIceServers, hostedTurnStatus } = await import("../../lab/ui/turn.js");
  expect(await hostedTurnStatus()).toEqual({ configured: false, signedIn: false });
  expect(await hostedIceServers()).toEqual([]);
});

it("deduplicates concurrent requests and reuses unexpired credentials", async () => {
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  const iceServers = [{ urls: "turn:relay.example", username: "test", credential: "test" }];
  const fetcher = stubFetch({ configured: true, signedIn: true }, async () =>
    Response.json({ iceServers, expiresAt: Date.now() + 3600000 }),
  );
  const { hostedIceServers } = await import("../../lab/ui/turn.js");
  const results = await Promise.all([hostedIceServers(), hostedIceServers()]);
  expect(results).toEqual([iceServers, iceServers]);
  expect(await hostedIceServers()).toEqual(iceServers);
  expect(credentialCalls(fetcher)).toBe(1);
});

it("falls back when issuance fails or is offline and can retry", async () => {
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  const iceServers = [{ urls: "turn:relay.example" }];
  const creds = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ iceServers, expiresAt: Date.now() + 3600000 }));
  stubFetch({ configured: true, signedIn: true }, creds);
  const { hostedIceServers } = await import("../../lab/ui/turn.js");
  expect(await hostedIceServers()).toEqual([]);
  expect(await hostedIceServers()).toEqual([]);
  expect(await hostedIceServers()).toEqual(iceServers);
});

it("caps the wait so a slow hosted service never delays connection setup", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { origin: "https://agent-yes.com" });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  const { hostedIceServersWithin } = await import("../../lab/ui/turn.js");
  const result = hostedIceServersWithin(1500);
  await vi.advanceTimersByTimeAsync(1500);
  expect(await result).toEqual([]);
});
