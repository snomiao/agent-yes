import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { lock } from "proper-lockfile";
import { encodeProjectSlug, readCodexCwd, readLinesBackward } from "./histStore.ts";

export const PROVIDERS = ["claude", "codex", "gemini"] as const;
export type UsageProvider = (typeof PROVIDERS)[number];
export interface QuotaWindow {
  name: string;
  usedPercent: number;
  resetsAt: number | null;
  observedAt: number;
}
export interface UsageSnapshot {
  version: 1;
  provider: UsageProvider | "agy";
  scope: string;
  sessionId: string;
  observedAt: number;
  collectedAt: number;
  source: string;
  fingerprint?: string;
  tokens: {
    input: number;
    output: number;
    cached: number;
    cacheCreation: number;
    reasoning: number;
    total: number;
  } | null;
  costUsd: number | null;
  quotas: QuotaWindow[];
  partial: boolean;
}
type Json = Record<string, any>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const numeric = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const n = (value: unknown) => numeric(value) ?? 0;
const stamp = (value: unknown, fallback: number) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : fallback;
const emptyTokens = () => ({
  input: 0,
  output: 0,
  cached: 0,
  cacheCreation: 0,
  reasoning: 0,
  total: 0,
});
export const usageDir = (cwd: string) => path.resolve(cwd, ".agent-yes", "usage");
export function providerRoot(provider: UsageProvider, home = homedir()): string {
  if (provider === "codex") return process.env.CODEX_HOME ?? path.join(home, ".codex");
  if (provider === "claude") return process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
  return path.join(process.env.GEMINI_CLI_HOME ?? home, ".gemini");
}
export async function providerScope(
  provider: UsageProvider,
  root = providerRoot(provider),
): Promise<string> {
  // Never read credentials. An auth-file replacement invalidates cached quota
  // decisions, avoiding reuse after an account change in the same profile dir.
  const auth =
    provider === "codex"
      ? "auth.json"
      : provider === "claude"
        ? ".credentials.json"
        : "oauth_creds.json";
  const mtime = (await stat(path.join(root, auth)).catch(() => null))?.mtimeMs ?? 0;
  return hash(`${path.resolve(root)}:${mtime}`).slice(0, 24);
}

