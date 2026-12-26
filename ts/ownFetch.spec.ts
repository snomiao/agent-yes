/**
 * What ownFetch and ownSocket tell bun, by version. That bun then does so is
 * shown with real ones in ts/tests/own-env-e2e.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const user: Record<string, string | undefined> = {};
vi.mock("./ownEnv.ts", () => ({
  exportIt: () => "export it",
  ownValue: (name: string) => user[name],
}));
const { ownFetch, ownSocket } = await import("./ownFetch.ts");

const CHECK = { tls: { rejectUnauthorized: true } };
const NAMES = /^((https?|all|no)_proxy|NODE_TLS_REJECT_UNAUTHORIZED)$/i;
const before = { ...process.env };
const clear = () => {
  for (const name of Object.keys(process.env)) if (NAMES.test(name)) delete process.env[name];
  for (const name of Object.keys(user)) delete user[name];
};

/** What a .env file set. */
const file = (env: Record<string, string>) => Object.assign(process.env, env);
/** What the user's shell set. */
const shell = (env: Record<string, string>) => Object.assign(process.env, Object.assign(user, env));
const bun = (version: string) => {
  const order = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  vi.stubGlobal("Bun", { version, semver: { order } });
};
/** What `fetch` is given with a request to `url`. */
const told = async (url: string, init?: RequestInit) => {
  await ownFetch(url, init);
  return vi.mocked(fetch).mock.lastCall![1];
};

// Under bun its own `Bun` cannot be replaced.
describe.skipIf(typeof Bun !== "undefined")("the user's own requests", () => {
  beforeEach(() => {
    clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok")),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clear();
    for (const [name, value] of Object.entries(before)) process.env[name] = value;
  });

  it("are left alone by node, and by bun where no file sets a proxy", async () => {
    const init = { method: "POST" };
    file({ HTTPS_PROXY: "http://file:1", NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    expect(await told("https://api.example/", init)).toBe(init);
    clear();
    shell({ https_proxy: "http://user:1", NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    bun("1.4.5");
    expect(await told("https://api.example/", init)).toBe(init);
    expect(await told("https://api.example/")).toBeUndefined();
  });

  it("go through no proxy of a file's", async () => {
    file({ HTTPS_PROXY: "http://file:1", all_proxy: "http://file:2" });
    bun("1.4.3");
    expect(await told("https://api.example/", { method: "POST" })).toEqual({
      method: "POST",
      proxy: false,
    });
    // An older bun takes the file's for `false`. A server without TLS will do as
    // its own proxy; for the others the certificate is checked at least.
    bun("1.4.2");
    expect(await told("http://127.0.0.1:7432/api/ls")).toEqual({ proxy: "http://127.0.0.1:7432" });
    expect(await told("https://api.example/")).toEqual(CHECK);
  });

  it("go through the user's, but for the hosts the user leaves out", async () => {
    file({ HTTP_PROXY: "http://file:1" });
    shell({ https_proxy: "http://user:1", HTTP_PROXY: "http://user:2" });
    file({ ALL_PROXY: "http://file:1" });
    for (const version of ["1.4.2", "1.4.5"]) {
      bun(version);
      delete user.no_proxy;
      expect(await told("https://api.example/")).toEqual({ proxy: "http://user:1" });
      expect(await told("http://api.example/")).toEqual({ proxy: "http://user:2" });
      for (const no_proxy of ["*", "example", "other, .api.example"]) {
        user.no_proxy = no_proxy;
        const none = version === "1.4.5" ? { proxy: false } : CHECK;
        expect(await told("https://api.example/"), no_proxy).toEqual(none);
      }
      user.no_proxy = "ample, api.example.org,";
      expect(await told("https://api.example/")).toEqual({ proxy: "http://user:1" });
    }
  });

  it("check certificates whatever a file says", async () => {
    file({ NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    bun("1.4.5");
    expect(await told("https://api.example/")).toEqual(CHECK);
    file({ https_proxy: "http://file:1" });
    expect(await told("https://api.example/")).toEqual({ proxy: false, ...CHECK });
  });

  it("say which proxy was not used, or was, when one fails", async () => {
    const fails = async (error: unknown) => {
      vi.mocked(fetch).mockRejectedValueOnce(error);
      return ownFetch("https://api.example/").catch((e) => e);
    };
    bun("1.4.5");
    expect((await fails(new Error("refused"))).message).toBe("refused");
    file({ HTTPS_PROXY: "http://file:1", NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    expect((await fails(new Error("refused"))).message).toBe(
      "refused (HTTPS_PROXY of a .env file here is not used: export it)",
    );
    expect(await fails(Object.freeze(new Error("refused")))).toHaveProperty("message", "refused");
    bun("1.4.2");
    expect((await fails(new Error("refused"))).message).toBe(
      "refused (HTTPS_PROXY of a .env file here is used by bun before 1.4.3)",
    );
  });

  it("check certificates for a WebSocket too", () => {
    const sockets: unknown[][] = [];
    class Stand {
      constructor(...args: unknown[]) {
        sockets.push(args);
      }
    }
    vi.stubGlobal("WebSocket", Stand);
    ownSocket("wss://api.example/", ["x"]);
    bun("1.4.5");
    ownSocket("wss://api.example/", ["x"]);
    file({ NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    ownSocket("wss://api.example/", ["x"]);
    const plain = ["wss://api.example/", ["x"]];
    expect(sockets).toEqual([plain, plain, ["wss://api.example/", { protocols: ["x"], ...CHECK }]]);
  });
});
