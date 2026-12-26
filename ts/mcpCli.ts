// `ay share mcp` — sign this machine in to the remote MCP relay (issue #728).
//
//   ay share mcp login [--name N] [--relay URL]   device login: approve in the browser
//   ay share mcp status [--relay URL]             which account/device this machine uses
//   ay share mcp logout [--relay URL]             revoke the device token and forget it
//
// Login is the RFC 8628 device flow against agent-yes.com: we print a short
// code, the owner approves it on https://agent-yes.com/auth/device while signed
// in with Google, and we collect a device token (saved 0600 in
// ~/.agent-yes/mcp-device.json). `ay serve --mcp` then relays this machine's
// agents to the MCP clients connected at https://agent-yes.com/mcp.

import { hostname } from "node:os";
import {
  DEFAULT_MCP_RELAY,
  checkDeviceToken,
  loadMcpDevice,
  mcpDevicePath,
  relayOrigin,
  removeMcpDevice,
  saveMcpDevice,
  type McpDeviceCredential,
} from "./mcpRelay.ts";
import { MCP_ENDPOINT_PATH } from "./mcpTools.ts";
import { ownFetch } from "./ownFetch.ts";

export interface McpCliDeps {
  fetch: typeof ownFetch;
  out: (s: string) => void;
  err: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Offer to open the approval URL (TTY only). */
  openUrl?: (url: string) => Promise<void>;
  file?: string;
}

export const defaultDeps = (): McpCliDeps => ({
  fetch: ownFetch,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  openUrl: process.stdout.isTTY
    ? async (url) => {
        const { offerOpenInBrowser } = await import("./openBrowser.ts");
        await offerOpenInBrowser(url);
      }
    : undefined,
});

const USAGE =
  `Usage: ay share mcp <login|status|logout> [--relay URL]\n\n` +
  `Reach this machine's agents from cloud agents (ChatGPT, Claude, …) through\n` +
  `the remote MCP server at ${DEFAULT_MCP_RELAY}${MCP_ENDPOINT_PATH}, even behind NAT.\n\n` +
  `  ay share mcp login [--name N]   sign this machine in (approve it in your browser\n` +
  `                            with your Google account on agent-yes.com)\n` +
  `  ay share mcp status             show the account and device this machine uses\n` +
  `  ay share mcp logout             revoke this machine's device token\n\n` +
  `Then keep the relay running:\n` +
  `  ay serve --mcp            (or: ay serve install --mcp, as a daemon)\n` +
  `  ay serve --mcp --mcp-read-only   refuse ay_send / ay_spawn on this machine\n\n` +
  `And add ${DEFAULT_MCP_RELAY}${MCP_ENDPOINT_PATH} as a remote MCP server (connector)\n` +
  `in your MCP client; it signs in with the same Google account.\n`;

function parseFlags(args: string[]) {
  let relay = DEFAULT_MCP_RELAY;
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--relay") relay = args[++i] ?? relay;
    else if (a.startsWith("--relay=")) relay = a.slice("--relay=".length);
    else if (a === "--name") name = args[++i];
    else if (a.startsWith("--name=")) name = a.slice("--name=".length);
    else throw new Error(`unexpected argument: ${a}`);
  }
  return { relay, name };
}

const mask = (tok: string) => `${tok.slice(0, 8)}…`;