export function parseUsage(
  provider: UsageProvider,
  records: Json[],
  observedFallback: number,
): Pick<UsageSnapshot, "sessionId" | "observedAt" | "tokens" | "costUsd" | "quotas"> {
  let sessionId = "unknown",
    observedAt = 0,
    costUsd: number | null = null;
  let tokens: UsageSnapshot["tokens"] = null;
  const messages = new Map<string, ReturnType<typeof emptyTokens>>();
  const windows = new Map<string, QuotaWindow>();
  const addWindow = (name: string, percent: unknown, reset: unknown, at: number) => {
    const usedPercent = numeric(percent);
    if (usedPercent === null || usedPercent > 100) return;
    const resetsAt =
      typeof reset === "string"
        ? stamp(reset, NaN)
        : numeric(reset) === null
          ? null
          : Number(reset) * 1000;
    windows.set(name, {
      name,
      usedPercent,
      resetsAt: resetsAt !== null && Number.isFinite(resetsAt) ? resetsAt : null,
      observedAt: at,
    });
  };
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const at = stamp(record.timestamp ?? record.lastUpdated, observedFallback);
    if (typeof record.sessionId === "string") sessionId = record.sessionId;
    if (typeof record.session_id === "string") sessionId = record.session_id;
    if (provider === "codex") {
      if (record.type === "session_meta" && typeof record.payload?.id === "string")
        sessionId = record.payload.id;
      if (record.type !== "event_msg" || record.payload?.type !== "token_count") continue;
      const event = record.payload;
      const total = event.info?.total_token_usage;
      if (total && typeof total === "object")
        tokens = {
          input: n(total.input_tokens),
          output: n(total.output_tokens),
          cached: n(total.cached_input_tokens),
          cacheCreation: 0,
          reasoning: n(total.reasoning_output_tokens),
          total: n(total.total_tokens),
        };
      for (const key of ["primary", "secondary"]) {
        const window = event.rate_limits?.[key];
        if (window)
          addWindow(
            `${event.rate_limits.limit_id ?? "codex"}/${key}`,
            window.used_percent,
            window.resets_at,
            at,
          );
      }
      observedAt = Math.max(observedAt, at);
    } else if (provider === "claude") {
      const usage = record.type === "assistant" ? record.message?.usage : undefined;
      if (usage && record.message?.id) {
        const t = {
          input: n(usage.input_tokens),
          output: n(usage.output_tokens),
          cached: n(usage.cache_read_input_tokens),
          cacheCreation: n(usage.cache_creation_input_tokens),
          reasoning: 0,
          total: 0,
        };
        t.total = t.input + t.output + t.cached + t.cacheCreation;
        messages.set(record.message.id, t);
        observedAt = Math.max(observedAt, at);
      }
      // Official status-line JSON may be piped to `ay usage ingest claude`.
      if (record.context_window) {
        tokens = {
          ...emptyTokens(),
          input: n(record.context_window.total_input_tokens),
          output: n(record.context_window.total_output_tokens),
        };
        tokens.total = tokens.input + tokens.output;
        observedAt = Math.max(observedAt, at);
      }
      const cost = numeric(record.cost?.total_cost_usd ?? record.total_cost_usd);
      if (cost !== null) {
        costUsd = cost;
        observedAt = Math.max(observedAt, at);
      }
      for (const key of ["five_hour", "seven_day", "spend_limit"]) {
        const window = record.rate_limits?.[key];
        if (window) {
          addWindow(key, window.used_percentage, window.resets_at, at);
          observedAt = Math.max(observedAt, at);
        }
      }
    } else {
      const msg = record.type === "gemini" ? record : null;
      if (msg?.tokens && typeof msg.id === "string") {
        messages.set(msg.id, {
          input: n(msg.tokens.input),
          output: n(msg.tokens.output),
          cached: n(msg.tokens.cached),
          cacheCreation: 0,
          reasoning: n(msg.tokens.thoughts),
          total: n(msg.tokens.total),
        });
        observedAt = Math.max(observedAt, at);
      }
      // Structured retrieveUserQuota response; token totals never imply quota.
      for (const bucket of Array.isArray(record.buckets) ? record.buckets : []) {
        if (!bucket || typeof bucket !== "object") continue;
        const fraction = numeric(bucket.remainingFraction);
        if (fraction !== null && fraction <= 1 && typeof bucket.modelId === "string") {
          addWindow(bucket.modelId, (1 - fraction) * 100, bucket.resetTime, at);
          observedAt = Math.max(observedAt, at);
        }
      }
    }
  }
  if (messages.size) {
    tokens = emptyTokens();
    for (const value of messages.values())
      for (const key of Object.keys(tokens) as (keyof typeof value)[]) tokens[key] += value[key];
  }
  return {
    sessionId,
    observedAt,
    tokens,
    costUsd,
    quotas: [...windows.values()],
  };
}

async function json(file: string): Promise<Json | null> {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
async function walk(dir: string, depth = 0): Promise<string[]> {
  if (depth > 5) return [];
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, depth + 1)));
    else if (entry.isFile() && /\.jsonl?$/.test(entry.name)) files.push(full);
  }
  return files;
}
async function sources(cwd: string, provider: UsageProvider, root: string): Promise<string[]> {
  if (provider === "claude") return walk(path.join(root, "projects", encodeProjectSlug(cwd)));
  if (provider === "codex") {
    const files = await walk(path.join(root, "sessions"));
    const found: string[] = [];
    for (const file of files) {
      if (!path.basename(file).startsWith("rollout-")) continue;
      const recorded = await readCodexCwd(file);
      if (recorded && path.resolve(recorded) === path.resolve(cwd)) found.push(file);
    }
    return found;
  }
  const registry = await json(path.join(root, "projects.json"));
  const id = registry?.projects?.[cwd];
  const dirs = new Set([hash(cwd)]);
  if (typeof id === "string" && /^[a-z0-9-]+$/.test(id)) dirs.add(id);
  const files: string[] = [];
  for (const dir of dirs) files.push(...(await walk(path.join(root, "tmp", dir, "chats"))));
  return files;
}
async function save(file: string, snapshot: UsageSnapshot): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(snapshot, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(temp, file);
}

