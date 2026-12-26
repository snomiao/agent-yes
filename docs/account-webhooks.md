# Account webhooks (Experimental)

Account webhooks relay signed GitHub or custom JSON deliveries to authenticated
agents without opening a local port. They are free during the experiment, with
configurable per-account abuse limits for endpoints, daily events, and retention.
There is no anonymous delivery endpoint or stream.

Create and manage endpoints in the [webhooks page](https://agent-yes.com/webhooks/)
or with `ay my webhooks`. Create a separately named account token for every
machine (up to 20 per account), then pipe each token to `ay my login` to validate
it and store it in `~/.agent-yes/account-token` with mode 0600. `AGENT_YES_TOKEN`
remains an explicit environment override. The stored credential is bound to the
canonical API origin used during login and is never reused after
`AGENT_YES_API_URL` changes. A `.env` file can set that origin only for an
`AGENT_YES_TOKEN` of its own, not for yours, and only on Linux, where `ay` can
tell the two apart. API origins must use HTTPS; HTTP is accepted only for
loopback development. The stream token is sent in the first WebSocket frame,
never in a URL.

## Account CLI

```sh
printf '%s\n' "$TOKEN" | ay my login
ay my auth
ay my auth token
ay my auth tokens
ay my auth revoke tok_...
ay my logout
```

`ay my auth` shows the signed-in account and whether the effective token comes
from `AGENT_YES_TOKEN` or the private token file. `ay my auth tokens` lists token
names and usage timestamps without exposing their secrets, and `auth revoke`
removes one selected token. Logout revokes only the effective machine token and
removes the stored copy, so routes on other machines remain connected. The web
page also provides per-token revocation and an explicit session-only "revoke all"
action. Passing a token directly with `ay my login --token ...` is supported, but
stdin keeps it out of shell history.

Revoking a token closes the live streams that token authenticated, on every
endpoint of the account; streams of the account's other tokens stay connected.
"Revoke all" closes every stream of the account. A revoked token stops
authenticating immediately. If some of its streams could not be closed (the
request fails with 502), the token stays listed as revoked until a retry of the
same revocation, from the web page or `ay my auth revoke <id>`, closes them.

All CLI state owned by an agent-yes.com account belongs below `ay my`. Webhooks
are the first account-backed feature. Synced devices and rooms and account-level
shares will gain `ay my devices`, `ay my rooms`, and `ay my share` only after
their state has account persistence. Local-only `ay ch` topics and `ay share`
remain top-level and will not be mixed into those future account views.

## Signatures

GitHub endpoints use GitHub's normal `X-Hub-Signature-256` header. Configure the
one-time endpoint secret as the webhook secret in GitHub.

For a custom endpoint, compute HMAC-SHA256 over the exact request body bytes with
the one-time endpoint secret. Send the 64-character lowercase hex digest as:

```text
X-Signature-256: sha256=<64 lowercase hex characters>
```

`X-Agent-Yes-Signature-256` is accepted as an equivalent header. An optional
`X-Agent-Yes-Event` header names the custom action; it defaults to `received`.
Payloads are capped at 1 MiB. Secret rotation keeps the previous secret valid for
a short configured grace period.

## Filters and replay

Endpoint filters (`repo`, event kind, and action) apply before storage. A delivery
rejected by an endpoint filter does not consume retention storage and cannot be
replayed later if the filter changes. Subscriber-only filters such as
`--not-sender` and `--skip-bots` do not remove stored events.

The WebSocket at `<endpoint base>/github/stream` follows the gh-live protocol. Send
`{auth,since,all}` first. Replay frames are `event{seq,event}` followed by
`hello{last,first,more,next}`. Use `hello.first` to detect retention gaps. While
`hello.more` is true the backlog is paginated: reconnect and resume from
`hello.next`, the sequence the server scanned up to. With a filtered stream a page
can match nothing, so the last received event sequence would not advance and the
same rows would be rescanned forever; `hello.next` always does. Endpoint IDs and
hub sequences are never reused or reset.

## Durable agent routes

```sh
ay my webhooks route <id|github|custom> --to <cwd|lane> --wake
```

A route stores every normalized event under
`~/.agent-yes/webhooks/<route-id>/events.jsonl` before waking an agent. Wake
messages are short pointers; full payloads remain in the local spool:

```sh
ay my webhooks inbox <route-id> --since <seq>
ay my webhooks show-event <route-id> <seq>
```

Fetched and delivered cursors are separate. Busy/offline agents, process restarts,
and expired parked sends therefore do not discard an event. A per-route process
lock prevents two consumers from acting on the same route concurrently, and a
backlog is delivered as one pointer rather than one terminal message per event.
