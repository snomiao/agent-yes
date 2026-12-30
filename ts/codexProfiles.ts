import { programInPath } from "./windowsPrograms.ts";
import { ownEnv, ownValue } from "./ownEnv.ts";
import { matchProfile } from "./profileSelector.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { lock } from "proper-lockfile";

type Kind = "chatgpt" | "apiKey";
export type CodexProfile = {
  alias: string;
  useEmailAsName?: boolean;
  kind: Kind;
  email?: string;
  userId?: string;
  home: string;
};
type Registry = { selected: string | null; profiles: CodexProfile[] };
type Window = {
  usedPercent?: number;
  resetsAt?: number;
  windowDurationMins?: number;
};
type Snapshot = { primary?: Window; secondary?: Window };
const registryFile = () => path.join(homedir(), ".config", "agent-yes", "codex-profiles.json");
const validEmail = (s: string) => /^[^\s@]+@[^\s@]+$/.test(s);
const validAlias = (s: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(s);
const help = [
  "ay auth profiles codex login [ALIAS] [--device-auth]  Sign in to a new home. Defaults to the login email.",
  "ay auth profiles codex save [ALIAS]  Save the current login. Defaults to its email.",
  "ay auth profiles codex add [--current]  Same as save. API keys require an alias.",
  "ay auth profiles codex add ALIAS [--current | --home ABSOLUTE_DIR | --api-key | --from QUERY] [--email LABEL]",
  "--api-key reads a key from stdin via codex login. API-key profiles are local only.",
  "--from shares an API-key profile's Codex home. --email is an optional lookup label for API keys.",
  "ay auth profiles codex list [--json] [--show-email]",
  "ay auth profiles codex show QUERY [--json] [--show-email]",
  "ay auth profiles codex update QUERY NEW_ALIAS",
  "ay auth profiles codex switch QUERY | switch --reset",
  "ay auth profiles codex usage [QUERY] [--json]",
  "ay auth profiles codex remove QUERY",
  "add ALIAS starts a new login. Use save ALIAS to name the current login.",
  "QUERY must match a single email or alias, ignoring case. Removal only unregisters.",
  "ay --profile=QUERY codex [--profile=CONFIG]  |  ay --profile=QUERY codex-cloud [--env ID]",
].join("\n");

async function readRegistry(file: string): Promise<Registry> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { selected: null, profiles: [] };
    throw new Error("Cannot read Codex profile registry");
  }
  try {
    const r: Registry = JSON.parse(raw);
    if (
      !(r.selected === null || typeof r.selected === "string") ||
      !r.profiles.every(
        (a) =>
          typeof a.alias === "string" &&
          validAlias(a.alias) &&
          path.isAbsolute(a.home) &&
          (a.email === undefined || (typeof a.email === "string" && validEmail(a.email))) &&
          (a.kind === "apiKey"
            ? a.userId === undefined
            : a.kind === "chatgpt" && a.email && typeof a.userId === "string" && a.userId),
      )
    )
      throw new Error();
    return r;
  } catch {
    throw new Error("Invalid Codex profile registry");
  }
}

export function matchCodexProfile(registry: Registry, query?: string) {
  return matchProfile(registry, query, "Codex");
}

const conflicts = ["CODEX_ACCESS_TOKEN", "CODEX_API_KEY", "CODEX_SQLITE_HOME", "OPENAI_API_KEY"];
// Node omits undefined variables when spawning. A login must use the
// selected home independently of ambient key and state overrides.
const withoutOverrides = Object.fromEntries(conflicts.map((key) => [key, undefined]));

