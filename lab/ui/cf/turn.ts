// Hosted TURN is separate from room authorization: signing in grants relay
// capacity, never access to a room or its end-to-end encryption keys.
//
// Identity is the existing Google-backed Better Auth account session (the same
// one /webhooks/ and remote MCP use); this module adds no login flow, cookie
// or signing secret of its own.
import type { AuthEnv } from "./auth";
import { sessionUser } from "./mcpAuth";

export interface TurnEnv extends AuthEnv {
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  TURN_RATE_LIMITER?: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
}

/** Resolves the signed-in account for a request, or null. */
export type SessionLookup = (req: Request, env: TurnEnv) => Promise<{ id: string } | null>;

const ORIGIN = "https://agent-yes.com";
const TTL = 3600;

type ConfiguredTurnEnv = TurnEnv & Required<Omit<TurnEnv, keyof AuthEnv>>;

/** True only when the TURN key, its token and the rate-limit binding are all present. */
export function hostedTurnConfigured(env: TurnEnv): env is ConfiguredTurnEnv {
  return !!(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN && env.TURN_RATE_LIMITER);
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

async function accountId(
  req: Request,
  env: TurnEnv,
  lookup: SessionLookup,
): Promise<string | null> {
  try {
    const user = await lookup(req, env);
    return typeof user?.id === "string" && user.id ? user.id : null;
  } catch {
    return null;
  }
}

export async function turnRoute(
  req: Request,
  env: TurnEnv,
  lookup: SessionLookup = sessionUser,
): Promise<Response> {
  const url = new URL(req.url);
  // Hosted TURN belongs exclusively to the production console origin.
  if (url.origin !== ORIGIN || (req.headers.get("host") ?? url.host) !== url.host)
    return json({ error: "Not found" }, 404);
  const path = url.pathname;
  const configured = hostedTurnConfigured(env);
  // Cheap, unauthenticated probe the console uses to decide whether to offer
  // sign-in at all. It reports one boolean for the whole feature (never which
  // piece of configuration is missing) plus whether the caller's own account
  // session is valid, so signed-out browsers skip the credential request.
  if (path === "/api/turn/status") {
    if (req.method !== "GET") return json({ error: "Use GET" }, 405);
    const signedIn = configured && !!(await accountId(req, env, lookup));
    return json({ configured, signedIn });
  }
  if (path !== "/api/turn/credentials") return json({ error: "Not found" }, 404);
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (!configured) return json({ error: "Hosted TURN is not configured" }, 503);
  if (req.headers.get("origin") !== ORIGIN) return json({ error: "Forbidden" }, 403);
  const subject = await accountId(req, env, lookup);
  if (!subject) return json({ error: "Sign in to use hosted TURN" }, 401);
  if (!(await env.TURN_RATE_LIMITER.limit({ key: `user:${subject}` })).success) {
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
