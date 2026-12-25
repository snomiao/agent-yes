import { isClassic, matches, type Filter, type HookEvent } from "gh-live/events";

export type WebhookKind = "github" | "custom";

export type CustomEvent = {
  kind: "custom";
  action: string;
  repo: string;
  private: true;
  sender: string;
  name: string;
  body: string;
};

export type WebhookEvent = HookEvent | CustomEvent;

export type StreamFilter = Filter & {
  notSenders?: string[];
  skipBots?: boolean;
};

export interface WebhookQuotaConfig {
  maxEndpoints: number;
  maxTokens: number;
  maxEventsPerDay: number;
  retentionDays: number;
  replayLimit: number;
  maxSocketsPerEndpoint: number;
  maxPendingSocketsPerEndpoint: number;
  rotationGraceSeconds: number;
}

export interface WebhookConfigEnv {
  WEBHOOK_MAX_ENDPOINTS?: string;
  WEBHOOK_MAX_TOKENS?: string;
  WEBHOOK_MAX_EVENTS_PER_DAY?: string;
  WEBHOOK_RETENTION_DAYS?: string;
  WEBHOOK_REPLAY_LIMIT?: string;
  WEBHOOK_MAX_SOCKETS_PER_ENDPOINT?: string;
  WEBHOOK_MAX_PENDING_SOCKETS_PER_ENDPOINT?: string;
  WEBHOOK_ROTATION_GRACE_SECONDS?: string;
}

const positiveInt = (value: string | undefined, fallback: number, max: number) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
};

/** Free-experiment limits. Every value is overridable without a schema change. */
export function webhookQuotas(env: WebhookConfigEnv): WebhookQuotaConfig {
  return {
    maxEndpoints: positiveInt(env.WEBHOOK_MAX_ENDPOINTS, 5, 1_000),
    maxTokens: positiveInt(env.WEBHOOK_MAX_TOKENS, 20, 1_000),
    maxEventsPerDay: positiveInt(env.WEBHOOK_MAX_EVENTS_PER_DAY, 1_000, 10_000_000),
    retentionDays: positiveInt(env.WEBHOOK_RETENTION_DAYS, 7, 365),
    replayLimit: positiveInt(env.WEBHOOK_REPLAY_LIMIT, 500, 5_000),
    maxSocketsPerEndpoint: positiveInt(env.WEBHOOK_MAX_SOCKETS_PER_ENDPOINT, 10, 1_000),
    maxPendingSocketsPerEndpoint: positiveInt(
      env.WEBHOOK_MAX_PENDING_SOCKETS_PER_ENDPOINT,
      20,
      1_000,
    ),
    rotationGraceSeconds: positiveInt(env.WEBHOOK_ROTATION_GRACE_SECONDS, 600, 86_400),
  };
}

/**
 * Hub `/_revoke` header naming the revoked token by its hash: only the sockets that
 * token authenticated close. Without it every socket of the endpoint closes.
 */
export const REVOKED_TOKEN_HEADER = "x-agent-yes-revoked-token";

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return base64url(digest);
}

export async function deriveEndpointSecret(
  master: string,
  endpointId: string,
  salt: string,
): Promise<string> {
  if (master.length < 32) throw new Error("Webhook signing is not configured");
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(master),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`agent-yes/webhook/v1/${endpointId}/${salt}`),
    ),
  );
  return `whsec_${base64url(mac)}`;
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function cleanStringList(value: unknown, limit = 50): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => item.slice(0, 200)),
    ),
  ].slice(0, limit);
  return result.length ? result : undefined;
}

/** Explicit validation for stored endpoint filters: reject instead of silently truncating. */
export function filterListError(value: unknown, limit = 50): string | undefined {
  if (value === undefined || value === null || typeof value !== "object") return undefined;
  for (const key of ["repos", "kinds", "actions", "notSenders"] as const) {
    const list = (value as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    const items = new Set(
      list
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    );
    if (items.size > limit) return `filters.${key} accepts at most ${limit} entries`;
    for (const item of items)
      if (item.length > 200) return `filters.${key} entries must be at most 200 characters`;
  }
  return undefined;
}

export function cleanFilter(value: unknown): StreamFilter {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    repos: cleanStringList(input.repos),
    kinds: cleanStringList(input.kinds),
    actions: cleanStringList(input.actions),
    notSenders: cleanStringList(input.notSenders),
    skipBots: input.skipBots === true,
  };
}

/** gh-live visibility plus optional server-side filters used by ay subscribers. */
export function streamEventVisible(
  all: boolean,
  filter: StreamFilter,
  event: WebhookEvent,
): boolean {
  if (!all && (event.kind === "custom" || !isClassic(event))) return false;
  const hasGhLiveFilter = Boolean(
    filter.repos?.length || filter.kinds?.length || filter.actions?.length,
  );
  if (hasGhLiveFilter && !matches(filter, event as HookEvent)) return false;
  const sender = event.sender.toLowerCase();
  if (filter.notSenders?.some((candidate) => candidate.toLowerCase() === sender)) return false;
  if (filter.skipBots && sender.endsWith("[bot]")) return false;
  return true;
}

/** GitHub Actions emits both check_suite and workflow_run; keep the richer workflow_run. */
export function isDuplicateActionsCheck(event: string | null, payload: any): boolean {
  if (event !== "check_suite" || payload?.action !== "completed") return false;
  const app = payload?.check_suite?.app;
  return app?.slug === "github-actions" || app?.name === "GitHub Actions";
}

export function customEvent(
  body: string,
  headers: Headers,
  endpoint: { name: string; repo: string | null },
): CustomEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  const object = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const headerAction = headers.get("x-agent-yes-event");
  const action = String(
    headerAction || (typeof object.action === "string" ? object.action : "") || "received",
  )
    .trim()
    .slice(0, 100);
  return {
    kind: "custom",
    action: action || "received",
    repo: endpoint.repo ?? "",
    private: true,
    sender: (headers.get("x-agent-yes-sender") ?? "").slice(0, 300),
    name: endpoint.name.slice(0, 300),
    // Custom payloads are the source of truth (deploy hooks, forms, payments),
    // not merely a display excerpt. The delivery handler already enforces the
    // 1 MiB request cap; retaining it here lets a routed agent fetch the full
    // body from its durable local spool while the wake pointer stays tiny.
    body,
  };
}

export function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}
