# Remote MCP via agent-yes.com

Status: implemented (issue #728). Code: `ts/mcpTools.ts` (shared protocol),
`ts/mcpRelay.ts` + `ts/mcpCli.ts` (local side), `lab/ui/cf/mcp*.ts` (edge).

## Why

`ay share` reaches a machine over HTTP or WebRTC. Cloud agents (chatgpt.com,
claude.ai, hosted assistants) run in server-side sandboxes that can't do WebRTC
ICE/UDP; what they do speak is **remote MCP**: Streamable HTTP with OAuth 2.1.
So agent-yes.com hosts an MCP server and relays each tool call to the user's
own machine, which keeps one outbound WebSocket open. No public IP, port
forwarding, VPN, or ICE is needed, however deeply the machine is NATed.

```
cloud agent ──HTTPS + OAuth bearer──▶ agent-yes.com/mcp ─┐
                                                          │ one Durable Object per account
ay serve --mcp ◀── outbound WSS + device token ───────────┘ (wss://agent-yes.com/api/mcp/relay)
       │
       └─ in-process apiFetch (the same serve API the console uses)
```

## Using it

```bash
ay share mcp login               # approve this machine at agent-yes.com/auth/device (Google sign-in)
ay serve --mcp             # relay this machine's agents (daemon: ay serve install --mcp)
ay serve --mcp --mcp-read-only   # this machine refuses ay_send / ay_spawn
ay share mcp status              # account, device, token still valid?
ay share mcp logout              # revoke this machine's device token
```

Then add `https://agent-yes.com/mcp` as a remote MCP server in the MCP client.
The client discovers OAuth from the endpoint's 401, registers itself, and sends
the user through Google sign-in and a consent page.

`ay serve --mcp` runs the TypeScript server (`ayrs` does not implement the
relay); alone it opens no port. Combine it with `--http` or `--webrtc` as usual.
It never exits because of the relay: started before `ay share mcp login` (or after
the machine is signed out) it waits and picks up the next login by itself, so
a supervised daemon doesn't crash-loop.

`https://agent-yes.com/auth/mcp` (signed in) lists your machines and connected
MCP clients, and signs out or disconnects any of them.

## Tools

| Tool        | Scope      | Maps to (local serve API)            |
| ----------- | ---------- | ------------------------------------ |
| `ay_ls`     | `ay:read`  | `GET /api/ls` (every machine)        |
| `ay_status` | `ay:read`  | `GET /api/status/:agent`             |
| `ay_tail`   | `ay:read`  | `GET /api/read/:agent?mode=tail`     |
| `ay_send`   | `ay:write` | `POST /api/send`                     |
| `ay_spawn`  | `ay:write` | `POST /api/spawn` (cli, cwd, prompt) |

Every tool takes an optional `host` (machine name or id). With one machine
connected it can be omitted; `ay_ls` without it lists every machine. A name
that several connected machines share is refused; pass the id instead. Results
leave out local log/FIFO paths and stored prompts. `ay_spawn` never passes the
"skip permissions" flag; the host's own spawn policy still applies.

## Security model

**Strict account gate.** Both legs need credentials that only a Google-signed-in
agent-yes.com account can mint, and both are verified against D1 in the Worker
before any Durable Object work:

- **MCP clients** hold OAuth 2.1 tokens: public clients, PKCE S256 only, open
  dynamic client registration (RFC 7591), RFC 8707 `resource` checked, RFC 9207
  `iss` returned. The consent page needs the Google session, refuses
  cross-origin posts (including `Origin: null`), can't be framed, and lets
  the owner grant read-only. Malformed authorization requests get an error
  page, never an automatic redirect (open registration would otherwise make it
  an open redirector, RFC 9700 §4.11.2).
  Access tokens last 1 hour; refresh tokens 30 days, rotate on every use (the
  old access token dies with them) and are bound to their client. A refresh
  may narrow the new access token's scope; the grant keeps its own. Revoking
  either token, or disconnecting the client at `/auth/mcp`, ends the grant.
- **Machines** hold device tokens from a device-authorization flow (RFC 8628
  shape): `ay share mcp login` shows a code; the signed-in owner approves it on
  `/auth/device`. The relay upgrade without a valid device token is answered
  401 before a socket exists. Revoking a device (`ay share mcp logout`, `/auth/mcp`,
  or signing the machine in again, which revokes its previous token) closes
  its live socket. A device token unused for 90 days stops working.

Secrets are stored only as SHA-256 hashes; codes, device codes and refresh
tokens are consumed atomically (`DELETE … RETURNING`). Every grant row
references the Better Auth user with `ON DELETE CASCADE`.

**Per-user isolation by addressing.** The Worker resolves the credential to a
user id and talks only to `idFromName("user:<id>")`. A client can't name
another account's Durable Object, so another account's machines are not merely
filtered out; they are unreachable.

**Defense in depth on the machine.** The relay calls the local API in-process
with the serve token, through the same `apiFetch` authorization as every other
transport. `--mcp-read-only` refuses writes on that machine even for a client
granted `ay:write`.

**Audit.** Each account's Durable Object keeps the last 100 tool calls (time,
tool, machine, client id, ok); arguments and message bodies are not recorded.
The signed-in owner reads it, with the connected machines, at
`GET /api/mcp/status`.

