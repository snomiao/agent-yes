import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import yargs from "yargs";
import { agentYesHome } from "./agentYesHome.ts";
import { exportIt, isDotenvs, ownValue } from "./ownEnv.ts";
import { ownFetch } from "./ownFetch.ts";

export type AccountTokenSource = "environment" | "file";

export type ResolvedAccountToken = {
  token: string;
  origin: string;
  source: AccountTokenSource;
  path?: string;
};

export type AccountIdentity = {
  id: string;
  name: string;
  email: string;
};

export type AccountTokenSummary = {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** Set while a revocation is still closing the token's live streams; revoke again to finish. */
  revokedAt?: number | null;
  current: boolean;
};

type AccountTokenList = {
  tokens: AccountTokenSummary[];
  limit: number;
};

type StoredAccountCredential = {
  version: 1;
  origin: string;
  token: string;
};

export interface MyAccountDeps {
  fetch?: typeof ownFetch;
  readStdin?: () => Promise<string>;
}

const API_DEFAULT = "https://agent-yes.com";
const TOKEN_RE = /^ayt_[A-Za-z0-9_-]{8,500}$/u;

class AccountApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function accountTokenPath(): string {
  return path.join(agentYesHome(), "account-token");
}

function cleanToken(raw: string, label = "account token"): string {
  const token = raw.trim();
  if (!TOKEN_RE.test(token))
    throw new Error(`${label} must start with ayt_ and contain no whitespace`);
  return token;
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function canonicalAccountOrigin(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${label} must be an absolute HTTPS origin`);
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error(`${label} must contain only a scheme, host, and optional port`);
  const hostname = url.hostname.toLowerCase();
  const loopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/u.test(hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error(`${label} must use HTTPS (HTTP is allowed only for loopback development)`);
  return url.origin;
}

let toldOfDotenv = false;

/**
 * Where the account's token is sent. A .env file may say it only for a token of
 * its own: `itsToken`, that AGENT_YES_TOKEN is one for certain.
 */
export function accountApiOrigin(itsToken = isDotenvs("AGENT_YES_TOKEN")): string {
  const name = "AGENT_YES_API_URL";
  const all = process.env[name];
  const url = itsToken ? all : ownValue(name);
  if (url !== all && !toldOfDotenv) {
    toldOfDotenv = true;
    process.stderr.write(
      `ay my: ${name} not taken from the .env file here (${exportIt([name])})\n`,
    );
  }
  return canonicalAccountOrigin(url || API_DEFAULT, name);
}

async function readStoredAccountCredential(): Promise<StoredAccountCredential | null> {
  const file = accountTokenPath();
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`stored account credential in ${file} is invalid; run \`ay my login\` again`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`stored account credential in ${file} is invalid; run \`ay my login\` again`);
  const input = value as Record<string, unknown>;
  if (input.version !== 1 || typeof input.origin !== "string" || typeof input.token !== "string")
    throw new Error(`stored account credential in ${file} is invalid; run \`ay my login\` again`);
  return {
    version: 1,
    origin: canonicalAccountOrigin(input.origin, `stored account origin in ${file}`),
    token: cleanToken(input.token, `stored account token in ${file}`),
  };
}

function assertCredentialOrigin(credential: StoredAccountCredential, currentOrigin: string): void {
  if (credential.origin === currentOrigin) return;
  throw new Error(
    `stored account token belongs to ${credential.origin}; refusing to send it to ${currentOrigin}. ` +
      "Run `ay my login` for this API origin.",
  );
}

export async function readStoredAccountToken(): Promise<string | null> {
  const credential = await readStoredAccountCredential();
  if (!credential) return null;
  assertCredentialOrigin(credential, accountApiOrigin());
  return credential.token;
}

