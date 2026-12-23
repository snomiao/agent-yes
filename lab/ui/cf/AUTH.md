# Google sign-in

The apex Worker mounts Better Auth at `/api/auth/*`; `/auth/` is the sign-in
page. The `www` alias redirects to the apex before serving pages or APIs,
so sign-in and host-only session cookies use one origin. Signing in creates the Google-backed account on first use. Existing
terminal tokens, sharing links, signaling, and exposed applications retain
their existing authorization.

## Stored account data

Sign-in only needs the Google identity, so Google OAuth tokens are never
stored. `auth_account` keeps `accountId` (the Google subject), `providerId`,
`userId`, `scope`, and timestamps; `accessToken`, `refreshToken`, `idToken`,
and their expiry columns are always `NULL`. A `databaseHooks.account` hook in
`auth.ts` clears them on every account write (sign-up, account linking, and
the update Better Auth makes on each later sign-in).
`migrations/0004_clear_oauth_tokens.sql` clears tokens stored by earlier
deploys; it is a one-way data change. `auth_user` keeps name, email,
email-verified flag, and avatar URL. If a feature ever needs to call a Google
API, it must request the token at that time rather than re-enable storage.

## Deployment configuration

- D1 binding: `AUTH_DB`. Apply `migrations/0001_better_auth.sql` before first use.
  The deploy workflow applies pending migrations (including
  `0004_clear_oauth_tokens.sql`) with `wrangler d1 migrations apply`.
- Worker secrets: `BETTER_AUTH_SECRET` (at least 32 random characters),
  `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET`. Supply them through the Worker
  secrets interface; never commit their values.
- Public variable: `BETTER_AUTH_URL=https://agent-yes.com`.
- Google OAuth client type: Web application. Register the exact authorized
  redirect URI `https://agent-yes.com/api/auth/callback/google`.

Use Wrangler's D1 migrations command for the configured binding. The Worker
never applies schema migrations during a public request. The migration was
generated against Better Auth 1.7.25 and is checked against its schema in tests.

For local development, set an explicit `BETTER_AUTH_URL=http://localhost:8787`
override and register `http://localhost:8787/api/auth/callback/google` with the
development Google client. Keep local secret values in an ignored development
secrets file. Non-apex production hosts are intentionally not trusted.

Start the local Worker without inferring its request origin from production
custom-domain routes:

```sh
cd lab/ui/cf
wrangler dev --port 8787 --infer-origin-from-routes=false
```

Without that flag, Wrangler rewrites incoming localhost URLs to the production
route's host, and the intentional auth origin check returns 404.

## Browser API

- `POST /api/auth/sign-in/social` with `{ "provider": "google", "callbackURL": "/w/" }`
  starts the OAuth flow and returns its redirect URL.
- `GET /api/auth/get-session` returns `{ user, session }` or `null`.
- `POST /api/auth/sign-out` with `{}` revokes the current session.

POST requests must carry the matching `Origin` header. Browser fetch requests
set it automatically. Responses are `no-store`; cookies on HTTPS use the
`__Host-agent-yes` prefix, `Secure`, `HttpOnly`, `SameSite=Lax`, and no Domain
attribute. This prevents exposed subdomains from setting parent-domain auth
cookies. OAuth failures return to `/auth/?error=…`.

Run the local backend checks with:

```sh
bun test tests/auth/backend.bun.spec.ts
```

The tests use synthetic data and an in-memory D1-compatible SQLite fixture;
they do not call Google or a deployed database.

## Remote MCP (`/mcp`)

The remote MCP server (docs/remote-mcp.md) reuses this sign-in: its OAuth 2.1
consent page and the `ay share mcp login` approval page at `/auth/device` both
require the Google session. It adds:

- D1 tables in `migrations/0002_mcp_relay.sql`. Apply it (same Wrangler D1
  migrations command, same binding) before deploying a Worker that serves
  `/mcp`; until it is applied the MCP routes answer 503 and the rest of the site
  is unaffected.
- The `MCP_RELAY` Durable Object (class `McpRelay`, migration tag `v4`), one per
  account, created by `wrangler deploy` from `wrangler.jsonc`.

No new secrets. Tests: `bun test tests/auth/` (the `mcp-*.bun.spec.ts` files).

## References

- [Better Auth Cloudflare guide](https://better-auth.com/docs/guides/cloudflare)
- [Better Auth Google provider](https://better-auth.com/docs/authentication/google)
- [Better Auth database schema](https://better-auth.com/docs/concepts/database)
