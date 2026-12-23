# Hosted TURN for signed-in console users

The hosted console can obtain one-hour Cloudflare TURN credentials for users
signed in to their agent-yes account (the existing Google sign-in at `/auth/`,
the same session the account menu, webhooks and remote MCP use). Signing in
grants relay capacity only: the existing room secret and end-to-end handshake
still control access to agents. Anonymous clients continue to use direct
connectivity and any ICE servers configured by the host.

## Status: dormant until configured

Hosted TURN is opt-in. Shipping this code changes nothing for users until both
Worker secrets below are set (the rate-limit binding ships in the Worker
configuration). Until then `GET /api/turn/status` returns
`{"configured": false, "signedIn": false}`, the console keeps the sign-in item
hidden and never requests credentials, and `POST /api/turn/credentials`
answers 503. The status response is a single boolean for the whole feature and
never says which setting is missing.

The console never contacts `/api/turn/*` at page load: it asks for the status
the first time **Settings** is opened, and loads its hosted-TURN module lazily
with every failure caught. When a room connects, hosted credentials are fetched
in parallel with signaling and the console waits at most 1.5 s for them when
the offer arrives; any failure or timeout falls back to the host-provided ICE
servers, so anonymous connection setup is never broken or delayed by this
feature.

To switch it on, set the two secrets listed under **Server setup** on the
production Worker (`wrangler secret put <NAME>` from `lab/ui/cf`). No redeploy
is needed: secrets take effect on the next request. To switch it off again,
delete either one.

## Using it

Once enabled, a signed-out browser sees **Settings → Sign in to use the TURN
relay**. It opens the normal account sign-in page (`/auth/`) in a separate tab,
so the original room link, whose secret lives in the URL hash and is never sent
to the sign-in page, stays open in its own tab. After signing in, reconnect or
reload the original tab. The browser adds hosted TURN servers to the
host-provided ICE servers; a host does not need its own TURN key for a
signed-in browser to use a relay. CLI and mesh clients continue using their
existing host-configured TURN credentials.

## Server setup

Hosted TURN reuses the account sign-in, so it needs the existing Better Auth
configuration (`AUTH_DB`, `BETTER_AUTH_SECRET`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`) plus two new Worker secrets, set through the normal
secret-management process, never in source or client assets:

- `CF_TURN_KEY_ID`: the Cloudflare TURN key ID.
- `CF_TURN_API_TOKEN`: the API token for that TURN key.

The `TURN_RATE_LIMITER` binding is defined in the Worker configuration
(`namespace_id` 1001 in production, 1002 in the staging environment). Rate-limit
namespaces need no separate account-side resource: the ID only has to be unique
among the account's rate-limit bindings. The endpoint fails closed when any of
the three is missing.

`GET /api/turn/status` is unauthenticated and cheap: it reports whether hosted
TURN is configured and, only when it is, whether the caller's own account
session is valid, which lets signed-out browsers skip the credential request
entirely.

`POST /api/turn/credentials` requires a valid account session and the exact
console Origin, and is served only on the production console origin; local and
self-hosted consoles keep their existing ICE setup. Responses are never cached.
Room secrets are never passed to the sign-in or credential endpoints. Issuance
is limited to six requests per minute per account (keyed by the account's user
id) per Cloudflare location. This is an approximate issuance limit, not a
global bandwidth quota or a hard spending cap. Configure provider usage alerts
and any required spending controls before enabling public access. Credentials
remain usable until expiry, including after sign-out.

## Validation

Run `bun run test -- tests/ui-logic/turn.spec.ts tests/ui-logic/hosted-ice.spec.ts
tests/ui-logic/rtc-latency.spec.ts --maxWorkers=1 --coverage.enabled=false`,
`bun run test:ui-dom`, `bun run typecheck`, and `bun run build` locally.
Coverage is disabled only for the focused run because the repository-wide
threshold requires the full suite. Normal commit, push, and CI gates still
apply. The tests mock the account session and Cloudflare; they do not prove a
real relay connection works.

Before calling the service live, verify on the served console that the sign-in
item appears for a signed-out browser, a 401 response for signed-out credential
requests, successful issuance after sign-in, and a WebRTC connection whose
selected candidate pair includes a relay. Also check that an anonymous browser
without hosted credentials still connects over a direct path. Do not deploy or
create account resources without the required approval.

Provider references: [Cloudflare credential issuance](https://developers.cloudflare.com/realtime/turn/generate-credentials/)
and [Cloudflare rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