export async function resolveAccountToken(): Promise<ResolvedAccountToken | null> {
  const origin = accountApiOrigin();
  const fromEnvironment = process.env.AGENT_YES_TOKEN?.trim();
  if (fromEnvironment)
    return {
      token: cleanToken(fromEnvironment, "AGENT_YES_TOKEN"),
      origin,
      source: "environment",
    };
  const credential = await readStoredAccountCredential();
  if (!credential) return null;
  assertCredentialOrigin(credential, origin);
  return { token: credential.token, origin, source: "file", path: accountTokenPath() };
}

export async function requireAccountToken(command: string): Promise<ResolvedAccountToken> {
  const resolved = await resolveAccountToken();
  if (resolved) return resolved;
  throw new Error(
    `${command}: sign in required. Run \`ay my login\` after creating a CLI token at ` +
      "https://agent-yes.com/webhooks/. No anonymous account access is available.",
  );
}

export async function storeAccountToken(raw: string, origin = accountApiOrigin()): Promise<string> {
  const token = cleanToken(raw);
  const canonicalOrigin = canonicalAccountOrigin(origin, "account API origin");
  const file = accountTokenPath();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const credential: StoredAccountCredential = {
      version: 1,
      origin: canonicalOrigin,
      token,
    };
    await writeFile(temporary, JSON.stringify(credential) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
    if (process.platform !== "win32") await chmod(file, 0o600);
  } finally {
    await unlink(temporary).catch((error) => {
      if (!isErrno(error, "ENOENT")) throw error;
    });
  }
  return file;
}

