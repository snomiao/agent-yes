import { randomUUID } from "crypto";
import { mkdir, open, readFile, rename, rm } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { lock } from "proper-lockfile";
import yaml from "yaml";
import { hasJoinSecret, isWebrtcSpec, parseWebrtcLink, toWebrtcUrl } from "./webrtcLink.ts";
import { ownFetch } from "./ownFetch.ts";

function remotesPath(): string {
  const dir = process.env.AGENT_YES_HOME ?? path.join(homedir(), ".agent-yes");
  return path.join(dir, "remotes.yaml");
}

export interface RemoteConfig {
  url: string; // e.g. "http://192.168.1.5:7432"
  token: string;
}

export interface ResolvedRemote {
  url: string;
  token: string;
  keyword?: string;
  /** Stable, human-readable name for display — never the loopback bridge URL. */
  label: string;
  /** The share room, when this remote is one (a WebRTC link). */
  room?: string;
}

/** A display label for a WebRTC share link: the room id, never the local bridge. */
function webrtcLabel(link: string): string {
  const parsed = parseWebrtcLink(link);
  return parsed ? `webrtc:${parsed.room}` : "webrtc";
}

export async function readRemotes(): Promise<Map<string, RemoteConfig>> {
  let raw: string;
  try {
    raw = await readFile(remotesPath(), "utf-8");
  } catch {
    return new Map();
  }
  return parseRemotes(raw);
}

function parseRemotes(raw: string): Map<string, RemoteConfig> {
  const doc = yaml.parse(raw) ?? {};
  const remotes = doc.remotes ?? {};
  const map = new Map<string, RemoteConfig>();
  for (const [alias, cfg] of Object.entries(remotes)) {
    if (cfg && typeof (cfg as any).url === "string" && typeof (cfg as any).token === "string") {
      map.set(alias, { url: (cfg as any).url, token: (cfg as any).token });
    }
  }
  return map;
}

// Owner-only: every entry holds a token or a room link with its secret. Write
// a new 0600 file and rename it over the old one, so a crash never leaves a
// truncated store and a new secret never lands in an older, wider file.
async function writeRemotes(remotes: Map<string, RemoteConfig>): Promise<void> {
  const doc: Record<string, any> = {};
  for (const [k, v] of remotes) doc[k] = v;
  const file = remotesPath();
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(yaml.stringify({ remotes: doc }));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(tmp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(tmp, file);
  } catch (error) {
    // The temporary file holds every saved credential; never leave it behind.
    await rm(tmp, { force: true });
    throw error;
  }
}

/**
 * Read, change and write the store as one step. The lock is machine-wide, so
 * concurrent `ay remote`, `ay connect` and fleet commands never lose an entry
 * or bind one alias to two credentials.
 */
export async function updateRemotes<T>(
  change: (remotes: Map<string, RemoteConfig>) => T | Promise<T>,
): Promise<T> {
  await mkdir(path.dirname(remotesPath()), { recursive: true });
  const release = await lock(remotesPath(), {
    realpath: false,
    retries: { retries: 15, minTimeout: 50, maxTimeout: 1000 },
  });
  try {
    const remotes = await readRemotes();
    const result = await change(remotes);
    await writeRemotes(remotes);
    return result;
  } finally {
    await release();
  }
}

export async function writeRemoteAlias(alias: string, config: RemoteConfig): Promise<void> {
  await updateRemotes((remotes) => void remotes.set(alias, config));
}

export async function deleteRemoteAlias(alias: string): Promise<void> {
  await updateRemotes((remotes) => void remotes.delete(alias));
}

/** Parse token@host:port[:keyword] — the `@` is a hard signal this is remote. */
export function parseDirectRemoteSpec(
  spec: string,
): { token: string; host: string; port: number; keyword?: string; baseUrl: string } | null {
  const m = /^([^@]+)@([^:@]+):(\d+)(?::(.+))?$/.exec(spec);
  if (!m) return null;
  const host = m[2]!;
  const port = parseInt(m[3]!, 10);
  return {
    token: m[1]!,
    host,
    port,
    keyword: m[4] || undefined,
    baseUrl: `http://${host}:${port}`,
  };
}