**Abuse limits.** The two unauthenticated writes are rate-limited per client
address (an IPv6 /64 counts as one): client registration (300/hour; hosted
MCP clients register from shared backend addresses) and login codes
(20/hour). On top of that at most 5000 registrations may be waiting for a
first consent (unconsented ones are pruned after a day; a consented client
keeps its id) and at most 2000 login codes may be pending. Code lookups and
approvals on `/auth/device` are limited per account. A JSON-RPC batch carries
at most 16 messages.

**Cost.** The relay is a long-lived socket, so only approved devices get one,
at most 8 per account. Host sockets use the hibernation API, and keepalive
pings are answered by the runtime without waking the Durable Object.
`initialize` and `tools/list` are answered in the Worker without the Durable
Object at all.

## Wire protocol (host leg)

`wss://agent-yes.com/api/mcp/relay`, subprotocol `ay-mcp-relay-1`,
`Authorization: Bearer <device token>`. JSON text frames:

| Direction   | Frame                                                   |
| ----------- | ------------------------------------------------------- |
| host → edge | `{"t":"hello","v":1,"ver":"1.x.y","readOnly":false}`    |
| edge → host | `{"t":"ready","host":"<device id>","name":"<name>"}`    |
| edge → host | `{"t":"call","id":"<uuid>","tool":"ay_ls","args":{…}}`  |
| host → edge | `{"t":"result","id":"<uuid>","result":{"content":[…]}}` |

Keepalive is the text frame `ping` every 25 s, answered `pong`; a daemon
that hears nothing for 62.5 s treats the socket as half-open and redials. Close code 4401 means the
device was revoked (the daemon stops and asks for `ay share mcp login`); 4409 means
another daemon signed in as the same device took over (the older one stops
instead of fighting). A newer connection of the same device always wins.

## MCP endpoint

`POST https://agent-yes.com/mcp`, JSON-RPC 2.0, JSON responses (no SSE stream,
no sessions: `GET` answers 405). Protocol revisions 2025-11-25, 2025-06-18,
2025-03-26 and 2024-11-05. Without a valid token it answers 401 with
`WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.

Discovery: `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) and
`/.well-known/oauth-authorization-server` (RFC 8414). Endpoints:
`/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`.

## Deploying

The Worker needs the `MCP_RELAY` Durable Object binding (migration tag `v4`,
in `wrangler.jsonc`) and the D1 tables from
`lab/ui/cf/migrations/0002_mcp_relay.sql`. Apply the D1 migration before the
Worker that uses it; until then the MCP routes answer 503 and nothing else on
the site changes. See `lab/ui/cf/AUTH.md`.

## Not yet

- Per-workspace allowlists (only whole-machine read/write today).
- Server-initiated notifications (an SSE stream on `GET /mcp`).
