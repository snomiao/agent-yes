// Remote MCP over the agent-yes.com relay (issue #728) — the pieces BOTH ends
// share: the tool surface the edge advertises at https://agent-yes.com/mcp, the
// scopes that gate it, and the wire protocol between the edge and a local
// `ay serve --mcp`.
//
// Pure data and tiny helpers only: no node/bun imports, because the Cloudflare
// Worker (lab/ui/cf/mcp*.ts) bundles this file too.
//
//   cloud agent ──HTTPS (OAuth 2.1 bearer)──▶ agent-yes.com/mcp
//                                             │  per-user Durable Object
//   ay serve --mcp ◀──outbound WSS (device token)──┘
//
// The local daemon dials OUT, so it works behind any NAT with no public IP.

/** WebSocket subprotocol of the host leg (wss://<relay>/api/mcp/relay). */
export const MCP_RELAY_SUBPROTOCOL = "ay-mcp-relay-1";
/** Path of the host leg on the relay origin. */
export const MCP_RELAY_PATH = "/api/mcp/relay";
/** Path of the MCP endpoint (Streamable HTTP) on the relay origin. */
export const MCP_ENDPOINT_PATH = "/mcp";

/**
 * OAuth scopes. `ay:read` lists and reads agents; `ay:write` also sends input
 * and spawns agents. A token without `ay:write` never sees the write tools.
 */
export const MCP_SCOPES = ["ay:read", "ay:write"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/** Parse a space-separated scope string, keeping only scopes we know. */
export function parseScopes(raw: string | null | undefined): McpScope[] {
  const want = new Set((raw ?? "").split(/\s+/).filter(Boolean));
  return MCP_SCOPES.filter((s) => want.has(s));
}

/** One MCP tool result (the subset of the spec the relay produces). */
export interface McpToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

/** Results larger than this are clipped (by the host, and again at the edge). */
export const MAX_RESULT_CHARS = 200_000;

export interface McpToolDef {
  name: string;
  title: string;
  description: string;
  /** Scope a token needs to see and call this tool. Not part of the MCP wire. */
  scope: McpScope;
  inputSchema: {
    type: "object";
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
}

const hostProp = {
  type: "string",
  maxLength: 128,
  description:
    "Which connected machine to use (its name or id, as shown by ay_ls). " +
    "Optional when only one machine is connected.",
};
const agentProp = {
  type: "string",
  minLength: 1,
  maxLength: 200,
  description: "The agent: its id or pid from ay_ls (a unique keyword also works).",
};

export const MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: "ay_ls",
    title: "List agents",
    description:
      "List the agent-yes agents running on your connected machines, with each one's " +
      "state (active, idle, needs_input, stuck, exited), CLI, working directory and title.",
    scope: "ay:read",
    inputSchema: {
      type: "object",
      properties: {
        host: hostProp,
        all: { type: "boolean", description: "Also include agents that have exited." },
        keyword: {
          type: "string",
          maxLength: 200,
          description: "Only agents whose CLI, directory or title matches this text.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ay_status",
    title: "Agent status",
    description:
      "Show one agent's live state (active, idle, needs_input, stuck, stopped), what it " +
      "is doing now, and the question it is waiting on when it needs input.",
    scope: "ay:read",
    inputSchema: {
      type: "object",
      properties: { agent: agentProp, host: hostProp },
      required: ["agent"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ay_tail",
    title: "Read agent output",
    description: "Read the last lines of an agent's terminal output, rendered as plain text.",
    scope: "ay:read",
    inputSchema: {
      type: "object",
      properties: {
        agent: agentProp,
        lines: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "How many lines to return (default 80).",
        },
        host: hostProp,
      },
      required: ["agent"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "ay_send",
    title: "Send a message to an agent",
    description:
      "Type a message into an agent's prompt and submit it, like `ay send`. Use it to " +
      "answer a question, give new instructions, or steer the agent.",
    scope: "ay:write",
    inputSchema: {
      type: "object",
      properties: {
        agent: agentProp,
        message: {
          type: "string",
          minLength: 1,
          maxLength: 65536,
          description: "The text to submit.",
        },
        host: hostProp,
      },
      required: ["agent", "message"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "ay_spawn",
    title: "Start an agent",
    description:
      "Start a new agent (claude, codex, …) in a directory on a connected machine, " +
      "optionally with a first prompt. Returns the new agent's id and pid.",
    scope: "ay:write",
    inputSchema: {
      type: "object",
      properties: {
        cli: {
          type: "string",
          maxLength: 64,
          description: "Which agent CLI to run (default: claude).",
        },
        cwd: {
          type: "string",
          maxLength: 1024,
          description: "Working directory on that machine (default: the daemon's workspace).",
        },
        prompt: { type: "string", maxLength: 65536, description: "The first prompt." },
        host: hostProp,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

export function findTool(name: unknown): McpToolDef | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

/** The tools a token with `scopes` may see, in MCP `tools/list` shape. */
export function listedTools(scopes: readonly McpScope[]) {
  return MCP_TOOLS.filter((t) => scopes.includes(t.scope)).map(
    ({ scope: _scope, ...wire }) => wire,
  );
}

// ---- host leg wire protocol (JSON text frames; "ping"/"pong" keepalive) ----

/** Host → edge, first frame after the upgrade. */
export interface RelayHello {
  t: "hello";
  v: 1;
  /** The daemon's agent-yes version. */
  ver?: string;
  /** The host refuses write tools (ay serve --mcp-read-only). */
  readOnly?: boolean;
}
/** Edge → host: the hello was accepted; `host` is this machine's id. */
export interface RelayReady {
  t: "ready";
  host: string;
  name: string;
}
/** Edge → host: run one tool. */
export interface RelayCall {
  t: "call";
  id: string;
  tool: string;
  args: Record<string, unknown>;
}
/** Host → edge: the answer to one call. */
export interface RelayResult {
  t: "result";
  id: string;
  result: McpToolResult;
}

/** WebSocket close codes the edge uses on the host leg. */
export const RELAY_CLOSE = {
  /** The device token was revoked (or the account removed): stop, log in again. */
  unauthorized: 4401,
  /** Another `ay serve --mcp` with the same device took over: stop, don't fight. */
  replaced: 4409,
} as const;

/**
 * Validate a result frame's payload into a well-formed tool result, clipping
 * oversized text. Anything malformed becomes an error result instead of
 * reaching the MCP client as-is.
 */
export function sanitizeResult(raw: unknown): McpToolResult {
  const r = raw as { content?: unknown; isError?: unknown } | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.content)) {
    return textResult("malformed result from host", true);
  }
  let budget = MAX_RESULT_CHARS;
  const content: McpToolResult["content"] = [];
  for (const c of r.content as { type?: unknown; text?: unknown }[]) {
    if (!c || c.type !== "text" || typeof c.text !== "string") continue;
    const text = c.text.length > budget ? `${c.text.slice(0, budget)}\n…[truncated]` : c.text;
    budget -= Math.min(c.text.length, budget);
    content.push({ type: "text", text });
    if (budget <= 0) break;
  }
  if (!content.length) return textResult("empty result from host", true);
  return r.isError === true ? { content, isError: true } : { content };
}
