# Offline serve registration inventory (#602)

This is preparatory conflict detection, not an installer policy change or a fix
for #602. The target is a canonical native Rust installation after parity checks,
with explicit migration. This branch adds offline contracts for that direction;
existing installers and their cleanup behavior are unchanged.

## Registration inventory

| Runtime    | Platform               | Supervisor         | Registration             |
| ---------- | ---------------------- | ------------------ | ------------------------ |
| TypeScript | all                    | oxmgr              | `agent-yes`              |
| TypeScript | all                    | pm2 fallback       | `agent-yes`              |
| Rust       | macOS                  | launchd user agent | `com.snomiao.ayrs-serve` |
| Rust       | Linux                  | systemd user unit  | `com.snomiao.ayrs-serve` |
| Rust       | Linux without user bus | oxmgr fallback     | `ayrs-serve`             |
| Rust       | Windows                | Task Scheduler     | `com.snomiao.ayrs-serve` |

Sources: `ts/serve.ts` (`DAEMON_NAME`, `stopLegacyAyrsTask`),
`ts/serveRust.ts` (`SERVE_SUBCOMMANDS`), and `rs/src/serve/service.rs`
(`LABEL`, `OXMGR_NAME`). The native oxmgr service manages the supervisor itself;
it is not an additional agent-yes serve registration. Rust's run receipt proves
neither durable registration nor absence. Disabled/stopped registrations count
as present because they can return after login, boot, or an explicit start.

Current discrepancy: the Rust installer supports its native registration, while
the TypeScript install/uninstall path removes that task on Windows. Other
platforms permit both. This inventory performs none of those operations.

## Deterministic dry run

```sh
bun docs/serve-registration/dry-run.ts docs/serve-registration/fixtures/linux-conflict.json
```

The tool reads only the supplied JSON file. It never launches a supervisor,
reads credentials, scans processes, stops a daemon, deletes a registration, or
plans a migration. Exit codes: 0 = clear registration inventory; 1 = invalid
input; 2 = multiple registrations; 3 = incomplete evidence. Every output has
`actions: []`. The output uses catalog order regardless of input order.

Fixtures also cover macOS, Windows, an empty Linux inventory, one installed
daemon, and incomplete evidence. Tests cover same-runtime pm2/oxmgr duplication,
unknown probes, malformed evidence, and duplicate entries.

Snapshots contain `platform` (`darwin`, `linux`, or `win32`) and `observations`.
Each observation has exact `backend` and `name` values from the table plus a
`state`: `present`, `absent`, or `unknown`. Missing entries become `unknown`.
Query errors, unavailable supervisor sockets, timeouts, stale receipts, and
permission errors must never be translated into `absent`. Unknown/duplicate
registration identities are rejected. Keep snapshots synthetic and exclude raw
supervisor output, command arguments, room links, tokens, and personal paths.

`conflict` means multiple registrations could contend, even if stopped or
configured differently. It does not prove concurrent execution or identical
rooms/ports. `clear` means only that this catalog has at most one registration;
it does not cover foreground/manual daemons or certify an installation safe.
`incomplete` remains true when known conflicts coexist with missing evidence.

No live inventory collector is included: even nominal status commands can start
a process-manager daemon. Future collection needs independently reviewed,
read-only evidence adapters. Installer enforcement and migration are deferred
to the policy decision; do not use this scaffold to remove either runtime.
