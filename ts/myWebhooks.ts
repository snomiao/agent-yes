import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import yargs from "yargs";
import { cmdMyAccount, printMyHelp, requireAccountToken } from "./myAccount.ts";
import {
  WebhookRouteStore,
  type WebhookRouteBatch,
  acquireWebhookRouteLock,
  assertWebhookRouteId,
  webhookPointer,
  webhookRouteDir,
  webhookRouteId,
  type WebhookEventValue,
  type WebhookRouteConfig,
  type WebhookRouteFilters,
} from "./webhookRouteStore.ts";
import { stopOutput } from "./exitAfterOutput.ts";
import { ownFetch, ownSocket } from "./ownFetch.ts";

export type Endpoint = {
  id: string;
  kind: "github" | "custom";
  name: string;
  repo: string | null;
  filters: WebhookRouteFilters;
  baseUrl: string;
  url: string;
  streamUrl: string;
  eventsToday: number;
  retentionDays: number;
  createdAt: number;
  updatedAt: number;
};

type EndpointList = {
  accountId?: string;
  endpoints: Endpoint[];
  usage: {
    endpoints: number;
    eventsToday: number;
    limits: { maxEndpoints: number; maxEventsPerDay: number; retentionDays: number };
  };
  experimental: boolean;
  billing: boolean;
};

type AgentRecord = {
  pid: number;
  agent_id?: string | null;
  cwd: string;
  status: string;
  started_at: number;
};

type CommonOpts = {
  all: boolean;
  active: boolean;
  cwdScope: string | null;
  latest: boolean;
  json: boolean;
};

export interface MyWebhooksDeps {
  send: (args: string[]) => Promise<number>;
  restart: (args: string[]) => Promise<number>;
  listRecords: (keyword: string | undefined, opts: CommonOpts) => Promise<AgentRecord[]>;
  fetch?: typeof ownFetch;
  webSocket?: (url: string) => WebSocket;
  sleep?: (ms: number) => Promise<unknown>;
  /** Stream handshake deadline (until `hello`) and heartbeat period; tests shorten them. */
  handshakeMs?: number;
  heartbeatMs?: number;
}

type StreamFilters = WebhookRouteFilters & { all: true };

const SEND_EXIT_QUEUED = 4;

/** Commit a delivered batch; a failed, unparked send is abandoned so it retries promptly. */
export async function settleSend(
  store: WebhookRouteStore,
  batch: WebhookRouteBatch,
  code: number,
  retentionDays: number,
): Promise<void> {
  if (await store.commitReceipt(batch)) {
    await store.pruneDelivered(retentionDays);
  } else if (code !== 0 && code !== SEND_EXIT_QUEUED) {
    await store.abandonDelivery(batch);
  }
}

/** Run one delivery pass, tracked for shutdown; a failure is logged, never an unhandled rejection. */
export function trackDelivery(
  active: Set<Promise<void>>,
  deliver: () => Promise<void>,
  log: (message: string) => void,
): Promise<void> {
  const run: Promise<void> = deliver()
    .catch((error) => {
      log(error instanceof Error ? error.message : String(error));
    })
    .finally(() => active.delete(run));
  active.add(run);
  return run;
}

class WebhookApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

class WebhookApi {
  readonly origin: string;
  private readonly requestFetch: typeof ownFetch;

  constructor(
    readonly token: string,
    origin: string,
    fetchImpl: typeof ownFetch = ownFetch,
  ) {
    this.origin = origin.replace(/\/+$/u, "");
    this.requestFetch = fetchImpl;
  }

