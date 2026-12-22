import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { agentYesHome } from "./agentYesHome.ts";
import { openInBrowser } from "./openBrowser.ts";

export const OFFICIAL_AUTH_URL = "https://agent-yes.com";

export const DEFAULT_LOCAL_CANDIDATES = [
  "https://agent-yes.localhost",
  "http://localhost:7432",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:8787",
] as const;

export interface AuthState {
  url: string;
  token?: string;
  loggedInAt: string;
}

export interface LocalDeployment {
  url: string;
  label: string;
}

export function authFilePath(home = agentYesHome()): string {
  return path.join(home, "auth.json");
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("Deployment URL cannot be empty");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function readAuthState(home = agentYesHome()): AuthState | null {
  const file = authFilePath(home);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AuthState>;
    if (typeof parsed.url !== "string" || !parsed.url) return null;
    return {
      url: parsed.url,
      token: typeof parsed.token === "string" && parsed.token ? parsed.token : undefined,
      loggedInAt:
        typeof parsed.loggedInAt === "string" ? parsed.loggedInAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeAuthState(state: AuthState, home = agentYesHome()): string {
  mkdirSync(home, { recursive: true });
  const file = authFilePath(home);
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
  return file;
}

export function clearAuthState(home = agentYesHome()): boolean {
  const file = authFilePath(home);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

export type ProbeFn = (url: string, timeoutMs: number) => Promise<boolean>;

export async function defaultProbe(url: string, timeoutMs = 400): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "HEAD", signal: controller.signal });
    return res.status > 0 && res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverLocalDeployments(
  candidates: readonly string[] = DEFAULT_LOCAL_CANDIDATES,
  probe: ProbeFn = defaultProbe,
  timeoutMs = 400,
): Promise<LocalDeployment[]> {
  const results = await Promise.all(
    candidates.map(async (url) => {
      const ok = await probe(url, timeoutMs);
      return ok ? { url, label: `Local (${url})` } : null;
    }),
  );
  return results.filter((item): item is LocalDeployment => item !== null);
}

export interface LoginOptions {
  official?: boolean;
  local?: boolean;
  url?: string;
  token?: string;
  noOpen?: boolean;
  json?: boolean;
}

export interface LoginDeps {
  home?: string;
  probe?: ProbeFn;
  prompt?: (question: string) => Promise<string>;
  open?: (url: string) => Promise<void> | void;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  isTTY?: boolean;
}

export async function resolveLoginTarget(
  opts: LoginOptions,
  deps: Pick<LoginDeps, "probe" | "prompt" | "stdout" | "isTTY"> = {},
): Promise<string> {
  if (opts.url) return normalizeBaseUrl(opts.url);
  if (opts.official) return OFFICIAL_AUTH_URL;

  const locals = await discoverLocalDeployments(DEFAULT_LOCAL_CANDIDATES, deps.probe);
  if (opts.local) {
    if (locals.length === 0) {
      throw new Error(
        "No local agent-yes deployment detected on localhost. Pass --url <url> to specify one.",
      );
    }
    return locals[0].url;
  }

  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTTY && !deps.prompt) {
    return OFFICIAL_AUTH_URL;
  }

  const choices: Array<{ label: string; url: string | null }> = [
    { label: `Official (${OFFICIAL_AUTH_URL})`, url: OFFICIAL_AUTH_URL },
    ...locals.map((loc) => ({ label: loc.label, url: loc.url })),
    { label: "Other (enter custom URL)", url: null },
  ];

  out("Choose an agent-yes deployment to log in to:");
  choices.forEach((choice, idx) => {
    out(`  ${idx + 1}) ${choice.label}`);
  });

  const ask =
    deps.prompt ??
    (async (q: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    });

  const answer = (await ask(`Select [1-${choices.length}] (default 1): `)).trim();
  const index = answer === "" ? 0 : Number.parseInt(answer, 10) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= choices.length) {
    throw new Error(`Invalid selection: ${answer}`);
  }

  const picked = choices[index];
  if (picked.url) return picked.url;

  const custom = (await ask("Enter deployment URL (e.g. https://ay.example.com): ")).trim();
  return normalizeBaseUrl(custom);
}