export async function cmdMcp(args: string[], deps: McpCliDeps = defaultDeps()): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    deps.out(USAGE);
    return sub ? 0 : 1;
  }
  let flags: ReturnType<typeof parseFlags>;
  try {
    flags = parseFlags(args.slice(1));
    flags.relay = relayOrigin(flags.relay);
  } catch (e) {
    deps.err(`ay share mcp: ${(e as Error).message}\n`);
    return 2;
  }
  switch (sub) {
    case "login":
      return mcpLogin(flags.relay, flags.name, deps);
    case "status":
      return mcpStatus(flags.relay, deps);
    case "logout":
      return mcpLogout(flags.relay, deps);
  }
  deps.err(`ay share mcp: unknown subcommand '${sub}'\n\n${USAGE}`);
  return 2;
}

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export async function mcpLogin(
  relay: string,
  name: string | undefined,
  deps: McpCliDeps,
): Promise<number> {
  const deviceName =
    (name ?? process.env.AY_NAME ?? hostname()).trim().slice(0, 64) || "my machine";
  let start: DeviceCodeResponse;
  try {
    const res = await deps.fetch(`${relay}/api/mcp/device/code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: deviceName }),
    });
    if (!res.ok) {
      throw new Error(
        res.status === 404
          ? "HTTP 404: this relay does not serve remote MCP"
          : `HTTP ${res.status}`,
      );
    }
    start = (await res.json()) as DeviceCodeResponse;
    if (!start.device_code || !start.user_code || !start.verification_uri) {
      throw new Error("unexpected response");
    }
  } catch (e) {
    deps.err(`ay share mcp login: could not reach ${relay} (${(e as Error).message})\n`);
    return 1;
  }
  const link = start.verification_uri_complete ?? start.verification_uri;
  deps.out(
    `To sign in "${deviceName}", open this page while signed in with Google:\n\n` +
      `  ${link}\n\n` +
      `and confirm the code  ${start.user_code}\n\n`,
  );
  await deps.openUrl?.(link).catch(() => {});
  deps.out(`waiting for approval…\n`);

  let interval = Math.max(1, start.interval ?? 5) * 1000;
  const deadline = deps.now() + Math.max(30, start.expires_in) * 1000;
  let failures = 0;
  while (deps.now() < deadline) {
    await deps.sleep(interval);
    let res: Response;
    try {
      res = await deps.fetch(`${relay}/api/mcp/device/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: start.device_code }),
      });
    } catch (e) {
      if (++failures >= 5) {
        deps.err(`ay share mcp login: lost contact with ${relay} (${(e as Error).message})\n`);
        return 1;
      }
      continue;
    }
    failures = 0;
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok && typeof body.device_token === "string") {
      const cred: McpDeviceCredential = {
        relay,
        token: body.device_token,
        deviceId: String(body.device_id ?? ""),
        name: String(body.name ?? deviceName),
        email: typeof body.email === "string" ? body.email : undefined,
        createdAt: deps.now(),
      };
      const previous = loadMcpDevice(relay, deps.file);
      saveMcpDevice(cred, deps.file);
      // Signing in again replaces this machine's token: revoke the old one so
      // it doesn't stay valid unseen (best effort; it also expires when idle).
      if (previous && previous.token !== cred.token) {
        await deps
          .fetch(`${relay}/api/mcp/device/revoke`, {
            method: "POST",
            headers: { Authorization: `Bearer ${previous.token}` },
          })
          .catch(() => {});
      }
      deps.out(
        `\nsigned in as ${cred.email ?? "your account"} — this machine is "${cred.name}".\n` +
          `  token saved to ${deps.file ?? mcpDevicePath()} (mode 0600)\n\n` +
          `next:\n` +
          `  ay serve --mcp          relay this machine's agents (ay serve install --mcp for a daemon;\n` +
          `                          one already running picks this login up by itself)\n` +
          `  add ${relay}${MCP_ENDPOINT_PATH} as a remote MCP server in your MCP client\n`,
      );
      return 0;
    }
    const error = String(body.error ?? `HTTP ${res.status}`);
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5000;
      continue;
    }
    deps.err(
      error === "access_denied"
        ? `ay share mcp login: the login was denied in the browser\n`
        : `ay share mcp login: ${String(body.error_description ?? error)}\n`,
    );
    return 1;
  }
  deps.err(`ay share mcp login: the code expired before it was approved — run it again\n`);
  return 1;
}

export async function mcpStatus(relay: string, deps: McpCliDeps): Promise<number> {
  const cred = loadMcpDevice(relay, deps.file);
  if (!cred) {
    deps.out(`not signed in to ${relay} — run \`ay share mcp login\`\n`);
    return 1;
  }
  const state = await checkDeviceToken(relay, cred.token, deps.fetch);
  deps.out(
    `relay:   ${relay}${MCP_ENDPOINT_PATH}\n` +
      `account: ${cred.email ?? "(unknown)"}\n` +
      `machine: ${cred.name} (${cred.deviceId})\n` +
      `token:   ${mask(cred.token)} ${
        state === "ok"
          ? "(valid)"
          : state === "unauthorized"
            ? "(REVOKED — run `ay share mcp login` again)"
            : "(could not check: relay unreachable)"
      }\n`,
  );
  return state === "unauthorized" ? 1 : 0;
}

export async function mcpLogout(relay: string, deps: McpCliDeps): Promise<number> {
  const cred = loadMcpDevice(relay, deps.file);
  if (!cred) {
    deps.out(`not signed in to ${relay}\n`);
    return 0;
  }
  let revoked = false;
  try {
    const res = await deps.fetch(`${relay}/api/mcp/device/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cred.token}` },
    });
    // 401: already revoked elsewhere — forgetting it locally is all that's left.
    revoked = res.ok || res.status === 401;
  } catch {
    revoked = false;
  }
  if (!revoked) {
    // Keep the token: forgetting it without revoking would leave a live
    // credential nobody can find again. Nothing changed; retry later.
    deps.err(
      `ay share mcp logout: could not reach ${relay} to revoke the token — nothing changed, try again\n`,
    );
    return 1;
  }
  removeMcpDevice(relay, deps.file);
  deps.out(`signed out: "${cred.name}" can no longer relay to ${relay}\n`);
  return 0;
}
