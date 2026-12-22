// Hosted TURN is separate from room authorization: signing in grants relay
// capacity, never access to a room or its end-to-end encryption keys.
export interface TurnEnv {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  TURN_SESSION_SECRET?: string;
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  TURN_RATE_LIMITER?: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
}

const ORIGIN = "https://agent-yes.com";
const SESSION = "__Host-ay-turn";
const STATE = "__Host-ay-oauth";
const VERIFIER = "__Host-ay-pkce";
const TTL = 3600;
const encoder = new TextEncoder();

function cookie(req: Request, name: string): string {
  return (
    req.headers
      .get("cookie")
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? ""
  );
}

function setCookie(name: string, value: string, age: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}

async function key(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signSession(
  secret: string,
  subject: string,
  expires: number,
): Promise<string> {
  const body = base64(encoder.encode(JSON.stringify({ sub: subject, exp: expires })));
  const sig = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(body));
  return `${body}.${base64(new Uint8Array(sig))}`;
}

export async function verifySession(secret: string, value: string): Promise<string | null> {
  try {
    const parts = value.split(".");
    if (parts.length !== 2) return null;
    const [body, signature] = parts as [string, string];
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        await key(secret),
        decode(signature),
        encoder.encode(body),
      ))
    )
      return null;
    const session = JSON.parse(new TextDecoder().decode(decode(body)));
    return typeof session.sub === "string" &&
      /^github:\d+$/.test(session.sub) &&
      Number.isSafeInteger(session.exp) &&
      session.exp > Date.now() / 1000
      ? session.sub
      : null;
  } catch {
    return null;
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

type ConfiguredTurnEnv = Required<TurnEnv>;

/** True only when every secret and the rate-limit binding are present. */
export function hostedTurnConfigured(env: TurnEnv): env is ConfiguredTurnEnv {
  return !!(
    env.GITHUB_CLIENT_ID &&
    env.GITHUB_CLIENT_SECRET &&
    env.TURN_SESSION_SECRET &&
    env.CF_TURN_KEY_ID &&
    env.CF_TURN_API_TOKEN &&
    env.TURN_RATE_LIMITER
  );
}

export async function turnRoute(req: Request, env: TurnEnv): Promise<Response> {
  const url = new URL(req.url);
  // Host-only cookies and OAuth callbacks belong exclusively to the console.
  if (url.origin !== ORIGIN || (req.headers.get("host") ?? url.host) !== url.host)
    return json({ error: "Not found" }, 404);
  const path = url.pathname;
  const configured = hostedTurnConfigured(env);
  // Cheap, unauthenticated probe the console uses to decide whether to offer
  // sign-in at all. It reports one boolean for the whole feature (never which
  // piece of configuration is missing) plus whether the caller's own cookie
  // holds a valid session, so signed-out browsers skip the credential request.
  if (path === "/api/turn/status" && req.method === "GET") {
    const signedIn =
      configured && !!(await verifySession(env.TURN_SESSION_SECRET!, cookie(req, SESSION)));
    return json({ configured, signedIn });
  }
  if (!configured) return json({ error: "Hosted TURN is not configured" }, 503);
  const callback = `${ORIGIN}/api/turn/callback`;
  if (path === "/api/turn/login" && req.method === "GET") {
    const state = base64(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64(
      new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))),
    );
    const target = new URL("https://github.com/login/oauth/authorize");
    target.search = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      redirect_uri: callback,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return redirect(target.href, [
      setCookie(STATE, state, 600),
      setCookie(VERIFIER, verifier, 600),
    ]);
  }
  if (path === "/api/turn/callback" && req.method === "GET") {
    const state = cookie(req, STATE);
    const code = url.searchParams.get("code");
    const verifier = cookie(req, VERIFIER);
    if (!state || state !== url.searchParams.get("state") || !code || !verifier)
      return json({ error: "Invalid sign-in callback" }, 400);
    try {
      const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: callback,
          code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(5000),
      });
      const token = (await tokenResponse.json()) as { access_token?: string };
      if (!tokenResponse.ok || !token.access_token) throw new Error("token exchange");
      const userResponse = await fetch("https://api.github.com/user", {
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "agent-yes",
        },
        signal: AbortSignal.timeout(5000),
      });
      const user = (await userResponse.json()) as { id?: number };
      if (!userResponse.ok || !Number.isSafeInteger(user.id) || user.id! <= 0)
        throw new Error("identity lookup");
      const session = await signSession(
        env.TURN_SESSION_SECRET,
        `github:${user.id}`,
        Math.floor(Date.now() / 1000) + 86400,
      );
      return redirect(`${ORIGIN}/w/`, [
        setCookie(STATE, "", 0),
        setCookie(VERIFIER, "", 0),
        setCookie(SESSION, session, 86400),
      ]);
    } catch {
      return json({ error: "Sign-in failed; please try again" }, 502);
    }
  }
  if (path !== "/api/turn/credentials" && path !== "/api/turn/logout")
    return json({ error: "Not found" }, 404);
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (req.headers.get("origin") !== ORIGIN) return json({ error: "Forbidden" }, 403);
  if (path === "/api/turn/logout") return redirect(`${ORIGIN}/w/`, [setCookie(SESSION, "", 0)]);
  const subject = await verifySession(env.TURN_SESSION_SECRET, cookie(req, SESSION));
  if (!subject) return json({ error: "Sign in to use hosted TURN" }, 401);
  if (!(await env.TURN_RATE_LIMITER.limit({ key: subject })).success) {
    return json({ error: "Too many credential requests" }, 429);
  }
  try {
    const upstream = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: TTL }),
        signal: AbortSignal.timeout(5000),
      },
    );
    const body = (await upstream.json()) as { iceServers?: unknown[] };
    if (!upstream.ok || !Array.isArray(body.iceServers) || !body.iceServers.length)
      throw new Error("TURN provider");
    return json({ iceServers: body.iceServers, expiresAt: Date.now() + TTL * 1000 });
  } catch {
    return json({ error: "TURN service temporarily unavailable" }, 502);
  }
}
