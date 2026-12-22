# Session logs

## Session log names and compaction

New logs use UTC names such as `20220202.020202.000Z.raw.log`. The permanent
`20220202.020202.000Z.session.json` reservation records the real start time and
PID. A competing start atomically reserves the next millisecond; filenames may
therefore differ slightly from the real start time. PID reuse never appends to
an earlier session. Existing PID-named logs remain supported.

On normal exit and `/exit`, the wrapper writes the
rendered `.log` before removing raw bytes. For alternate-screen or empty
renders, it also writes a lossless `.raw.log.gz`: a final viewport cannot
represent every prior screen. The `.log` labels that limitation. Hard kills
cannot run finalization. The native wrapper also finalizes after handled event-loop
errors. Existing live-log size caps still apply: gzip preserves retained raw bytes,
not history already trimmed by those caps.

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
