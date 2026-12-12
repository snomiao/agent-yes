# Workspace usage, pacing, and session logs

Durable observations live in the agent's working directory, under `.agent-yes/`.
There is no central usage database. Separate working directories have separate
caches and pacing reservations, even if they use the same provider account.

## Usage observations

```sh
ay usage
ay usage --json
ay usage watch
ay usage --cwd /repo/alpha
```

Launching Claude, Codex, or Gemini through the JavaScript `ay` launcher starts a
passive monitor for that wrapper. It refreshes every 30 seconds and once after
the wrapper exits. It reads native session files for the exact workspace and
stores normalized snapshots under `.agent-yes/usage/<provider>/`. It never types
`/usage` into these agents. A standalone native binary launched without the JS
launcher does not start the JS collectors; `ay usage watch` can run alongside it.
The existing agy quota handler also caches panels it actually observes.

| Provider | Automatic source                                                   | Account quota                                     |
| -------- | ------------------------------------------------------------------ | ------------------------------------------------- |
| Codex    | `CODEX_HOME` or `~/.codex`, session `token_count` events           | Primary/secondary windows when recorded           |
| Claude   | `CLAUDE_CONFIG_DIR` or `~/.claude`, project transcripts            | Ingest status-line JSON when available            |
| Gemini   | `GEMINI_CLI_HOME` or the home directory, `.gemini` session records | Ingest a structured quota response when available |
| agy      | Existing `/usage` panel observation                                | Limits and refresh countdowns from that panel     |

Sources are the [Codex protocol](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs),
[Claude status-line schema](https://code.claude.com/docs/en/statusline), and
[Gemini session schema](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/chatRecordingTypes.ts).

Snapshots contain counters, timestamps, session/source identifiers and quota
windows, not message text or credentials. Claude message IDs and Gemini message
IDs deduplicate repeated updates; Codex cumulative counters replace previous
totals. Unknown costs and quotas remain unknown. Scans of JSONL files are bounded
at 50,000 records and marked partial; files over 128 MiB are skipped. This is an
operational cache, not a billing ledger. Separate snapshots can describe the same
session from a transcript and a provider integration; do not sum those snapshots.

Repeated reads do not refresh observation timestamps. Profile paths and auth-file
modification times isolate pacing scopes without reading credentials. Changing
accounts can still require a fresh provider observation; this is not an identity
service or an account-wide coordinator.

Provider JSON can be supplied without modifying an existing status line:

```sh
ay usage ingest claude < statusline.json
ay usage ingest gemini < quota-response.json
```

A Claude status-line script may tee its input to `ay usage ingest claude --quiet`
before rendering its existing display. Claude quota windows use `rate_limits`
and are distinct from `context_window.used_percentage`. Gemini quota ingestion
accepts `buckets` with `modelId`, `remainingFraction`, and `resetTime`. These
integrations do not fetch credentials or call private account APIs.

## Admission pacing

```sh
ay usage pace adaptive
ay usage pace manual --min-interval-ms 10000
ay usage pace off
ay usage pace
```

The workspace policy is `.agent-yes/usage/policy.json`. The default is adaptive,
with zero minimum interval and a five-minute freshness limit. Fresh account
usage at 80%, 90%, and 95% imposes respectively 5, 30, and 60 seconds between
admissions for that provider. At exhaustion, admission waits for the reported
reset or until the evidence becomes stale. If no reset is known, it waits one
minute before allowing a probe. Stale or expired quota data is unknown, not an
unlimited guarantee or a permanent stop. `--stale-ms` changes the freshness limit.

Admissions are reserved atomically per provider/profile/workspace. They cover
new `ay` launches, local `ay send` work, and queue-drainer delivery. Wrapper retry
loops also consult a short-lived pacing snapshot. Exit requests and slash
commands bypass pacing. Pacing does not slow token generation, stop an active
turn, intercept manually typed prompts, or enforce a global account budget.

## Session log names and compaction

New logs use UTC names such as `20220202.020202.000Z.raw.log`. The permanent
`20220202.020202.000Z.session.json` reservation records the real start time and
PID. A competing start atomically reserves the next millisecond; filenames may
therefore differ slightly from the real start time. PID reuse never appends to
an earlier session. Existing PID-named logs remain supported.

On normal exit, `/exit`, and handled runtime errors, the wrapper writes the
rendered `.log` before removing raw bytes. For alternate-screen or empty
renders, it also writes a lossless `.raw.log.gz`: a final viewport cannot
represent every prior screen. The `.log` labels that limitation. Hard kills
cannot run finalization.

Startup scans its workspace for dead-owner raw logs untouched for at least five
minutes, including logs whose registry entries disappeared. These are compressed
losslessly and get a small `.log` explaining that exit details are unavailable.
No crash is inferred merely from a leftover raw file. To compact existing orphan
logs now, without deleting their replay history:

```sh
ay gc --compact-logs
```

`ay gc` retains its existing age-based deletion behavior and also recognizes gzip
archives and timestamp names. Small session metadata reservations are retained
to prevent timestamp reuse. Live/recent raw logs are not orphan-compacted.

Checks against the actual native executable:

```sh
bun rs/tests/log-archive-probe.ts
bun rs/tests/quota-usage-probe.ts
```

The first prints `LOG_ARCHIVED_LOSSLESSLY` only when an alternate-screen fixture
exits, leaves a timestamped gzip archive, and its erased earlier frame can be
recovered. The second prints `USAGE_SUBMITTED` only when `/usage` receives Enter
despite repeated prompt redraws. Both accept an optional binary path.