// Speak only the account methods. Do not log the server stream, login details
// or browser sign-in flow. Opening a thread is unnecessary.
async function inspect(
  home: string,
  limits = false,
): Promise<{
  kind: Kind;
  email?: string;
  userId?: string;
  windows?: Snapshot;
}> {
  const child = spawn(programInPath("codex"), ["app-server", "--listen", "stdio://"], {
    cwd: home,
    env: { ...ownEnv(), ...withoutOverrides, CODEX_HOME: home },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 12000);
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (method: string, params: object, id?: number) =>
    child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  let login: Pick<CodexProfile, "email" | "userId"> | undefined;
  try {
    send("initialize", { clientInfo: { name: "agent-yes", version: "1" } }, 1);
    for await (const line of lines) {
      const { id, result } = JSON.parse(line);
      if (id === 1 && result) {
        send("initialized", {});
        send("account/read", { refreshToken: false }, 2);
      } else if (id === 2) {
        if (result?.account?.type === "apiKey") return { kind: "apiKey" };
        const email = result?.account?.email;
        if (
          result?.account?.type !== "chatgpt" ||
          typeof email !== "string" ||
          !validEmail(email) ||
          typeof result.userId !== "string" ||
          !result.userId
        )
          break;
        login = { email, userId: result.userId };
        if (!limits) return { kind: "chatgpt", ...login, windows: undefined };
        send("account/rateLimits/read", {}, 3);
      } else if (id === 3) {
        if (!login || !result?.rateLimits) break;
        return {
          kind: "chatgpt",
          ...login,
          windows: result.rateLimits as Snapshot,
        };
      }
    }
  } catch {
    // Malformed replies may contain private data.
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
  throw new Error(
    limits ? "Codex quota unavailable" : "Could not verify a signed-in Codex profile",
  );
}

async function verified(a: CodexProfile, usage = false) {
  if (a.home.includes("$") || (await realpath(a.home).catch(() => null)) !== a.home)
    throw new Error("Invalid or moved Codex home");
  const info = await inspect(a.home, usage);
  if (
    a.kind !== info.kind ||
    (a.kind === "chatgpt" &&
      (a.userId !== info.userId || a.email?.toLowerCase() !== info.email?.toLowerCase()))
  )
    throw new Error("Selected Codex login has changed. Check ay auth profiles codex list");
  return info.windows;
}

export async function selectCodexProfile(
  cli: string,
  query: string | undefined,
  binary: string | undefined,
  env: NodeJS.ProcessEnv,
  config: NodeJS.ProcessEnv = {},
  file = registryFile(),
) {
  if (cli !== "codex" && cli !== "codex-cloud") {
    if (query !== undefined) throw new Error("--profile requires codex or codex-cloud");
    return;
  }
  const a = matchCodexProfile(await readRegistry(file), query);
  if (!a) return;
  if (cli === "codex-cloud" && a.kind === "apiKey")
    throw new Error("Codex Cloud requires a ChatGPT profile. API keys are local only");
  if ((binary ?? cli) !== "codex") throw new Error("Named profiles require the codex binary");
  for (const key of conflicts)
    if (env[key] !== undefined || config[key] !== undefined)
      throw new Error("Conflicting " + key + " with named login. Unset it for this launch");
  await verified(a);
  return a;
}

function checkAlias(r: Registry, name: string) {
  if (!validAlias(name))
    throw new Error("Use a short profile alias with letters, digits, hyphens or underscores");
  if (r.profiles.some((a) => a.alias.toLowerCase() === name.toLowerCase()))
    throw new Error("Codex alias already registered");
}
async function add(
  alias: string,
  registry: Registry,
  options: {
    current?: boolean;
    home?: string;
    "api-key"?: boolean;
    "device-auth"?: boolean;
    from?: string;
    email?: string;
  },
): Promise<CodexProfile> {
  const { current, home: dir, "api-key": key, from, email: label } = options;
  if ([current, dir !== undefined, key, from !== undefined].filter(Boolean).length > 1)
    throw new Error("Choose only one login source");
  if (label !== undefined && !validEmail(label)) throw new Error("Invalid email label");
  if (from !== undefined) {
    const source = matchCodexProfile(registry, from)!;
    if (source.kind !== "apiKey") throw new Error("--from requires an API-key profile");
    await verified(source);
    return { alias, home: source.home, kind: "apiKey", email: label };
  }
  if (key && process.stdin.isTTY) throw new Error("Pipe the API key to stdin");
  if (label && !key && !current && !dir) throw new Error("--email is only for API keys");
  if (dir !== undefined && (current || !path.isAbsolute(dir)))
    throw new Error("Choose --current or --home ABSOLUTE_DIR");
  const base = current ? ownValue("CODEX_HOME") || path.join(homedir(), ".codex") : dir;
  // Separate random paths let removal preserve the old login even when an
  // operator later reuses the alias for a different account.
  const target = base ?? path.join(homedir(), ".codex-profiles", randomUUID());
  if (!base) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    const code = await new Promise<number | null>((resolve, reject) => {
      const args = ["login"];
      if (key) args.push("--with-api-key");
      if (options["device-auth"]) args.push("--device-auth");
      spawn(programInPath("codex"), args, {
        cwd: target,
        env: { ...ownEnv(), ...withoutOverrides, CODEX_HOME: target },
        stdio: key ? ["inherit", "ignore", "ignore"] : "inherit",
      })
        .once("error", reject)
        .once("exit", resolve);
    });
    if (code !== 0) throw new Error("Codex login did not finish");
  }
  const home = await realpath(target).catch(() => {
    throw new Error("Codex home does not exist");
  });
  const { kind, email, userId } = await inspect(home);
  if (key && kind !== "apiKey") throw new Error("Codex did not register the API key");
  if (label && kind !== "apiKey") throw new Error("--email is only for API keys");
  return { alias, home, kind, email: email ?? label, userId };
}

export async function cmdCodexProfiles(
  args: string[],
  out: (s: string) => void,
  file = registryFile(),
) {
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      home: { type: "string" },
      "api-key": { type: "boolean" },
      "device-auth": { type: "boolean" },
      email: { type: "string" },
      from: { type: "string" },
      current: { type: "boolean" },
      reset: { type: "boolean" },
      json: { type: "boolean" },
      "show-email": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [verb = "list", q, next] = positionals;
  if (v.help || verb === "help") {
    out(help);
    return 0;
  }
  const existing = await readRegistry(file);
  const names = new Map([
    ["ls", "list"],
    ["get", "show"],
    ["create", "add"],
    ["login", "add"],
    ["rename", "update"],
    ["delete", "remove"],
    ["rm", "remove"],
  ]);
  const op = verb === "save" ? "add" : (names.get(verb) ?? verb);
  if (verb === "save" || (verb === "add" && q === undefined)) v.current = true;
  const emailName = op === "add" && (v.current || verb === "login") && q === undefined;
  const expected =
    emailName || op === "list" || (op === "switch" && v.reset)
      ? 0
      : op === "update"
        ? 2
        : op === "usage" && !q
          ? 0
          : 1;
  if (
    !["list", "show", "usage", "add", "switch", "update", "remove"].includes(op) ||
    Math.max(0, positionals.length - 1) !== expected ||
    ((op !== "add" || verb === "login") &&
      (v.home !== undefined ||
        v.current ||
        v["api-key"] ||
        v.email !== undefined ||
        v.from !== undefined)) ||
    (v["device-auth"] && verb !== "login") ||
    (op !== "switch" && v.reset)
  )
    throw new Error(help);
  if (["list", "show", "usage"].includes(op)) {
    const result: {
      alias: string;
      name?: string;
      kind: Kind;
      selected: boolean;
      email?: string;
      windows?: {
        name: string;
        usedPercent: number;
        resetsAt: number | null;
        minutes: number | null;
      }[];
    }[] = [];
    for (const a of q === undefined ? existing.profiles : [matchCodexProfile(existing, q)!]) {
      const row = {
        alias: a.alias,
        kind: a.kind,
        selected: existing.selected === a.alias,
        ...(v["show-email"] ? { email: a.email, name: a.useEmailAsName ? a.email : a.alias } : {}),
      };
      if (op !== "usage") {
        result.push(row);
        continue;
      }
      const limits = a.kind === "apiKey" ? undefined : await verified(a, true);
      const windows = ["primary", "secondary"].flatMap((key) => {
        const w = limits?.[key as keyof Snapshot];
        return typeof w?.usedPercent === "number"
          ? [
              {
                name: key,
                usedPercent: w.usedPercent,
                resetsAt: typeof w.resetsAt === "number" ? w.resetsAt : null,
                minutes: typeof w.windowDurationMins === "number" ? w.windowDurationMins : null,
              },
            ]
          : [];
      });
      result.push({ ...row, windows });
    }
    if (v.json) out(JSON.stringify(result));
    else if (!result.length) out("No registered Codex profiles");
    else
      for (const a of result)
        out(
          (a.selected ? "* " : "  ") +
            (a.name ?? a.alias) +
            "  " +
            a.kind +
            (a.email && a.name !== a.email ? "  " + a.email : "") +
            (a.windows
              ? "  " +
                (a.windows
                  .map(
                    (w) =>
                      w.name +
                      " " +
                      w.usedPercent +
                      "% used" +
                      (w.resetsAt ? " until " + new Date(w.resetsAt * 1000).toISOString() : ""),
                  )
                  .join(", ") || "quota unavailable")
              : ""),
        );
    return 0;
  }
  // The registry already indexes email. Keep the public alias safe for
  // process metadata, legacy readers, logs and the shared console.
  let candidate: CodexProfile | undefined;
  if (op === "add") {
    const alias = q ?? "profile-" + randomUUID().slice(0, 12);
    checkAlias(existing, alias);
    candidate = await add(alias, existing, v);
    if (emailName) {
      if (candidate.kind !== "chatgpt" || !candidate.email)
        throw new Error("No account email available. Use ay auth profiles codex save ALIAS");
      candidate.useEmailAsName = true;
    }
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const release = await lock(file, { realpath: false, retries: 3 });
  try {
    const r = await readRegistry(file);
    if (candidate) {
      if (candidate.useEmailAsName) {
        const { home, email, userId } = candidate;
        const matches = r.profiles.filter((a) => a.email?.toLowerCase() === email?.toLowerCase());
        if (matches.length === 1 && matches[0]!.home === home && matches[0]!.userId === userId) {
          out("Current Codex login already saved as " + matches[0]!.alias);
          return 0;
        }
        if (matches.length)
          throw new Error("Email already registered. Use a distinct alias for another login");
      }
      checkAlias(r, candidate.alias);
      if (v.from !== undefined) {
        const shared = matchCodexProfile(r, v.from)!;
        if (shared.kind !== "apiKey" || shared.home !== candidate.home)
          throw new Error("Source profile changed during registration");
      } else if (r.profiles.some((a) => a.home === candidate.home))
        throw new Error("Codex home already registered. Use --from for a shared API key");
      r.profiles.push(candidate);
    } else if (v.reset) r.selected = null;
    else {
      const a = matchCodexProfile(r, q)!;
      if (op === "switch") {
        await verified(a);
        r.selected = a.alias;
      }
      if (op === "update") {
        checkAlias(r, next!);
        if (r.selected === a.alias) r.selected = next!;
        a.alias = next!;
        delete a.useEmailAsName;
      }
      if (op === "remove") {
        r.profiles = r.profiles.filter((x) => x !== a);
        if (r.selected === a.alias) r.selected = null;
      }
    }
    const tmp = file + "." + randomUUID();
    await writeFile(tmp, JSON.stringify(r) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
    out(
      op === "remove"
        ? "Unregistered. Login files were preserved."
        : op === "switch"
          ? "ay default is " + (r.selected ?? "inherited")
          : candidate?.useEmailAsName
            ? "Saved Codex profile under the login email. Use list --show-email to view it."
            : "Saved Codex profile " + (candidate?.alias ?? next),
    );
    return 0;
  } finally {
    await release();
  }
}
