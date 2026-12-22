/**
 * Per-CLI knowledge for `ay box`: which full-permission flag to add, where the
 * CLI keeps its login on the host and inside the box, how to strip a login
 * down to the short-lived access token, and how the host refreshes it.
 *
 * Inside the box every CLI keeps its writable state in a per-folder volume at
 * /var/lib/ay-box/state/<cli>; its credential file there is a symlink into the
 * read-only staging mount /run/ay-box/creds/<cli>/, which the host re-copies
 * when its own login changes.
 */
import os from "node:os";
import path from "node:path";
import type { CredentialSource } from "./prefs.ts";

export const STATE_ROOT = "/var/lib/ay-box/state";
export const CREDS_ROOT = "/run/ay-box/creds";
export const CTL_ROOT = "/run/ay-box/ctl";

export interface BoxCliSpec {
  name: string;
  /** Executable name inside the box. */
  binary: string;
  /** The CLI's own full-permission flag(s). */
  yoloArgs: string[];
  /** Flags that mean the same thing; dropped from user args so they are not doubled. */
  yoloAliases: string[];
  /** Container env (state dir pointers etc). */
  env: Record<string, string>;
  /** Credential file name, both in staging and in the CLI's state dir. */
  credFile: string;
  /** Candidate host locations, most authoritative first. */
  hostCredentialCandidates(
    platform: NodeJS.Platform,
    home: string,
    user: string,
  ): CredentialSource[];
  /** Copy that is safe to hand to the box: no refresh token. Throws when unusable. */
  strip(raw: string): string;
  /** Access-token expiry (ms epoch) if the credential says; undefined = long-lived/unknown. */
  expiresAt(raw: string): number | undefined;
  /** Host command that makes the CLI refresh its login (best-effort). */
  refreshCommand: string[];
  /**
   * Does the CLI pick up a re-staged credential without a restart? Measured for
   * claude (it re-reads the file after a 401). When false, a run that fails
   * after the host login changed is restarted once (see run.ts).
   */
  rereadsCredential: boolean;
  /** bash snippet run as root in the entrypoint; $BOX_UID/$BOX_GID are set. */
  prepare: string;
  /** Dockerfile RUN body that installs the CLI system-wide when the base image lacks it. */
  install: string;
}