/**
 * Parse an http(s) share URL into {url, token}. This is the ONE link `ay share`
 * hands out for both the web console and the CLI:
 *   https://host.ts.net/ay/#k=<token>     console link (token in the fragment)
 *   http://<token>@192.168.1.5:7432       legacy userinfo form (`ay remote add`)
 * The base keeps any path prefix (a reverse proxy mount like /ay), minus a
 * trailing slash / index.html. Null when there's no token or it isn't http(s).
 *
 * Never throws: every http(s) spec reaches here through resolveRemoteSpec, so a
 * malformed one must come back as "not a share URL", not as an exception.
 */
function decodeMaybe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // not valid percent-encoding — take it literally
  }
}

export function parseShareUrl(spec: string): { url: string; token: string } | null {
  if (!/^https?:\/\//i.test(spec)) return null;
  let u: URL;
  try {
    u = new URL(spec);
  } catch {
    return null;
  }
  const hash = new URLSearchParams(u.hash.replace(/^#/, ""));
  // URLSearchParams decodes `#k=` leniently; match that for the userinfo form.
  // `decodeURIComponent` alone THREW a URIError on a stray percent
  // (`http://100%@host/`), which surfaced as a crash from `ay ls <url>`.
  const token = hash.get("k") || decodeMaybe(u.username);
  if (!token) return null;
  u.username = "";
  u.password = "";
  u.hash = "";
  u.search = "";
  u.pathname = u.pathname.replace(/\/index\.html$/, "/").replace(/\/+$/, "");
  return { url: u.toString().replace(/\/+$/, ""), token };
}

/**
 * Resolve a spec to connection details.
 * Accepts:
 *   token@host:port[:keyword]   — direct
 *   alias[:keyword]             — looked up in ~/.agent-yes/remotes.yaml
 * Returns null if the spec doesn't match any remote.
 */
export async function resolveRemoteSpec(spec: string): Promise<ResolvedRemote | null> {
  // Inline WebRTC share link: `ay ls webrtc://…` or `ay ls https://…/w/#room:token`.
  // These carry their own secret and have no keyword (use an alias to add one).
  if (isWebrtcSpec(spec)) return resolveWebrtc(spec, undefined, webrtcLabel(spec));

  // Inline http(s) share URL: `ay ls 'https://host.ts.net/ay/#k=<token>'`.
  const shared = parseShareUrl(spec);
  if (shared) return { ...shared, label: new URL(shared.url).host };

  const direct = parseDirectRemoteSpec(spec);
  if (direct) {
    return {
      url: direct.baseUrl,
      token: direct.token,
      keyword: direct.keyword,
      label: `${direct.host}:${direct.port}`,
    };
  }

  // alias[:keyword]
  const colonIdx = spec.indexOf(":");
  const alias = colonIdx >= 0 ? spec.slice(0, colonIdx) : spec;
  const keyword = colonIdx >= 0 ? spec.slice(colonIdx + 1) || undefined : undefined;

  const remotes = await readRemotes();
  const cfg = remotes.get(alias);
  if (!cfg) return null;
  // A saved alias may point at a WebRTC link; bridge it just like an inline one.
  if (isWebrtcSpec(cfg.url)) return resolveWebrtc(cfg.url, keyword, alias);
  return { url: cfg.url, token: cfg.token, keyword, label: alias };
}

/**
 * Start a local HTTP↔WebRTC bridge for a share link and present it as an
 * ordinary http remote, so every fetch-based remote command works unchanged.
 * The bridge lives for the rest of the process (torn down on `process.exit`).
 */
async function resolveWebrtc(
  link: string,
  keyword: string | undefined,
  label: string,
): Promise<ResolvedRemote> {
  const { startWebrtcBridge } = await import("./webrtcRemote.ts");
  // In a room with several hosts the keyword also picks the host
  // (`<alias>:<host>:<agent>`, or the one host with a matching agent).
  const bridge = await startWebrtcBridge(link, { keyword });
  return {
    url: bridge.baseUrl,
    token: bridge.token,
    keyword: bridge.keyword,
    label,
    room: parseWebrtcLink(link)?.room,
  };
}

// ---------------------------------------------------------------------------
// secret masking for display
// ---------------------------------------------------------------------------

/** What a secret is replaced with in `ay remote ls` / `add` output. */
export const MASK = "***";

/**
 * A saved remote URL with every embedded secret replaced by MASK, so listing
 * remotes doesn't print a usable credential into a terminal, a log, or an
 * agent's transcript. Covers every form `ay remote add` stores:
 *   webrtc://<room>:<token>@<host>               → webrtc://<room>:***@<host>
 *   https://…/w/#<room>:<token>[@<sighost>]      → https://…/w/#<room>:***[@<sighost>]
 *   https://…/room/#room=<id>&s=<token>[&sig=…]  → …#room=<id>&s=***[&sig=…]
 *   https://…/#k=<token>                         → https://…/#k=***
 *   http://<token>@host:port                     → http://***@host:port
 * The room id is kept: it is shown elsewhere as the remote's label and is not
 * enough to join without the token.
 */
export function maskRemoteUrl(url: string): string {
  if (/^webrtc:\/\//i.test(url)) {
    // Same grammar as parseRaw (token runs to the `@`); a malformed link with no
    // `@` still has everything after the room masked rather than printed.
    return url.replace(/^(webrtc:\/\/[^:]*:)[^@]*/i, `$1${MASK}`);
  }
  if (!/^https?:\/\//i.test(url)) return url;
  const hashAt = url.indexOf("#");
  // userinfo (`http://<token>@host` or `http://user:pass@host`) — before the path.
  const base = (hashAt >= 0 ? url.slice(0, hashAt) : url).replace(
    /^(https?:\/\/)[^/@]+@/i,
    `$1${MASK}@`,
  );
  if (hashAt < 0) return base;
  const frag = url.slice(hashAt + 1);
  // Classify exactly as the connection parser does (parseFragment in
  // webrtcLink.ts): key=value only when it starts with a plain `<letters>=`;
  // otherwise positional #<room>:<token>[@<sighost>]. A fragment that is
  // neither (e.g. an encoded `#%73=…`) still gets its secret keys masked.
  if (/^\??[A-Za-z_]+=/.test(frag)) return `${base}#${maskFragmentParams(frag)}`;
  if (/^[^:@]*:/.test(frag)) return `${base}#${frag.replace(/^([^:@]*:)[^@]*/, `$1${MASK}`)}`;
  return `${base}#${maskFragmentParams(frag)}`;
}

/** Secret-bearing fragment keys: `s` (room secret), `j` (room join secret) and `k` (`ay share` token). */
const SECRET_KEYS = new Set(["s", "j", "k"]);

/**
 * Mask the values of SECRET_KEYS in a key=value fragment. Keys are compared
 * after the same decoding URLSearchParams applies when the link is USED
 * (`%73=` is `s=`, `+` is a space), so an encoded spelling can't slip a
 * working secret past the mask.
 */
function maskFragmentParams(frag: string): string {
  const lead = frag.startsWith("?") ? "?" : "";
  return (
    lead +
    frag
      .slice(lead.length)
      .split("&")
      .map((part) => {
        const eq = part.indexOf("=");
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const key = decodeMaybe(rawKey.replace(/\+/g, " ")).trim().toLowerCase();
        // `trim`/`toLowerCase` over-match on purpose: masking too much is harmless.
        return SECRET_KEYS.has(key) ? `${rawKey}=${MASK}` : part;
      })
      .join("&")
  );
}

/** A bare token for display: MASK, or the token itself with --show-secrets. */
function displayToken(token: string, showSecrets: boolean): string {
  return showSecrets ? token : MASK;
}

// ---------------------------------------------------------------------------
// ay remote subcommand
// ---------------------------------------------------------------------------

/** Hard upper bound for stdin / file secret inputs (64 KiB). */
const MAX_SECRET_INPUT_BYTES = 64 * 1024;

function normalizeScheme(s: string): string {
  return s.replace(/^[a-z][a-z0-9+.-]*(?=:\/\/)/i, (m) => m.toLowerCase());
}

/**
 * Mask a user-supplied remote spec for safe error reporting:
 * - http(s):// and webrtc:// URLs go through maskRemoteUrl
 * - scheme-less `token@host:port` masks the leading token before `@`
 * - arbitrary non-URL strings return null so callers never echo raw secrets
 */
export function maskRemoteInput(input: string): string | null {
  if (/^(?:https?|webrtc):\/\//i.test(input)) return maskRemoteUrl(input);
  if (/^[^:@/\s]+@[^/\s]+/.test(input)) return input.replace(/^[^:@/\s]+@/, `${MASK}@`);
  return null;
}

async function readTextStream(
  stream: NodeJS.ReadableStream,
  label: string,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (stream === process.stdin && (process.stdin as { isTTY?: boolean }).isTTY) {
    return {
      ok: false,
      error: `${label}: stdin is a terminal — pipe input (e.g. printf '%s' "$TOK" | ay remote add ...) or use --token-file <path>`,
    };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_SECRET_INPUT_BYTES) {
      return { ok: false, error: `${label} exceeds ${MAX_SECRET_INPUT_BYTES} bytes` };
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf-8") };
}

async function readBoundedFile(
  filePath: string,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_SECRET_INPUT_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_SECRET_INPUT_BYTES) {
      return {
        ok: false,
        error: `token file '${filePath}' exceeds ${MAX_SECRET_INPUT_BYTES} bytes`,
      };
    }
    return { ok: true, text: buf.subarray(0, total).toString("utf-8") };
  } catch (e) {
    return {
      ok: false,
      error: `cannot read token file '${filePath}': ${(e as Error).message}`,
    };
  } finally {
    await handle?.close();
  }
}

function normalizeHttpBaseUrl(rawUrl: string): { url: string } | { error: string } {
  const normalized = normalizeScheme(rawUrl);
  if (isWebrtcSpec(normalized)) {
    return {
      error:
        "--token-stdin and --token-file are for HTTP(S) base URLs; use --url-stdin for a WebRTC share link",
    };
  }
  if (!/^https?:\/\//i.test(normalized)) {
    const safe = maskRemoteInput(rawUrl);
    return {
      error: safe
        ? `invalid HTTP(S) URL '${safe}' — expected https://host.example.test/ay`
        : "invalid HTTP(S) URL — expected https://host.example.test/ay",
    };
  }
  let u: URL;
  try {
    u = new URL(normalized);
  } catch {
    return {
      error: "invalid HTTP(S) URL — expected https://host.example.test/ay",
    };
  }
  if (parseShareUrl(normalized) !== null || u.username !== "" || u.password !== "") {
    return {
      error: `URL '${maskRemoteUrl(normalized)}' already contains a token — omit it from the URL when using --token-stdin or --token-file`,
    };
  }
  if (u.hash && u.hash !== "#") {
    return {
      error: `base URL '${u.origin}${u.pathname}' must not include a '#...' fragment when using --token-stdin or --token-file`,
    };
  }
  u.username = "";
  u.password = "";
  u.hash = "";
  u.search = "";
  u.pathname = u.pathname.replace(/\/index\.html$/, "/").replace(/\/+$/, "");
  return { url: u.toString().replace(/\/+$/, "") };
}

const REMOTE_ADD_HELP =
  `Usage: ay remote add <alias> <url> [--token-stdin | --token-file <path>]\n` +
  `       ay remote add <alias> --url-stdin\n\n` +
  `Save a remote server alias into ~/.agent-yes/remotes.yaml (mode 0600).\n\n` +
  `Options:\n` +
  `  --token-stdin          read the HTTP(S) bearer token from stdin (keeps it out of argv/ps)\n` +
  `  --token-file <path>    read the HTTP(S) bearer token from a file\n` +
  `  --url-stdin            read the full share URL or WebRTC link from stdin\n` +
  `  -h, --help             show this help\n\n` +
  `Examples:\n` +
  `  printf '%s' "$TOK" | ay remote add work https://host.example.test/ay --token-stdin\n` +
  `  ay remote add work https://host.example.test/ay --token-file /path/to/token\n` +
  `  printf '%s' "$URL" | ay remote add rtc --url-stdin\n`;

export async function cmdRemote(
  rest: string[],
  deps?: { stdin?: NodeJS.ReadableStream },
): Promise<number> {
  const sub = rest[0];

  if (sub === "-h" || sub === "--help") {
    process.stdout.write(
      `Usage: ay remote <subcommand>\n\n` +
        `Manage saved remote server aliases.\n\n` +
        `Subcommands:\n` +
        `  ay remote ls [--show-secrets]                                      list configured remotes\n` +
        `                                                                     (tokens are masked unless --show-secrets)\n` +
        `  ay remote add <alias> https://<host>/ay --token-stdin              read HTTP token from stdin (recommended)\n` +
        `  ay remote add <alias> https://<host>/ay --token-file <path>        read HTTP token from a file\n` +
        `  ay remote add <alias> --url-stdin                                  read share URL or WebRTC link from stdin\n` +
        `  ay remote add <alias> http://<token>@<host>:<port>                 add an http remote\n` +
        `  ay remote add <alias> webrtc://<room>:<token>@<host>               add a WebRTC share remote\n` +
        `  ay remote add <alias> https://agent-yes.com/w/#<room>:<token>      (share link form)\n` +
        `  ay remote add <alias> https://<host>/ay/#k=<token>                 (an \`ay share\` URL)\n` +
        `  ay remote rm <alias>                                               remove a remote\n\n` +
        `Once added, use the alias anywhere a keyword is accepted:\n` +
        `  ay ls   <alias>\n` +
        `  ay tail <alias>:<keyword>\n` +
        `  ay send <alias>:<keyword> "message"\n`,
    );
    return 0;
  }

  if (!sub || sub === "ls" || sub === "list" || sub.startsWith("-")) {
    const flags = sub && !sub.startsWith("-") ? rest.slice(1) : rest;
    const unknown = flags.filter((f) => f !== "--show-secrets");
    if (unknown.length) {
      process.stderr.write(
        `ay remote ls: unknown argument '${unknown[0]}' (only --show-secrets)\n`,
      );
      return 1;
    }
    const showSecrets = flags.includes("--show-secrets");
    const remotes = await readRemotes();
    if (remotes.size === 0) {
      process.stdout.write("no remotes configured\n");
      process.stderr.write(
        "\n" +
          "  ay remote add <alias> https://<host>/ay --token-stdin   # add a remote\n" +
          "  ay serve                                                # start server (prints token)\n",
      );
      return 0;
    }
    let masked = false;
    for (const [alias, cfg] of remotes) {
      const url = showSecrets ? cfg.url : maskRemoteUrl(cfg.url);
      // WebRTC remotes keep their secret inside the link and store no token.
      const token = cfg.token ? `\ttoken:${displayToken(cfg.token, showSecrets)}` : "";
      masked ||= url !== cfg.url || (!!cfg.token && !showSecrets);
      process.stdout.write(`${alias}\t${url}${token}\n`);
    }
    if (masked) process.stderr.write(`\n  ay remote ls --show-secrets   # reveal tokens\n`);
    return 0;
  }

  if (sub === "add") {
    const addArgs = rest.slice(1);
    if (addArgs.includes("-h") || addArgs.includes("--help")) {
      process.stdout.write(REMOTE_ADD_HELP);
      return 0;
    }
    let tokenStdin = false;
    let tokenFile: string | undefined;
    let urlStdin = false;
    const positional: string[] = [];
    for (let i = 0; i < addArgs.length; i++) {
      const a = addArgs[i]!;
      if (a === "--token-stdin") {
        tokenStdin = true;
      } else if (a === "--url-stdin") {
        urlStdin = true;
      } else if (a === "--token-file" || a.startsWith("--token-file=")) {
        if (tokenFile !== undefined) {
          process.stderr.write("ay remote add: --token-file given more than once\n");
          return 1;
        }
        const val = a === "--token-file" ? addArgs[++i] : a.slice("--token-file=".length);
        if (val === "-") {
          process.stderr.write(
            "ay remote add: --token-file '-' is not supported — use --token-stdin instead\n",
          );
          return 1;
        }
        if (!val || (a === "--token-file" && val.startsWith("-"))) {
          process.stderr.write("ay remote add: --token-file requires a file path\n");
          return 1;
        }
        tokenFile = val;
      } else if (a.startsWith("-")) {
        process.stderr.write(`ay remote add: unknown flag '${a}'\n`);
        return 1;
      } else {
        positional.push(a);
      }
    }
    if (tokenStdin && tokenFile !== undefined) {
      process.stderr.write("ay remote add: cannot combine --token-stdin and --token-file\n");
      return 1;
    }
    if (urlStdin && (tokenStdin || tokenFile !== undefined)) {
      process.stderr.write(
        "ay remote add: cannot combine --url-stdin with --token-stdin or --token-file\n",
      );
      return 1;
    }

    const alias = positional[0];
    let rawUrl: string | undefined = positional[1];
    if (urlStdin) {
      if (!alias || positional.length > 1) {
        process.stderr.write(
          "usage: ay remote add <alias> --url-stdin\n" +
            "  (--url-stdin reads the share URL or WebRTC link from stdin; omit <url>)\n",
        );
        return 1;
      }
      const readRes = await readTextStream(deps?.stdin ?? process.stdin, "URL from stdin");
      if (!readRes.ok) {
        process.stderr.write(`ay remote add: ${readRes.error}\n`);
        return 1;
      }
      const stdinUrl = readRes.text.trim();
      if (!stdinUrl) {
        process.stderr.write(
          "ay remote add: stdin was empty — expected a share URL or WebRTC link\n",
        );
        return 1;
      }
      if (/[\r\n]/.test(stdinUrl)) {
        process.stderr.write("ay remote add: URL from stdin must be a single line\n");
        return 1;
      }
      rawUrl = stdinUrl;
    } else if (!alias || !rawUrl || positional.length > 2) {
      process.stderr.write(
        "usage: ay remote add <alias> <url> [--token-stdin | --token-file <path>]\n" +
          "  example: printf '%s' \"$TOK\" | ay remote add work https://host.example.test/ay --token-stdin\n",
      );
      return 1;
    }

    if (tokenStdin || tokenFile !== undefined) {
      const base = normalizeHttpBaseUrl(rawUrl);
      if ("error" in base) {
        process.stderr.write(`ay remote add: ${base.error}\n`);
        return 1;
      }
      const readRes = tokenStdin
        ? await readTextStream(deps?.stdin ?? process.stdin, "token from stdin")
        : await readBoundedFile(tokenFile!);
      if (!readRes.ok) {
        process.stderr.write(`ay remote add: ${readRes.error}\n`);
        return 1;
      }
      const token = readRes.text.trim();
      if (!token) {
        process.stderr.write(
          tokenStdin
            ? "ay remote add: token from stdin is empty\n"
            : `ay remote add: token file '${tokenFile}' is empty\n`,
        );
        return 1;
      }
      if (/[\r\n]/.test(token)) {
        process.stderr.write("ay remote add: token must not contain newlines\n");
        return 1;
      }
      await writeRemoteAlias(alias, { url: base.url, token });
      process.stdout.write(`remote '${alias}' added → ${base.url}\n`);
      process.stderr.write(`\n  ay ls ${alias}            # list agents on ${alias}\n`);
      return 0;
    }

    const normalizedUrl = normalizeScheme(rawUrl);
    // WebRTC share links carry their own secret — store verbatim (scheme normalized).
    if (isWebrtcSpec(normalizedUrl)) {
      await writeRemoteAlias(alias, { url: normalizedUrl, token: "" });
      process.stdout.write(`remote '${alias}' added → ${maskRemoteUrl(normalizedUrl)} (webrtc)\n`);
      process.stderr.write(`\n  ay ls ${alias}            # list agents on ${alias}\n`);
      return 0;
    }
    const parsed = parseShareUrl(normalizedUrl);
    if (!parsed) {
      if (urlStdin) {
        process.stderr.write(
          "ay remote add: invalid URL from stdin — expected a share URL like https://host.example.test/ay/#k=<token> or a WebRTC link\n",
        );
      } else {
        const safe = maskRemoteInput(rawUrl);
        process.stderr.write(
          (safe
            ? `ay remote add: no token in '${safe}' — pass --token-stdin or --token-file <path>\n`
            : "ay remote add: invalid URL — pass https://host.example.test/ay with --token-stdin or --token-file <path>\n") +
            "  or a share URL like https://host.example.test/ay/#k=<token> (from `ay share`)\n",
        );
      }
      return 1;
    }
    const { url, token } = parsed;
    await writeRemoteAlias(alias, { url, token });
    process.stdout.write(`remote '${alias}' added → ${url}\n`);
    process.stderr.write(`\n  ay ls ${alias}            # list agents on ${alias}\n`);
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const alias = rest[1];
    if (!alias) {
      process.stderr.write("usage: ay remote rm <alias>\n");
      return 1;
    }
    const remotes = await readRemotes();
    if (!remotes.has(alias)) {
      process.stderr.write(`remote '${alias}' not found\n`);
      return 1;
    }
    await deleteRemoteAlias(alias);
    process.stdout.write(`remote '${alias}' removed\n`);
    return 0;
  }

  process.stderr.write(`ay remote: unknown subcommand '${sub}'\n`);
  process.stderr.write(
    "  ay remote ls                                           # list configured remotes\n" +
      "  ay remote add <alias> http://<token>@<host>:<port>   # add a remote\n" +
      "  ay remote rm <alias>                                  # remove a remote\n",
  );
  return 1;
}

/**
 * Default alias for a share URL: the machine's short name. Call only on a link
 * that already parsed (a webrtc link or `parseShareUrl` hit) — it assumes a
 * valid URL and throws otherwise.
 */
export function defaultConnectAlias(link: string): string {
  const w = parseWebrtcLink(link);
  if (w) return `webrtc-${w.room.slice(0, 8)}`;
  const host = new URL(link).hostname;
  // box.tailnet.ts.net → box; 192.168.1.5 → 192-168-1-5
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host.replace(/[.:]/g, "-");
  return host.split(".")[0] || host;
}

// ay connect <share-url> [alias] — the CLI half of `ay share`: the same URL that
// opens the web console is saved as a remote alias here (after a reachability
// check), so `ay ls <alias>` / `ay tail <alias>:<kw>` work from this machine.
export async function cmdConnect(rest: string[]): Promise<number> {
  const positional = rest.filter((a) => !a.startsWith("-"));
  const [link, aliasArg] = positional;
  if (!link || rest.includes("-h") || rest.includes("--help")) {
    process.stdout.write(
      `Usage: ay connect <share-url> [alias]\n\n` +
        `Save another machine's \`ay share\` URL as a remote, so this CLI can drive it.\n` +
        `The same URL opens that machine's web console in a browser.\n\n` +
        `  ay connect 'https://box.tailnet.ts.net/ay/#k=<token>'      # tailscale\n` +
        `  ay connect 'http://192.168.1.5:7432/#k=<token>'           # lan\n` +
        `  ay connect 'https://agent-yes.com/w/#<room>:<secret>' box  # webrtc\n\n` +
        `alias defaults to the host's short name. Then:\n` +
        `  ay ls <alias>        ay tail <alias>:<keyword>        ay send <alias>:<keyword> "msg"\n`,
    );
    return link ? 0 : 1;
  }
  // Recognise the link BEFORE naming it: defaultConnectAlias parses it as a URL,
  // so deriving the alias first turned a scheme-less paste
  // (`box.ts.net/ay/#k=…`) into a bare "Invalid URL" and buried the message
  // below, which is the one that explains the actual mistake.
  const webrtc = isWebrtcSpec(link);
  const parsed = webrtc ? null : parseShareUrl(link);
  if (!webrtc && !parsed) {
    process.stderr.write(
      `ay connect: not a share URL: '${link}' — expected https://<host>/ay/#k=<token>\n` +
        `  (quote it: the # starts a comment in most shells)\n`,
    );
    return 1;
  }
  const alias = aliasArg ?? defaultConnectAlias(link);

  if (!parsed) {
    // A host link carries the room's join secret, which a viewer never needs:
    // save the view part only.
    await writeRemoteAlias(alias, {
      url: hasJoinSecret(link) ? (toWebrtcUrl(link) ?? link) : link,
      token: "",
    });
  } else {
    try {
      const r = await ownFetch(`${parsed.url}/api/version`, {
        headers: { Authorization: `Bearer ${parsed.token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (r.status === 401 || r.status === 403) {
        process.stderr.write(`ay connect: ${parsed.url} rejected the token (HTTP ${r.status})\n`);
        return 1;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      process.stderr.write(
        `ay connect: warning: ${parsed.url} is not reachable right now (${(e as Error).message}) — saving anyway\n`,
      );
    }
    await writeRemoteAlias(alias, parsed);
  }
  process.stdout.write(`connected '${alias}'\n`);
  process.stderr.write(
    `\n  ay ls ${alias}                  # list its agents\n` +
      `  ay tail ${alias}:<keyword>       # read one\n` +
      `  ay remote rm ${alias}            # forget it\n`,
  );
  return 0;
}
