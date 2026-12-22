import { clientKey, sha256b64url } from "./mcpAuth";
import type { Env } from "./worker";

const hour = 3600000;
const maxBytes = 16384;
type Bucket = { count: number; windowStart: number };
const local = new Map<string, Bucket>();

async function hit(req: Request, db: Env["AUTH_DB"]): Promise<Bucket> {
  const key = "feedback:" + (await sha256b64url(clientKey(req)));
  const now = Date.now();
  if (db) {
    try {
      await db
        .prepare("DELETE FROM mcp_rate_limit WHERE windowStart < ?")
        .bind(now - hour)
        .all();
      const result = await db
        .prepare(
          `INSERT INTO mcp_rate_limit (key,count,windowStart) VALUES (?,1,?)
         ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count,windowStart`,
        )
        .bind(key, now)
        .all<Bucket>();
      return result.results[0]!;
    } catch (error) {
      if (!/no such table: (?:main\.)?mcp_rate_limit/i.test(String(error))) throw error;
    }
  }
  // Entries are inserted in window order, so stop at the first live one.
  for (const [id, bucket] of local) {
    if (bucket.windowStart > now - hour) break;
    local.delete(id);
  }
  const bucket = local.get(key) ?? { count: 0, windowStart: now };
  bucket.count++;
  local.set(key, bucket);
  return bucket;
}

function fail(status: number, error: string, headers?: Record<string, string>) {
  return Response.json(
    { ok: false, error },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

async function readBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    if (size + value.length > maxBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
}

function metadata(value: unknown, max: number) {
  if (value === undefined) return "";
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "").trim();
  return [...clean].length <= max ? clean : null;
}

export async function feedback(req: Request, env: Env) {
  if (req.method !== "POST") return fail(405, "Method not allowed", { Allow: "POST" });
  const token = env.SLACK_FEEDBACK_BOT_TOKEN;
  const channel = env.SLACK_FEEDBACK_CHANNEL;
  if (!token || !channel) return fail(503, "Feedback endpoint is not configured");
  try {
    const bucket = await hit(req, env.AUTH_DB);
    if (bucket.count > 10)
      return fail(429, "Too many requests", {
        "Retry-After": String(
          Math.max(1, Math.ceil((bucket.windowStart + hour - Date.now()) / 1000)),
        ),
      });
  } catch {
    return fail(503, "Feedback temporarily unavailable");
  }
  const type = req.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json" && type !== "text/plain")
    return fail(415, "Unsupported media type");
  if (Number(req.headers.get("Content-Length")) > maxBytes) return fail(413, "Body too large");
  let data: Record<string, unknown>;
  try {
    const body = await readBody(req);
    if (body === null) return fail(413, "Body too large");
    data = type === "text/plain" ? { message: body } : JSON.parse(body);
  } catch {
    return fail(400, "Invalid request body");
  }
  if (typeof data?.message !== "string" || !data.message.trim())
    return fail(400, "Message required");
  const message = data.message.trim();
  if ([...message].length > 4000) return fail(413, "Message too long");
  const category = data.category;
  if (
    category !== undefined &&
    (typeof category !== "string" || !["bug", "feature", "praise", "other"].includes(category))
  )
    return fail(400, "Invalid category");
  const version = metadata(data.version, 64);
  const os = metadata(data.os, 32);
  if (version === null || os === null) return fail(400, "Invalid metadata");
  const header = ["Anonymous feedback", category, version, os].filter(Boolean).join(" · ");
  const text = (header + "\n" + message)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  try {
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel,
        text,
        mrkdwn: false,
        parse: "none",
        unfurl_links: false,
        unfurl_media: false,
      }),
    });
    if (response.ok && ((await response.json()) as { ok?: unknown }).ok === true)
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    // Keep transport errors and upstream responses private.
  }
  return fail(502, "Feedback delivery failed");
}