  async request<T>(pathSuffix = "", init: RequestInit = {}): Promise<T> {
    const response = await this.requestFetch(`${this.origin}/api/webhooks${pathSuffix}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      const detail =
        body && typeof body === "object" && "error" in body
          ? String((body as { error: unknown }).error)
          : `request failed (${response.status})`;
      throw new WebhookApiError(detail, response.status, body);
    }
    return body as T;
  }

  list(): Promise<EndpointList> {
    return this.request<EndpointList>();
  }
}

/** The effective account token (AGENT_YES_TOKEN, else `ay my login`'s file) and its bound origin. */
async function api(deps: MyWebhooksDeps): Promise<WebhookApi> {
  const { token, origin } = await requireAccountToken("ay my webhooks");
  return new WebhookApi(token, origin, deps.fetch);
}

function splitList(values: unknown): string[] | undefined {
  const raw = Array.isArray(values) ? values : values == null ? [] : [values];
  const result = [
    ...new Set(
      raw
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  return result.length ? result : undefined;
}

function filtersFrom(argv: Record<string, unknown>): WebhookRouteFilters {
  return {
    repos: splitList(argv.repo ?? argv.repos),
    kinds: splitList(argv.kind ?? argv.kinds),
    actions: splitList(argv.action ?? argv.actions),
    notSenders: splitList(argv.notSender ?? argv.notSenders),
    skipBots: argv.skipBots === true || undefined,
  };
}

function addEventFilterOptions(y: ReturnType<typeof yargs>) {
  return y
    .option("kind", {
      type: "array",
      string: true,
      description: "Event kind (repeat or comma-separate)",
    })
    .option("action", {
      type: "array",
      string: true,
      description: "Event action (repeat or comma-separate)",
    });
}

function addFilterOptions(y: ReturnType<typeof yargs>) {
  return addEventFilterOptions(y)
    .option("repo", {
      type: "array",
      string: true,
      description: "Repository owner/name (repeat or comma-separate)",
    })
    .option("not-sender", {
      type: "array",
      string: true,
      description: "Ignore an exact sender login (repeat or comma-separate)",
    })
    .option("skip-bots", {
      type: "boolean",
      default: false,
      description: "Ignore sender logins ending in [bot]",
    });
}

function endpointFiltersFrom(argv: Record<string, unknown>): WebhookRouteFilters {
  const filters = filtersFrom(argv);
  return { kinds: filters.kinds, actions: filters.actions };
}

function parser(rest: string[], usage: string) {
  return yargs(rest)
    .scriptName("ay my webhooks")
    .usage(usage)
    .parserConfiguration({ "boolean-negation": false })
    .strictOptions()
    .help(false)
    .version(false)
    .exitProcess(false);
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function printWebhooksHelp(): void {
  process.stdout.write(
    `ay my webhooks (Experimental; free during the experiment)\n\n` +
      `  ay my webhooks [ls]\n` +
      `  ay my webhooks new github|custom [--repo owner/name] [--name NAME]\n` +
      `  ay my webhooks show <id>\n` +
      `  ay my webhooks edit <id> [--name NAME] [--repo owner/name] [filters]\n` +
      `  ay my webhooks rotate <id>\n` +
      `  ay my webhooks rm <id>\n` +
      `  ay my webhooks subscribe <id|github|custom> [filters] [--since N] [--once] [--json]\n` +
      `  ay my webhooks route <id|github|custom> [filters] --to <cwd|lane> [--wake]\n` +
      `  ay my webhooks inbox <route> [--since N] [--json]\n` +
      `  ay my webhooks show-event <route> <seq>\n` +
      `  ay my webhooks test <id>\n` +
      `  ay my webhooks log <id> [--since N] [--before N] [--limit N]\n\n` +
      `Create a one-time CLI token at https://agent-yes.com/webhooks/, then run ` +
      `ay my login (AGENT_YES_TOKEN remains an override).\n`,
  );
}

export async function cmdMy(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const noun = rest[0];
  if (!noun || noun === "help" || noun === "-h" || noun === "--help") {
    printMyHelp();
    return 0;
  }
  if (noun === "login" || noun === "logout" || noun === "auth")
    return cmdMyAccount(noun, rest.slice(1), { fetch: deps.fetch });
  if (noun !== "webhooks" && noun !== "webhook")
    throw new Error(
      `ay my: unknown account command "${noun}" (available: login, logout, auth, webhooks)`,
    );
  return cmdWebhooks(rest.slice(1), deps);
}

async function cmdWebhooks(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const command = rest[0] ?? "ls";
  const tail = rest.slice(1);
  if (command === "help" || command === "-h" || command === "--help") {
    printWebhooksHelp();
    return 0;
  }
  switch (command) {
    case "ls":
    case "list":
      return listEndpoints(tail, deps);
    case "new":
      return newEndpoint(tail, deps);
    case "show":
      return showEndpoint(tail, deps);
    case "rm":
    case "remove":
    case "delete":
      return removeEndpoint(tail, deps);
    case "rotate":
      return rotateEndpoint(tail, deps);
    case "edit":
      return editEndpoint(tail, deps);
    case "subscribe":
      return subscribe(tail, deps);
    case "test":
      return testEndpoint(tail, deps);
    case "log":
      return endpointLog(tail, deps);
    case "route":
      return routeEvents(tail, deps);
    case "inbox":
      return routeInbox(tail);
    case "show-event":
      return routeShowEvent(tail);
    default:
      // Bare `ay my webhooks` reaches ls; a misspelled command must never do so.
      throw new Error(`ay my webhooks: unknown command "${command}"`);
  }
}

async function listEndpoints(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks [ls] [--json]")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const client = await api(deps);
  const result = await client.list();
  if (argv.json) printJson(result);
  else {
    const limits = result.usage.limits;
    process.stdout.write(
      `Webhooks · Experimental · free during the experiment\n` +
        `${result.usage.endpoints}/${limits.maxEndpoints} endpoints · ` +
        `${result.usage.eventsToday}/${limits.maxEventsPerDay} events today · ` +
        `${limits.retentionDays} day retention\n`,
    );
    if (!result.endpoints.length) process.stdout.write("No webhook endpoints.\n");
    for (const endpoint of result.endpoints) {
      process.stdout.write(
        `${endpoint.id}  ${endpoint.kind.padEnd(6)}  ${endpoint.name}` +
          `${endpoint.repo ? `  ${endpoint.repo}` : ""}  ${endpoint.eventsToday} today\n` +
          `  ${endpoint.url}\n`,
      );
    }
  }
  return 0;
}

async function newEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const y = addEventFilterOptions(
    parser(rest, "Usage: ay my webhooks new <github|custom> [--name NAME] [--repo owner/name]"),
  )
    .option("name", { type: "string" })
    .option("repo", { type: "string" })
    .option("json", { type: "boolean", default: false });
  const argv = await y.parseAsync();
  const kind = String(argv._[0] ?? "");
  if (kind !== "github" && kind !== "custom")
    throw new Error("usage: ay my webhooks new <github|custom>");
  const client = await api(deps);
  const result = await client.request<Endpoint & { secret: string; secretShownOnce: true }>("", {
    method: "POST",
    body: JSON.stringify({
      kind,
      name: argv.name,
      repo: argv.repo?.trim() || null,
      filters: endpointFiltersFrom(argv as Record<string, unknown>),
    }),
  });
  if (argv.json) printJson(result);
  else {
    process.stdout.write(
      `created ${result.id} (${result.kind})\n` +
        `URL:    ${result.url}\n` +
        `secret: ${result.secret}\n` +
        `Copy the secret now; it is shown once.\n`,
    );
    if (result.kind === "custom")
      process.stdout.write(
        `Sign the exact request body with HMAC-SHA256 and send ` +
          `X-Signature-256: sha256=<64 lowercase hex>.\n`,
      );
    if (
      result.filters.repos?.length ||
      result.filters.kinds?.length ||
      result.filters.actions?.length
    )
      process.stdout.write(
        `Filters apply before storage; filtered deliveries cannot be replayed after an edit.\n`,
      );
  }
  return 0;
}