const jsonOf = (raw: string, what: string): Record<string, unknown> => {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error(`${what}: not valid JSON`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new Error(`${what}: not a JSON object`);
  return v as Record<string, unknown>;
};

/**
 * Claude Code: `.credentials.json` = `{ claudeAiOauth: { accessToken, refreshToken?,
 * expiresAt?, scopes, subscriptionType?, rateLimitTier? }, mcpOAuth?: {...} }`.
 * Keep only the Claude login's access-token fields; drop the refresh token and
 * every other top-level entry (MCP server logins carry their own refresh tokens).
 */
export function stripClaudeCredential(raw: string): string {
  const o = jsonOf(raw, "claude credential");
  const oauth = o.claudeAiOauth as Record<string, unknown> | undefined;
  if (
    !oauth ||
    typeof oauth !== "object" ||
    typeof oauth.accessToken !== "string" ||
    !oauth.accessToken
  )
    throw new Error(
      "claude credential: no claudeAiOauth.accessToken (log in on the host with `claude`)",
    );
  const keep = ["accessToken", "expiresAt", "scopes", "subscriptionType", "rateLimitTier"];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (oauth[k] !== undefined) out[k] = oauth[k];
  return JSON.stringify({ claudeAiOauth: out });
}

function claudeExpiresAt(raw: string): number | undefined {
  try {
    const e = (jsonOf(raw, "claude").claudeAiOauth as Record<string, unknown> | undefined)
      ?.expiresAt;
    return typeof e === "number" && e > 0 ? e : undefined;
  } catch {
    return undefined;
  }
}

/** `exp` (seconds) of a JWT, as ms epoch. Signature not checked — only used to schedule a refresh. */
export function jwtExpiryMs(jwt: unknown): number | undefined {
  if (typeof jwt !== "string") return undefined;
  const part = jwt.split(".")[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Codex: `auth.json` = `{ auth_mode, OPENAI_API_KEY, tokens: { id_token, access_token,
 * refresh_token, account_id, ... }, last_refresh }`. The refresh token is blanked
 * (codex requires the key to exist), and `last_refresh` is set to now so the box
 * does not try a refresh it cannot complete; the host remains the only refresher.
 */
export function stripCodexCredential(raw: string, now = new Date()): string {
  const o = jsonOf(raw, "codex credential");
  const tokens = o.tokens as Record<string, unknown> | undefined | null;
  const hasKey = typeof o.OPENAI_API_KEY === "string" && o.OPENAI_API_KEY.length > 0;
  if (!hasKey && (!tokens || typeof tokens.access_token !== "string"))
    throw new Error(
      "codex credential: no tokens.access_token or OPENAI_API_KEY (run `codex login` on the host)",
    );
  const out: Record<string, unknown> = { ...o };
  if (tokens && typeof tokens === "object") {
    out.tokens = { ...tokens, refresh_token: "" };
    out.last_refresh = now.toISOString();
  }
  return JSON.stringify(out);
}

function codexExpiresAt(raw: string): number | undefined {
  try {
    const t = jsonOf(raw, "codex").tokens as Record<string, unknown> | undefined;
    return jwtExpiryMs(t?.access_token);
  } catch {
    return undefined;
  }
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Entrypoint snippet: per-CLI state dir in the volume + credential symlink + optional seed files. */
function prepareSnippet(cli: string, credFile: string, seeds: Record<string, string>): string {
  const dir = `${STATE_ROOT}/${cli}`;
  return [
    `install -d -o "$BOX_UID" -g "$BOX_GID" -m 700 ${dir}`,
    // The volume persists across runs of this folder: whatever is at the
    // credential path now (a file a previous run wrote, a planted link) is
    // replaced by a link into this run's read-only staging mount.
    `rm -rf ${dir}/${credFile}`,
    `ln -s ${CREDS_ROOT}/${cli}/${credFile} ${dir}/${credFile}`,
    `chown -h "$BOX_UID:$BOX_GID" ${dir}/${credFile}`,
    ...Object.entries(seeds).flatMap(([file, body]) => [
      `if [ ! -s ${dir}/${file} ]; then printf '%s\\n' ${sh(body)} > ${dir}/${file}; chown "$BOX_UID:$BOX_GID" ${dir}/${file}; chmod 600 ${dir}/${file}; fi`,
    ]),
  ].join("\n");
}

const CLAUDE: BoxCliSpec = {
  name: "claude",
  binary: "claude",
  yoloArgs: ["--dangerously-skip-permissions"],
  yoloAliases: ["--dangerously-skip-permissions"],
  env: {
    CLAUDE_CONFIG_DIR: `${STATE_ROOT}/claude`,
    DISABLE_AUTOUPDATER: "1",
  },
  credFile: ".credentials.json",
  hostCredentialCandidates(platform, home, user) {
    const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
    const file: CredentialSource = {
      kind: "file",
      path: path.join(configDir, ".credentials.json"),
    };
    // macOS keeps the live login in the login Keychain; the file is a fallback.
    return platform === "darwin"
      ? [{ kind: "keychain", service: "Claude Code-credentials", account: user }, file]
      : [file];
  },
  strip: stripClaudeCredential,
  expiresAt: claudeExpiresAt,
  refreshCommand: ["claude", "auth", "status"],
  rereadsCredential: true,
  prepare: prepareSnippet("claude", ".credentials.json", {
    ".claude.json": JSON.stringify({
      hasCompletedOnboarding: true,
      bypassPermissionsModeAccepted: true,
      projects: { "/work": { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    }),
    "settings.json": JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  }),
  install: [
    "command -v claude >/dev/null 2>&1 || {",
    "  curl -fsSL https://claude.ai/install.sh | HOME=/opt/claude bash",
    "  && cp -L /opt/claude/.local/bin/claude /usr/local/bin/claude && rm -rf /opt/claude; }",
  ].join(" "),
};

const CODEX: BoxCliSpec = {
  name: "codex",
  binary: "codex",
  yoloArgs: ["--dangerously-bypass-approvals-and-sandbox"],
  yoloAliases: ["--dangerously-bypass-approvals-and-sandbox", "--yolo"],
  env: { CODEX_HOME: `${STATE_ROOT}/codex` },
  credFile: "auth.json",
  hostCredentialCandidates(_platform, home) {
    const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
    return [{ kind: "file", path: path.join(codexHome, "auth.json") }];
  },
  strip: (raw) => stripCodexCredential(raw),
  expiresAt: codexExpiresAt,
  refreshCommand: ["codex", "login", "status"],
  rereadsCredential: false,
  prepare: prepareSnippet("codex", "auth.json", {
    "config.toml": ['[projects."/work"]', 'trust_level = "trusted"'].join("\n"),
  }),
  install: [
    "command -v codex >/dev/null 2>&1 || {",
    '  case "$(uname -m)" in aarch64|arm64) a=aarch64 ;; *) a=x86_64 ;; esac',
    '  && u="https://github.com/openai/codex/releases/latest/download"',
    '  && curl -fsSL "$u/codex-$a-unknown-linux-musl.tar.gz" | tar -xz -C /tmp',
    '  && install -m 755 "/tmp/codex-$a-unknown-linux-musl" /usr/local/bin/codex',
    // Optional helper codex looks for next to itself (code mode); best-effort.
    '  && { curl -fsSL "$u/codex-code-mode-host-$a-unknown-linux-musl.tar.gz" | tar -xz -C /tmp',
    '       && install -m 755 "/tmp/codex-code-mode-host-$a-unknown-linux-musl" /usr/local/bin/codex-code-mode-host || true; }',
    "  && rm -f /tmp/codex-*; }",
  ].join(" "),
};

export const BOX_CLIS: Record<string, BoxCliSpec> = { claude: CLAUDE, codex: CODEX };

export function boxCliSpec(name: string): BoxCliSpec | undefined {
  return Object.hasOwn(BOX_CLIS, name) ? BOX_CLIS[name] : undefined;
}

/**
 * Args for the boxed CLI: its full-permission flag first, then the user's (or
 * the ay runner's) args with any duplicate of that flag removed. Order of every
 * other arg is preserved exactly — prompts, `--` and values pass through.
 */
export function boxedArgs(spec: BoxCliSpec, args: string[]): string[] {
  const dd = args.indexOf("--");
  const head = dd < 0 ? args : args.slice(0, dd);
  const tail = dd < 0 ? [] : args.slice(dd);
  return [...spec.yoloArgs, ...head.filter((a) => !spec.yoloAliases.includes(a)), ...tail];
}

export function hostUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? "";
  }
}