export async function removeStoredAccountToken(): Promise<boolean> {
  try {
    await unlink(accountTokenPath());
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function apiRequest<T>(
  token: string,
  origin: string,
  pathSuffix: string,
  init: RequestInit,
  fetchImpl: typeof ownFetch,
): Promise<T> {
  const response = await fetchImpl(`${origin}/api/webhooks${pathSuffix}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init.headers },
  });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      body && typeof body === "object" && "error" in body
        ? String((body as { error: unknown }).error)
        : `request failed (${response.status})`;
    throw new AccountApiError(detail, response.status);
  }
  return body as T;
}

function validAccountIdentity(value: unknown): value is AccountIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const account = value as Record<string, unknown>;
  return [account.id, account.name, account.email].every(
    (field) => typeof field === "string" && field.trim().length > 0,
  );
}

async function identify(
  token: string,
  origin: string,
  deps: MyAccountDeps,
): Promise<AccountIdentity> {
  const body = await apiRequest<unknown>(
    token,
    origin,
    "/account",
    { method: "GET" },
    deps.fetch ?? ownFetch,
  );
  const account =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).account
      : undefined;
  if (!validAccountIdentity(account))
    throw new Error("account service returned an invalid account response");
  return account;
}

async function revoke(token: string, origin: string, deps: MyAccountDeps): Promise<void> {
  await apiRequest(token, origin, "/token", { method: "DELETE" }, deps.fetch ?? ownFetch);
}

async function listTokens(
  token: string,
  origin: string,
  deps: MyAccountDeps,
): Promise<AccountTokenList> {
  return apiRequest(token, origin, "/token", { method: "GET" }, deps.fetch ?? ownFetch);
}

async function revokeToken(
  token: string,
  origin: string,
  tokenId: string,
  deps: MyAccountDeps,
): Promise<{ revoked: true; current: boolean }> {
  return apiRequest(
    token,
    origin,
    `/token/${encodeURIComponent(tokenId)}`,
    { method: "DELETE" },
    deps.fetch ?? ownFetch,
  );
}

async function stdinText(): Promise<string> {
  let body = "";
  for await (const chunk of process.stdin) body += String(chunk);
  return body;
}

function parser(rest: string[], usage: string) {
  return yargs(rest)
    .scriptName("ay my")
    .usage(usage)
    .strictOptions()
    .help(false)
    .version(false)
    .exitProcess(false);
}

function wantsHelp(rest: string[]): boolean {
  return rest.includes("--help") || rest.includes("-h") || rest[0] === "help";
}

function printHelp(): void {
  process.stdout.write(
    "Account commands:\n\n" +
      "  ay my login [--token TOKEN]   validate and securely store a CLI token\n" +
      "  ay my logout                  revoke the token and remove the stored copy\n" +
      "  ay my auth [status]           show the account and effective token source\n" +
      "  ay my auth token              print the effective token for scripts\n" +
      "  ay my auth tokens [--json]    list account tokens without their secrets\n" +
      "  ay my auth revoke <id>        revoke one named account token\n" +
      "  ay my webhooks <command>      manage account webhooks and durable routes\n\n" +
      "Create a token at https://agent-yes.com/webhooks/, then prefer:\n" +
      "  printf '%s\\n' \"$TOKEN\" | ay my login\n\n" +
      "The stored token is bound to the current API origin. AGENT_YES_TOKEN is an explicit override.\n",
  );
}

export async function cmdMyAccount(
  command: "login" | "logout" | "auth",
  rest: string[],
  deps: MyAccountDeps = {},
): Promise<number> {
  if (command === "login") return login(rest, deps);
  if (command === "logout") return logout(rest, deps);
  return auth(rest, deps);
}

export function printMyHelp(): void {
  printHelp();
}

async function login(rest: string[], deps: MyAccountDeps): Promise<number> {
  if (wantsHelp(rest)) {
    printHelp();
    return 0;
  }
  const argv = await parser(rest, "Usage: ay my login [--token TOKEN]")
    .option("token", { type: "string" })
    .parseAsync();
  if (argv._.length) throw new Error("ay my login: unexpected positional argument");
  let raw = argv.token;
  if (raw === undefined) {
    if (!deps.readStdin && process.stdin.isTTY)
      throw new Error(
        "ay my login: pass --token TOKEN or pipe the token on stdin after creating it at " +
          "https://agent-yes.com/webhooks/",
      );
    raw = await (deps.readStdin ?? stdinText)();
  }
  const token = cleanToken(raw);
  const origin = accountApiOrigin(false);
  const account = await identify(token, origin, deps);
  const file = await storeAccountToken(token, origin);
  process.stdout.write(
    `Signed in as ${account.name} <${account.email}>.\nToken stored in ${file}.\n`,
  );
  if (process.env.AGENT_YES_TOKEN?.trim())
    process.stdout.write(
      "AGENT_YES_TOKEN is set and continues to override the stored token; unset it to use the file.\n",
    );
  return 0;
}

async function logout(rest: string[], deps: MyAccountDeps): Promise<number> {
  if (wantsHelp(rest)) {
    printHelp();
    return 0;
  }
  const argv = await parser(rest, "Usage: ay my logout").parseAsync();
  if (argv._.length) throw new Error("ay my logout: unexpected positional argument");
  let resolved: ResolvedAccountToken | null = null;
  let resolutionError: unknown;
  try {
    resolved = await resolveAccountToken();
  } catch (error) {
    resolutionError = error;
  }
  if (resolutionError) {
    const removed = await removeStoredAccountToken();
    if (removed)
      process.stdout.write("Invalid local account credential removed from this machine.\n");
    if (process.env.AGENT_YES_TOKEN?.trim())
      process.stdout.write("AGENT_YES_TOKEN is still set; unset it in the parent shell.\n");
    throw new Error(
      `server revocation was not attempted; local credential cleanup completed: ${
        resolutionError instanceof Error ? resolutionError.message : String(resolutionError)
      }`,
    );
  }
  if (!resolved) {
    await removeStoredAccountToken();
    process.stdout.write("Already signed out.\n");
    return 0;
  }

  let revokeError: unknown;
  try {
    await revoke(resolved.token, resolved.origin, deps);
  } catch (error) {
    if (!(error instanceof AccountApiError) || error.status !== 401) revokeError = error;
  }
  await removeStoredAccountToken();
  process.stdout.write("Account token removed from this machine.\n");
  if (resolved.source === "environment")
    process.stdout.write(
      "AGENT_YES_TOKEN is still set; unset it in the parent shell (the server token is revoked).\n",
    );
  // 502: the server token is already revoked (it authenticates nothing) but some of
  // its live streams could not be closed yet; the web page lists it for a retry.
  if (revokeError instanceof AccountApiError && revokeError.status === 502)
    throw new Error(
      "local token removed and the server token is revoked, but some of its live streams " +
        `could not be closed yet; finish with "Retry revoke" at ${resolved.origin}/webhooks/ ` +
        "or `ay my auth revoke <id>` from another signed-in machine",
    );
  if (revokeError)
    throw new Error(
      `local token removed, but server revocation failed: ${revokeError instanceof Error ? revokeError.message : String(revokeError)}`,
    );
  return 0;
}

async function auth(rest: string[], deps: MyAccountDeps): Promise<number> {
  if (wantsHelp(rest)) {
    printHelp();
    return 0;
  }
  const argv = await parser(rest, "Usage: ay my auth [status|token|tokens|revoke <id>] [--json]")
    .option("json", { type: "boolean", default: false })
    .parseAsync();
  const action = String(argv._[0] ?? "status");
  if (!["status", "token", "tokens", "revoke"].includes(action))
    throw new Error(`ay my auth: unknown command "${action}"`);
  if (action === "revoke" ? argv._.length !== 2 : argv._.length > 1)
    throw new Error(
      action === "revoke"
        ? "usage: ay my auth revoke <token-id>"
        : `ay my auth ${action}: unexpected positional argument`,
    );
  const resolved = await resolveAccountToken();
  if (!resolved) {
    process.stdout.write("Not signed in. Run `ay my login`.\n");
    return 1;
  }
  if (action === "token") {
    if (argv.json) throw new Error("ay my auth token: --json is not supported");
    process.stdout.write(resolved.token + "\n");
    return 0;
  }
  if (action === "tokens") {
    const result = await listTokens(resolved.token, resolved.origin, deps);
    if (argv.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
      process.stdout.write(`Account tokens (${result.tokens.length}/${result.limit}):\n`);
      for (const token of result.tokens) {
        const lastUsed = token.lastUsedAt ? new Date(token.lastUsedAt).toISOString() : "never";
        process.stdout.write(
          `${token.current ? "*" : " "} ${token.id}  ${token.name}\n` +
            `    created ${new Date(token.createdAt).toISOString()} · last used ${lastUsed}\n` +
            (token.revokedAt
              ? `    revoked, but some live streams are still open; finish with \`ay my auth revoke ${token.id}\`\n`
              : ""),
        );
      }
    }
    return 0;
  }
  if (action === "revoke") {
    const tokenId = String(argv._[1]);
    const result = await revokeToken(resolved.token, resolved.origin, tokenId, deps);
    if (result.current && resolved.source === "file") await removeStoredAccountToken();
    const output = { tokenId, ...result };
    if (argv.json) process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    else {
      process.stdout.write(`Revoked account token ${tokenId}.\n`);
      if (result.current && resolved.source === "environment")
        process.stdout.write(
          "That was AGENT_YES_TOKEN; unset it in the parent shell before the next account command.\n",
        );
      if (result.current && resolved.source === "file")
        process.stdout.write("The stored copy was removed from this machine.\n");
    }
    return 0;
  }
  const account = await identify(resolved.token, resolved.origin, deps);
  const status = {
    signedIn: true,
    account,
    apiOrigin: resolved.origin,
    tokenSource: resolved.source,
    ...(resolved.path ? { tokenFile: resolved.path } : {}),
  };
  if (argv.json) process.stdout.write(JSON.stringify(status, null, 2) + "\n");
  else
    process.stdout.write(
      `Signed in as ${account.name} <${account.email}> (${account.id}).\n` +
        `Account API: ${resolved.origin}.\n` +
        `Token source: ${resolved.source === "environment" ? "AGENT_YES_TOKEN" : resolved.path}.\n`,
    );
  return 0;
}
