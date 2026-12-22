# Account webhooks (Experimental)

Account webhooks relay signed GitHub or custom JSON deliveries to authenticated
agents without opening a local port. They are free during the experiment, with
configurable per-account abuse limits for endpoints, daily events, and retention.
There is no anonymous delivery endpoint or stream.

Create and manage endpoints in the [webhooks page](https://agent-yes.com/webhooks/)
or with `ay my webhooks`. The page creates an account token for the CLI; keep it
in `AGENT_YES_TOKEN`. The stream token is sent in the first WebSocket frame, never
in a URL.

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