function parseFlags(args: string[]): {
  sub: string | undefined;
  opts: LoginOptions;
  show: boolean;
  help: boolean;
} {
  let sub: string | undefined;
  const opts: LoginOptions = {};
  let show = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      help = true;
    } else if (a === "--official") {
      opts.official = true;
    } else if (a === "--local") {
      opts.local = true;
    } else if (a === "--no-open") {
      opts.noOpen = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--show") {
      show = true;
    } else if (a === "--url" && args[i + 1]) {
      opts.url = args[++i];
    } else if (a.startsWith("--url=")) {
      opts.url = a.slice("--url=".length);
    } else if (a === "--token" && args[i + 1]) {
      opts.token = args[++i];
    } else if (a.startsWith("--token=")) {
      opts.token = a.slice("--token=".length);
    } else if (!a.startsWith("-") && !sub) {
      sub = a;
    }
  }
  return { sub, opts, show, help };
}

function authHelp(): string {
  return [
    "Usage: ay auth <login|status|logout> [options]",
    "",
    "Commands:",
    "  ay auth login   Log in to official agent-yes.com, a local localhost deployment, or a custom URL",
    "  ay auth status  Show the active deployment URL and login status",
    "  ay auth logout  Clear saved auth credentials",
    "",
    "Options (login):",
    "  --official       Use https://agent-yes.com without prompting",
    "  --local          Use the first detected localhost deployment",
    "  --url <URL>      Use a specific self-hosted deployment URL",
    "  --token <TOKEN>  Save an auth token directly (non-interactive)",
    "  --no-open        Print the login URL without opening a browser",
    "  --json           Output JSON",
  ].join("\n");
}

export async function cmdAuth(args: string[], deps: LoginDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const home = deps.home ?? agentYesHome();
  const { sub, opts, show, help } = parseFlags(args);

  if (help || !sub) {
    out(authHelp());
    return 0;
  }

  if (sub === "login") {
    try {
      const baseUrl = await resolveLoginTarget(opts, {
        probe: deps.probe,
        prompt: deps.prompt,
        stdout: opts.json ? () => {} : out,
        isTTY: deps.isTTY,
      });
      const loginUrl = `${baseUrl}/login`;
      const state: AuthState = {
        url: baseUrl,
        token: opts.token,
        loggedInAt: new Date().toISOString(),
      };
      const file = writeAuthState(state, home);
      if (!opts.noOpen && !opts.token) {
        try {
          if (deps.open) {
            await deps.open(loginUrl);
          } else {
            openInBrowser(loginUrl);
          }
        } catch {
          // Best-effort browser open
        }
      }
      if (opts.json) {
        out(
          JSON.stringify({
            url: baseUrl,
            loginUrl,
            saved: file,
            authenticated: Boolean(opts.token),
          }),
        );
      } else {
        out(`Deployment: ${baseUrl}`);
        if (opts.token) {
          out(`Saved credentials to ${file}`);
        } else {
          out(`Open in browser to finish login: ${loginUrl}`);
          out(`Saved deployment target to ${file}`);
        }
      }
      return 0;
    } catch (e) {
      err(`ay auth login: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  if (sub === "status") {
    const state = readAuthState(home);
    if (opts.json) {
      out(
        JSON.stringify(
          state
            ? {
                loggedIn: true,
                url: state.url,
                token: show ? state.token : state.token ? "***" : undefined,
                loggedInAt: state.loggedInAt,
              }
            : { loggedIn: false },
        ),
      );
      return 0;
    }
    if (!state) {
      out("Not logged in. Run `ay auth login` to choose a deployment.");
      return 0;
    }
    out(`deployment: ${state.url}`);
    out(`token:      ${state.token ? (show ? state.token : "***") : "(browser session)"}`);
    out(`updated:    ${state.loggedInAt}`);
    return 0;
  }

  if (sub === "logout") {
    const removed = clearAuthState(home);
    out(removed ? "Logged out (cleared saved auth state)." : "Not logged in.");
    return 0;
  }

  err(`ay auth: unknown subcommand '${sub}'. Run 'ay auth --help'.`);
  return 1;
}
