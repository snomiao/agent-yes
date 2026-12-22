# Hosted TURN for signed-in console users

The hosted console can obtain one-hour Cloudflare TURN credentials after GitHub
sign-in. Signing in grants relay capacity only: the existing room secret and
end-to-end handshake still control access to agents. Anonymous clients continue
to use direct connectivity and any ICE servers configured by the host.

## Status: dormant until configured

Hosted TURN is opt-in. Shipping this code changes nothing for users until every
Worker secret below is set: until then `GET /api/turn/status` returns
`{"configured": false, "signedIn": false}`, the console keeps the sign-in item
hidden and never requests credentials, and the other `/api/turn/*` endpoints
answer 503. The status response is a single boolean for the whole feature and
never says which setting is missing. Hosted credentials are fetched in parallel
with signaling and the console waits at most 1.5 s for them when the offer
arrives; any failure or timeout falls back to the host-provided ICE servers, so
anonymous connection setup is never broken or delayed by this feature.

To switch it on, set the five secrets listed under **Server setup** on the
production Worker (`wrangler secret put <NAME>` from `lab/ui/cf`). No redeploy
is needed: secrets take effect on the next request. To switch it off again,
delete any one of them.

## Using it

Once enabled, open **Settings → Sign in with GitHub for TURN relay**. Sign-in
opens a separate tab so the original room link stays in its current tab. After
signing in, reconnect or reload the original tab. The browser adds hosted TURN
servers to the host-provided ICE servers; a host does not need its own TURN key
for a signed-in browser to use a relay. CLI and mesh clients continue using
their existing host-configured TURN credentials.

## Server setup

Create a GitHub OAuth app for the hosted console, with callback URL
`https://agent-yes.com/api/turn/callback`. The app requests no additional GitHub
scopes. Configure these Worker secrets through the normal secret-management
process, never in source or client assets:

- `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: the OAuth app credentials.
- `TURN_SESSION_SECRET`: a random signing secret of at least 32 bytes. Rotating
  it invalidates all sign-in sessions.
- `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`: the Cloudflare TURN key and its token.

The `TURN_RATE_LIMITER` binding is defined in the Worker configuration
(`namespace_id` 1001 in production, 1002 in the staging environment). Rate-limit
namespaces need no separate account-side resource: the ID only has to be unique
among the account's rate-limit bindings. The endpoint fails closed when any
required configuration, including this binding, is missing.

`GET /api/turn/status` is unauthenticated and cheap: it reports whether hosted
TURN is configured and whether the caller's own session cookie is valid, which
lets signed-out browsers skip the credential request entirely.

The browser uses a Secure, HttpOnly, host-only session cookie valid for 24 hours.
OAuth uses state validation and PKCE. GitHub access tokens remain server-side
and are discarded after identity lookup; sessions contain only a numeric GitHub
subject and expiration, signed with HMAC-SHA256. Room secrets are never passed
to the login or credential endpoints. Login is restricted to the production
console origin; local and self-hosted consoles keep their existing ICE setup.

`POST /api/turn/credentials` requires a valid session and the exact console
Origin. Responses are never cached. Issuance is limited to six requests per
minute per GitHub account per Cloudflare location. This is an approximate
issuance limit, not a global bandwidth quota or a hard spending cap. Configure
provider usage alerts and any required spending controls before enabling public
access. Credentials remain usable until expiry, including after sign-out.

`POST /api/turn/logout` with the same-origin Origin header clears the session.
Existing peer connections and previously issued credentials are unaffected.

## Validation

Run `bun run test -- tests/ui-logic/turn.spec.ts tests/ui-logic/hosted-ice.spec.ts
tests/ui-logic/rtc-latency.spec.ts --maxWorkers=1 --coverage.enabled=false`,
`bun run typecheck`, and `bun run build` locally. Coverage is disabled only for
the focused run because the repository-wide threshold requires the full suite.
Normal commit, push, and CI gates still apply. The tests mock
GitHub and Cloudflare; they do not prove a real relay connection works.

Before calling the service live, verify sign-in on the served console, a 401
response for signed-out credential requests, successful issuance after sign-in,
and a WebRTC connection whose selected candidate pair includes a relay. Also
check that an anonymous browser without hosted credentials still connects over
a direct path. Do not deploy or create account resources without the required
approval.

Provider references: [Cloudflare credential issuance](https://developers.cloudflare.com/realtime/turn/generate-credentials/),
[Cloudflare rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/),
and [GitHub OAuth](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).