/** Passive, per-workspace collection; never writes commands into an agent. */
export async function collectUsage(cwd: string, home = homedir()): Promise<UsageSnapshot[]> {
  cwd = path.resolve(cwd);
  const discovered: Array<{ provider: UsageProvider; scope: string; source: string }> = [];
  for (const provider of PROVIDERS) {
    const root = providerRoot(provider, home);
    const list = await sources(cwd, provider, root);
    if (!list.length) continue;
    const scope = await providerScope(provider, root);
    for (const source of list) discovered.push({ provider, scope, source });
  }
  if (!discovered.length) return readUsage(cwd);
  const dir = usageDir(cwd);
  await mkdir(dir, { recursive: true });
  const release = await lock(path.join(dir, "collector"), {
    realpath: false,
    retries: 0,
  }).catch(() => null);
  if (!release) return readUsage(cwd);
  try {
    for (const { provider, scope, source } of discovered) {
      const info = await stat(source).catch(() => null);
      if (!info?.isFile() || info.size > 128 * 1024 * 1024) continue;
      const file = path.join(dir, provider, hash(`${scope}:${source}`) + ".json");
      const fingerprint = `${info.size}:${info.mtimeMs}`;
      if ((await json(file))?.fingerprint === fingerprint) continue;
      const records: Json[] = [];
      let partial = false;
      if (source.endsWith(".json")) {
        const value = await json(source);
        if (!value) continue;
        records.push(value, ...(Array.isArray(value.messages) ? value.messages : []));
      } else {
        // Reading backwards skips a partially-written final line. Bound scans
        // independently of token totals and label truncated history explicitly.
        for await (const line of readLinesBackward(source)) {
          try {
            records.push(JSON.parse(line.text));
          } catch {}
          if (records.length >= 50000) {
            partial = true;
            break;
          }
        }
        records.reverse();
      }
      const parsed = parseUsage(provider, records, info.mtimeMs);
      if (!parsed.observedAt) continue;
      if (parsed.sessionId === "unknown") parsed.sessionId = path.basename(source);
      await save(file, {
        version: 1,
        provider,
        scope,
        ...parsed,
        collectedAt: Date.now(),
        source,
        fingerprint,
        partial,
      });
    }
  } finally {
    await release();
  }
  return readUsage(cwd);
}

export async function readUsage(cwd: string): Promise<UsageSnapshot[]> {
  const found: UsageSnapshot[] = [];
  for (const provider of [...PROVIDERS, "agy"] as const) {
    const dir = path.join(usageDir(cwd), provider);
    for (const name of await readdir(dir).catch(() => [])) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const value = await json(path.join(dir, name));
      if (
        value?.version === 1 &&
        value.provider === provider &&
        Array.isArray(value.quotas) &&
        value.quotas.every(
          (q: any) =>
            q &&
            typeof q.name === "string" &&
            numeric(q.usedPercent) !== null &&
            numeric(q.observedAt) !== null,
        ) &&
        typeof value.scope === "string" &&
        typeof value.sessionId === "string" &&
        typeof value.observedAt === "number"
      )
        found.push(value as UsageSnapshot);
    }
  }
  return found.sort((a, b) => b.observedAt - a.observedAt);
}

export async function ingestUsage(
  cwd: string,
  provider: UsageProvider,
  input: Json,
): Promise<UsageSnapshot> {
  const scope = await providerScope(provider);
  const parsed = parseUsage(provider, [input], Date.now());
  if (!parsed.observedAt) throw new Error(`No recognized ${provider} usage fields`);
  const snapshot: UsageSnapshot = {
    version: 1,
    provider,
    scope,
    ...parsed,
    collectedAt: Date.now(),
    source: "provider-json",
    partial: false,
  };
  const file = path.join(
    usageDir(cwd),
    provider,
    hash(`${scope}:provider-json:${snapshot.sessionId}`) + ".json",
  );
  await mkdir(path.dirname(file), { recursive: true });
  const release = await lock(file, {
    realpath: false,
    retries: { retries: 3, minTimeout: 25 },
  });
  try {
    await save(file, snapshot);
  } finally {
    await release();
  }
  return snapshot;
}