async function showEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks show <id>")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  const client = await api(deps);
  const result = await client.request<Endpoint>(`/${encodeURIComponent(id)}`);
  if (argv.json) printJson(result);
  else printJson(result);
  return 0;
}

async function removeEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks rm <id>").parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  const client = await api(deps);
  await client.request(`/${encodeURIComponent(id)}`, { method: "DELETE" });
  process.stdout.write(`deleted ${id}\n`);
  return 0;
}

async function rotateEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks rotate <id>")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  const client = await api(deps);
  const result = await client.request<{
    id: string;
    secret: string;
    previousSecretValidUntil: number;
  }>(`/${encodeURIComponent(id)}/rotate`, { method: "POST", body: "{}" });
  if (argv.json) printJson(result);
  else
    process.stdout.write(
      `rotated ${id}\nsecret: ${result.secret}\n` +
        `The previous secret remains valid until ${new Date(result.previousSecretValidUntil).toISOString()}.\n`,
    );
  return 0;
}

async function editEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const y = addEventFilterOptions(parser(rest, "Usage: ay my webhooks edit <id> [options]"))
    .option("name", { type: "string" })
    .option("repo", { type: "string" })
    .option("clear-repo", { type: "boolean", default: false })
    .option("json", { type: "boolean", default: false });
  const argv = await y.parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  const body: Record<string, unknown> = {};
  if (argv.name !== undefined) body.name = argv.name;
  if (argv.clearRepo) body.repo = null;
  else if (argv.repo !== undefined) body.repo = argv.repo.trim() || null;
  const hasFilters = [argv.kind, argv.action].some((value) => value !== undefined);
  if (hasFilters) body.filters = endpointFiltersFrom(argv as Record<string, unknown>);
  if (!Object.keys(body).length) throw new Error("ay my webhooks edit: no changes specified");
  const client = await api(deps);
  const result = await client.request(`/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  if (argv.json) printJson(result);
  else process.stdout.write(`updated ${id}\n`);
  return 0;
}

async function testEndpoint(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks test <id>")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  const client = await api(deps);
  const result = await client.request(`/${encodeURIComponent(id)}/test`, {
    method: "POST",
    body: "{}",
  });
  if (argv.json) printJson(result);
  else process.stdout.write(`test event stored for ${id}\n`);
  return 0;
}

async function endpointLog(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const argv = await parser(
    rest,
    "Usage: ay my webhooks log <id> [--since N] [--before N] [--limit N]",
  )
    .option("since", { type: "number", default: 0 })
    .option("before", { type: "number" })
    .option("limit", { type: "number", default: 50 })
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const id = requiredPosition(argv._[0], "webhook id");
  for (const [name, value, min] of [
    ["limit", argv.limit, 1],
    ["since", argv.since, 0],
    ["before", argv.before, 1],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min))
      throw new Error(`ay my webhooks log: --${name} must be an integer >= ${min}`);
  }
  const query = new URLSearchParams({ since: String(argv.since), limit: String(argv.limit) });
  if (argv.before !== undefined) query.set("before", String(argv.before));
  const client = await api(deps);
  const result = await client.request<{
    events: Array<{ seq: number; receivedAt: number; delivery: string; event: WebhookEventValue }>;
    first: number;
    last: number;
    pageFirst?: number;
    truncated?: boolean;
  }>(`/${encodeURIComponent(id)}/log?${query}`);
  if (argv.json) printJson(result);
  else if (!result.events.length) process.stdout.write("No deliveries.\n");
  else
    for (const row of result.events)
      process.stdout.write(
        `${row.seq}  ${new Date(row.receivedAt).toISOString()}  ${JSON.stringify(row.event)}\n`,
      );
  if (!argv.json && result.truncated && result.pageFirst)
    process.stderr.write(
      `more older deliveries exist; continue with: --before ${result.pageFirst}\n`,
    );
  return 0;
}

async function resolveEndpoints(
  client: WebhookApi,
  selector: string,
  options: { allowEmpty?: boolean } = {},
): Promise<{ endpoints: Endpoint[]; accountId?: string }> {
  const { endpoints, accountId } = await client.list();
  const matches = endpoints.filter(
    (endpoint) => endpoint.id === selector || endpoint.kind === selector,
  );
  if (!matches.length && !options.allowEmpty)
    throw new Error(`no owned webhook endpoint matched "${selector}"`);
  return { endpoints: matches, accountId };
}

async function subscribe(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const y = addFilterOptions(
    parser(
      rest,
      "Usage: ay my webhooks subscribe <id|github|custom> [filters] [--since N] [--once] [--json]",
    ),
  )
    .option("since", { type: "number", default: 0 })
    .option("once", { type: "boolean", default: false })
    .option("json", { type: "boolean", default: false });
  const argv = await y.parseAsync();
  const selector = requiredPosition(argv._[0], "webhook id or kind");
  const client = await api(deps);
  const { endpoints } = await resolveEndpoints(client, selector);
  const abort = new AbortController();
  let seen = false;
  const tasks = endpoints.map((endpoint) =>
    superviseStream({
      endpoint,
      token: client.token,
      since: Math.max(0, Math.floor(argv.since)),
      filters: { all: true, ...filtersFrom(argv as Record<string, unknown>) },
      deps,
      signal: abort.signal,
      onEvent: async (seq, event) => {
        // Queued callbacks outlive the abort; --once must print exactly one record.
        if (argv.once) {
          if (seen) return;
          seen = true;
        }
        await writeSubscribeRow(endpoint.id, seq, event, argv.json);
        if (argv.once) abort.abort();
      },
      onCursor: async () => {},
      onGap: (from, to) =>
        process.stderr.write(
          `warning: endpoint ${endpoint.id} dropped events ${from}–${to} before this subscriber read them\n`,
        ),
    }),
  );
  try {
    await Promise.all(tasks);
  } finally {
    // A terminal failure on one stream must not leave its siblings running.
    abort.abort();
    await Promise.allSettled(tasks);
  }
  return 0;
}

async function routeEvents(rest: string[], deps: MyWebhooksDeps): Promise<number> {
  const y = addFilterOptions(
    parser(
      rest,
      "Usage: ay my webhooks route <id|github|custom> [filters] --to <cwd|lane> [--wake]",
    ),
  )
    .option("to", { type: "string", demandOption: true })
    .option("wake", { type: "boolean", default: false });
  const argv = await y.parseAsync();
  const selector = requiredPosition(argv._[0], "webhook id or kind");
  const rawTarget = argv.to.trim();
  if (!rawTarget) throw new Error("ay my webhooks route: --to cannot be empty");
  // Path selectors are resolved up front so the durable route identity (and the
  // persisted target) never depends on the directory the command was run from.
  const target = canonicalRouteTarget(rawTarget);
  const client = await api(deps);
  const resolved = await resolveEndpoints(client, selector, { allowEmpty: true });
  const { endpoints, accountId } = resolved;
  const config: WebhookRouteConfig = {
    selector,
    target,
    wake: argv.wake,
    apiUrl: client.origin,
    accountId,
    filters: filtersFrom(argv as Record<string, unknown>),
  };
  const routeId = webhookRouteId(config);
  if (!endpoints.length) {
    // Every matching endpoint is gone. That is only fine when this account's own
    // spool still holds undelivered events to drain; otherwise it is a user error.
    const backlog = accountId ? await pendingBacklog(routeId) : false;
    if (!backlog) throw new Error(`no owned webhook endpoint matched "${selector}"`);
  }
  // Take the exclusive lock before reading any mutable spool state.
  const release = await acquireWebhookRouteLock(routeId);
  let store: WebhookRouteStore;
  try {
    store = await WebhookRouteStore.open(routeId, { repair: true });
    await store.writeMeta(
      config,
      endpoints.map((endpoint) => endpoint.id),
    );
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  process.stdout.write(
    `route ${routeId}: ${selector} -> ${target}${argv.wake ? " (wake enabled)" : ""}\n` +
      `spool: ${path.join(store.dir, "events.jsonl")}\n`,
  );

  const abort = new AbortController();
  const stop = () => {
    stopOutput();
    abort.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const serial = new Serial();
  let delivering = false;
  const retentionDays =
    Number(process.env.AGENT_YES_WEBHOOK_RETENTION_DAYS) ||
    (endpoints.length ? Math.min(...endpoints.map((endpoint) => endpoint.retentionDays)) : 7);

  const deliver = async () => {
    if (delivering || abort.signal.aborted) return;
    delivering = true;
    try {
      const prepared = await serial.run(() => store.prepareDelivery(target));
      if (!prepared.batch || !prepared.send) {
        await serial.run(async () => {
          await store.pruneDelivered(retentionDays);
        });
        return;
      }
      const batch = prepared.batch;
      let agent: AgentRecord;
      try {
        agent = await ensureRouteTarget(target, argv.wake, deps, abort.signal);
      } catch (error) {
        await serial.run(() => store.abandonDelivery(batch));
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return;
      }
      const pointer = webhookPointer(routeId, batch, store.events());
      const receipt = store.receiptRef(batch);
      let code: number;
      try {
        await serial.run(() => store.markDispatched(batch));
        code = await deps.send([
          agent.agent_id || String(agent.pid),
          pointer,
          "--force",
          "--raw",
          "--latest",
          "--route-receipt",
          `${receipt.routeId}:${receipt.batchId}`,
        ]);
      } catch (error) {
        process.stderr.write(
          `route ${routeId}: delivery attempt failed; the spool is intact (${error instanceof Error ? error.message : String(error)})\n`,
        );
        // A thrown send never parked anything: keep the batch only if its receipt
        // proves delivery, otherwise retry promptly instead of waiting out the park window.
        await serial.run(async () => {
          if (!(await store.commitReceipt(batch))) await store.abandonDelivery(batch);
        });
        return;
      }
      await serial.run(() => settleSend(store, batch, code, retentionDays));
    } finally {
      delivering = false;
    }
  };

  // Track in-flight deliveries so shutdown can drain them before the lock is released.
  const active = new Set<Promise<void>>();
  const kick = () => {
    trackDelivery(active, deliver, (message) =>
      process.stderr.write(`route ${routeId}: delivery failed, will retry (${message})\n`),
    );
  };
  const timer = setInterval(kick, 1_000);
  const tasks = endpoints.map((endpoint) =>
    superviseStream({
      endpoint,
      token: client.token,
      since: store.fetched(endpoint.id),
      filters: { all: true, ...config.filters },
      deps,
      signal: abort.signal,
      onEvent: async (serverSeq, event) => {
        const result = await serial.run(() => store.spool(endpoint.id, serverSeq, event));
        if (result.added) {
          process.stdout.write(
            `route ${routeId}: spooled ${endpoint.id}:${serverSeq} as ${result.row.seq}\n`,
          );
          kick();
        }
      },
      onCursor: (serverSeq) => serial.run(() => store.advanceFetched(endpoint.id, serverSeq)),
      onReset: () => serial.run(() => store.resetFetched(endpoint.id)),
      onGap: (from, to) =>
        process.stderr.write(
          `warning: route ${routeId} could not recover endpoint ${endpoint.id} events ${from}–${to}; server retention elapsed\n`,
        ),
    }),
  );
  kick();
  try {
    await Promise.all(tasks);
    // Every stream ended on its own (e.g. the last endpoint was deleted): keep
    // delivering what is already spooled until it is settled or the user stops us.
    const wait = deps.sleep ?? ((ms: number) => sleep(ms));
    while (!abort.signal.aborted) {
      await Promise.allSettled(active);
      if (!store.pending().length && !store.inFlight()) break;
      kick();
      await Promise.allSettled(active);
      if (!store.pending().length && !store.inFlight()) break;
      await wait(250);
    }
  } finally {
    clearInterval(timer);
    abort.abort();
    // Let every stream task (and its queued frame callbacks) settle first, then
    // never release the consumer lock while a delivery can still rewrite state.json.
    await Promise.allSettled(tasks);
    await Promise.allSettled(active);
    await serial.run(async () => undefined).catch(() => undefined);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await release();
  }
  return 0;
}

/** Write to a stream, waiting for `drain` whenever its buffer is full (pipes, `| head`). */
export async function writeStdout(
  chunk: string,
  stream: Pick<NodeJS.WriteStream, "write" | "once"> = process.stdout,
): Promise<void> {
  if (!stream.write(chunk)) await once(stream as NodeJS.EventEmitter, "drain");
}

/** One `subscribe` output row, waiting for `drain` like the other stdout writers. */
export async function writeSubscribeRow(
  endpointId: string,
  seq: number,
  event: { kind: string; action: string; repo?: string | null },
  json: boolean,
  stream?: Pick<NodeJS.WriteStream, "write" | "once">,
): Promise<void> {
  const row = { endpointId, seq, event };
  await writeStdout(
    json
      ? JSON.stringify(row) + "\n"
      : `${endpointId} ${seq} ${event.kind}.${event.action} ${event.repo ?? ""}\n`,
    stream,
  );
}

/** Whether a route's existing spool (never created here) still has undelivered work. */
async function pendingBacklog(routeId: string): Promise<boolean> {
  if (!existsSync(webhookRouteDir(routeId))) return false;
  const store = await WebhookRouteStore.open(routeId);
  return store.pending().length > 0 || store.inFlight() !== undefined;
}

async function routeInbox(rest: string[]): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks inbox <route> [--since N] [--json]")
    .option("since", { type: "number", default: 0 })
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const routeId = requiredPosition(argv._[0], "route id");
  assertWebhookRouteId(routeId);
  const store = await WebhookRouteStore.open(routeId);
  const rows = store.events().filter((row) => row.seq > Math.max(0, Math.floor(argv.since)));
  for (const indexed of rows) {
    // One payload in memory at a time, read from the spool on demand.
    const row = await store.event(indexed.seq);
    if (!row) continue;
    if (argv.json) await writeStdout(JSON.stringify(row) + "\n");
    else
      await writeStdout(
        `${row.seq}  ${row.endpointId}:${row.serverSeq}  ` +
          `${row.event.kind}.${row.event.action} ${row.event.repo ?? ""}\n` +
          `${JSON.stringify(row.event, null, 2)}\n`,
      );
  }
  return 0;
}

async function routeShowEvent(rest: string[]): Promise<number> {
  const argv = await parser(rest, "Usage: ay my webhooks show-event <route> <seq>")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const routeId = requiredPosition(argv._[0], "route id");
  assertWebhookRouteId(routeId);
  const seq = Number(argv._[1]);
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error("show-event requires a positive seq");
  const store = await WebhookRouteStore.open(routeId);
  const row = await store.event(seq);
  if (!row) throw new Error(`webhook route ${routeId} has no event seq ${seq}`);
  printJson(row);
  return 0;
}

const isPathTarget = (target: string) =>
  target === "~" ||
  target.startsWith("~/") ||
  /^\.\.?(?:[\\/]|$)/u.test(target) ||
  path.isAbsolute(target) ||
  /^[A-Za-z]:[\\/]/u.test(target);

/**
 * Resolve a path-like `--to` (`.`, `..`, `./x`, `~/x`, absolute, or an existing
 * directory path containing a separator) to an absolute path. Lane names and
 * agent ids pass through unchanged.
 */
export function canonicalRouteTarget(target: string, cwd = process.cwd()): string {
  const value = target.trim();
  if (value === "~" || value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  if (isPathTarget(value)) return path.resolve(cwd, value);
  if (/[\\/]/u.test(value)) {
    try {
      const resolved = path.resolve(cwd, value);
      if (statSync(resolved).isDirectory()) return resolved;
    } catch {}
  }
  return value;
}

/**
 * Strict identity match for a route target. The generic keyword matcher also
 * hits prompt text and partial paths, which could pick an unrelated agent that
 * merely mentions the target.
 */
export function routeTargetMatches(
  record: AgentRecord & { workdir?: string | null },
  target: string,
): boolean {
  if (isPathTarget(target)) {
    const want = path.resolve(target);
    return (
      path.resolve(record.cwd) === want ||
      (!!record.workdir && path.resolve(record.workdir) === want)
    );
  }
  const key = target.toLowerCase();
  if (/^\d+$/u.test(target) && record.pid === Number(target)) return true;
  if (record.agent_id && record.agent_id.toLowerCase().startsWith(key)) return true;
  // Lane / worktree / branch-style name: the exact final path segment of the agent's directory.
  const lane = (dir?: string | null) => (dir ? path.basename(dir).toLowerCase() : "");
  return lane(record.cwd) === key || lane(record.workdir) === key;
}

async function ensureRouteTarget(
  target: string,
  wake: boolean,
  deps: MyWebhooksDeps,
  signal: AbortSignal,
): Promise<AgentRecord> {
  const options: CommonOpts = {
    all: false,
    active: true,
    cwdScope: null,
    latest: true,
    json: false,
  };
  const find = async (opts: CommonOpts) =>
    (await deps.listRecords(target, opts)).filter((record) => routeTargetMatches(record, target));
  let active = await find(options);
  if (active.length) return active[0]!;
  if (!wake)
    throw new Error(
      `route target "${target}" is offline; event remains in the local spool (rerun with --wake to resume it)`,
    );
  const prior = await find({ ...options, all: true, active: false });
  if (!prior.length)
    throw new Error(
      `route target "${target}" has no registered session to wake; event remains in the local spool`,
    );
  const record = prior[0]!;
  const rc = await deps.restart([record.agent_id || String(record.pid), "--latest"]);
  if (rc !== 0)
    throw new Error(`could not wake route target "${target}"; event remains in the local spool`);
  const wait = deps.sleep ?? ((ms: number) => sleep(ms));
  const deadline = Date.now() + 60_000;
  while (!signal.aborted && Date.now() < deadline) {
    await wait(500);
    active = await find(options);
    if (active.length) return active[0]!;
  }
  throw new Error(`timed out waking route target "${target}"; event remains in the local spool`);
}

export type StreamOptions = {
  endpoint: Endpoint;
  token: string;
  since: number;
  filters: StreamFilters;
  deps: MyWebhooksDeps;
  signal: AbortSignal;
  onEvent: (seq: number, event: WebhookEventValue) => Promise<void>;
  onCursor: (seq: number) => Promise<unknown>;
  onReset?: () => Promise<unknown>;
  onGap: (from: number, to: number) => void;
};

/** A failed stream may mean the endpoint was deleted while offline: 404 is terminal, anything else retries. */
async function endpointGone(options: StreamOptions): Promise<boolean> {
  try {
    const origin = new URL(options.endpoint.baseUrl).origin;
    await new WebhookApi(options.token, origin, options.deps.fetch).request(
      `/${encodeURIComponent(options.endpoint.id)}`,
    );
    return false;
  } catch (error) {
    return error instanceof WebhookApiError && error.status === 404;
  }
}

/** Attach the last processed cursor to a stream error (non-objects pass through). */
function withStreamCursor(error: unknown, cursor: number): unknown {
  if (error && typeof error === "object") {
    try {
      Object.defineProperty(error, "streamCursor", { value: cursor, configurable: true });
    } catch {
      /* frozen error: fall back to the pre-failure cursor */
    }
  }
  return error;
}

export function streamCursorOf(error: unknown): number | undefined {
  const value = (error as { streamCursor?: unknown } | null)?.streamCursor;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function superviseStream(options: StreamOptions): Promise<void> {
  let since = options.since;
  let backoff = 500;
  while (!options.signal.aborted) {
    const outcome = await streamOnce({ ...options, since }).catch((error) => {
      if (options.signal.aborted) return { since, reconnect: false };
      if (error instanceof WebhookApiError && error.status === 410) {
        // Endpoint deleted: terminal for this endpoint only; siblings keep running.
        process.stderr.write(
          `webhook stream ${options.endpoint.id}: endpoint was deleted; stopping\n`,
        );
        return { since, reconnect: false };
      }
      if (error instanceof WebhookApiError && (error.status === 401 || error.status === 400))
        throw error;
      process.stderr.write(
        `webhook stream ${options.endpoint.id}: ${error instanceof Error ? error.message : String(error)}; reconnecting\n`,
      );
      return { since: Math.max(since, streamCursorOf(error) ?? 0), reconnect: true };
    });
    const progressed = outcome.since > since;
    since = outcome.since;
    if (!outcome.reconnect || options.signal.aborted) return;
    if (!progressed && (await endpointGone(options))) {
      process.stderr.write(
        `webhook stream ${options.endpoint.id}: endpoint no longer exists; stopping\n`,
      );
      return;
    }
    if (progressed) {
      // Replay pagination or a healthy session: continue immediately, reset backoff.
      backoff = 500;
      continue;
    }
    await (options.deps.sleep ?? ((ms: number) => sleep(ms)))(backoff);
    backoff = Math.min(10_000, Math.round(backoff * 1.618));
  }
}

export async function streamOnce(
  options: StreamOptions,
): Promise<{ since: number; reconnect: boolean }> {
  const create = options.deps.webSocket ?? ((url: string) => ownSocket(url));
  const socket = create(options.endpoint.streamUrl);
  let cursor = options.since;
  let replayPending = false;
  let reconnect = true;
  let settled = false;
  let frames = Promise.resolve();
  let openTimeout: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let alive = true;

  return await new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (openTimeout) clearTimeout(openTimeout);
      if (ping) clearInterval(ping);
      options.signal.removeEventListener("abort", abort);
      // A failed stream still reports how far it got, so the supervisor reconnects from
      // the last processed event instead of replaying everything this connection did.
      void frames.then(
        () =>
          error ? reject(withStreamCursor(error, cursor)) : resolve({ since: cursor, reconnect }),
        (frameError) => reject(withStreamCursor(error ?? frameError, cursor)),
      );
    };
    const failFrame = (error: unknown) => {
      finish(error);
      try {
        socket.close(4011, "stream callback failed");
      } catch {}
    };
    const abort = () => {
      reconnect = false;
      try {
        socket.close(1000, "stopped");
      } catch {
        finish();
      }
    };
    options.signal.addEventListener("abort", abort, { once: true });
    socket.addEventListener("open", () => {
      if (settled) return;
      // The handshake deadline stays armed until the server's hello arrives.
      socket.send(
        JSON.stringify({
          auth: options.token,
          since: options.since,
          ...options.filters,
        }),
      );
    });
    socket.addEventListener("message", (message) => {
      if (settled) return;
      alive = true;
      // Disarm the handshake deadline the moment hello arrives, ahead of the frame
      // queue: slow replay callbacks or stdout backpressure must not trip it later.
      if (typeof message.data === "string" && message.data.includes('"hello"')) {
        try {
          if ((JSON.parse(message.data) as { type?: unknown }).type === "hello" && openTimeout)
            clearTimeout(openTimeout);
        } catch {
          /* not JSON: handled by the frame queue */
        }
      }
      frames = frames.then(async () => {
        if (typeof message.data !== "string") return;
        if (message.data === "pong") return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(message.data) as Record<string, unknown>;
        } catch {
          return;
        }
        // After a paginated hello the rest of the backlog comes on the next
        // connection; a live frame here would advance the cursor past it.
        if (replayPending) return;
        if (
          frame.type === "event" &&
          Number.isSafeInteger(frame.seq) &&
          Number(frame.seq) > 0 &&
          frame.event &&
          typeof frame.event === "object"
        ) {
          const seq = Number(frame.seq);
          await options.onEvent(seq, frame.event as WebhookEventValue);
          cursor = Math.max(cursor, seq);
          return;
        }
        if (frame.type !== "hello") return;
        if (openTimeout) clearTimeout(openTimeout);
        const last = Number(frame.last) || 0;
        const first = Number(frame.first) || 0;
        const more = frame.more === true;
        if (last < options.since) {
          cursor = 0;
          await options.onReset?.();
          socket.close(1000, "sequence reset");
          return;
        }
        if (options.since > 0 && first > options.since + 1)
          options.onGap(options.since + 1, first - 1);
        else if (options.since > 0 && first === 0 && last > options.since)
          options.onGap(options.since + 1, last);
        if (!more) {
          const nextCursor = Math.max(cursor, last);
          await options.onCursor(nextCursor);
          cursor = nextCursor;
        }
        if (more) {
          // The server reports how far this page scanned (visible or not): a
          // sparse filter may have matched nothing, and without this the next
          // connection would rescan the same rows forever.
          const next = Number(frame.next);
          if (Number.isSafeInteger(next) && next > cursor && next <= last) {
            await options.onCursor(next);
            cursor = next;
          }
          replayPending = true;
          socket.close(1000, "continue replay");
        }
      });
      void frames.catch(failFrame);
    });
    socket.addEventListener("close", (event) => {
      if (event.code === 4003) {
        finish(
          new WebhookApiError(
            "webhook subscription filters are too large; use fewer or shorter filters",
            400,
            null,
          ),
        );
        return;
      }
      if (event.code === 4010) {
        finish(new WebhookApiError("webhook endpoint was deleted", 410, null));
        return;
      }
      if (event.code === 4001) {
        finish(new WebhookApiError("account token was rejected by the webhook stream", 401, null));
        return;
      }
      finish();
    });
    socket.addEventListener("error", () => {
      // Browsers intentionally hide the underlying network error; close carries cleanup.
    });
    openTimeout = setTimeout(() => {
      const error = new Error("webhook stream handshake timed out");
      finish(error);
      try {
        socket.close(4013, "handshake timeout");
      } catch {}
    }, options.deps.handshakeMs ?? 15_000);
    if (typeof openTimeout.unref === "function") openTimeout.unref();
    ping = setInterval(() => {
      if (socket.readyState !== 1) return;
      if (!alive) {
        // Nothing (not even a pong) since the last ping: half-open, reconnect.
        finish();
        try {
          socket.close(4014, "heartbeat timeout");
        } catch {}
        return;
      }
      alive = false;
      socket.send("ping");
    }, options.deps.heartbeatMs ?? 30_000);
    if (typeof ping.unref === "function") ping.unref();
    if (options.signal.aborted) abort();
  });
}

function requiredPosition(value: unknown, name: string): string {
  const result = value == null ? "" : String(value).trim();
  if (!result) throw new Error(`ay my webhooks: ${name} is required`);
  return result;
}

class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
