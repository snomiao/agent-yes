# Native installer contract for #602

This is the next preparatory step after #618, whose inventory/catalog is included
unchanged. No production caller imports the TypeScript contracts. There is no
TypeScript-to-native installer delegation, live evidence collector, or migration adapter.
#602 remains open until its implementation is released.

The next native slice updates the actual `ayrs` parser, effective configuration,
platform renderers, and startup receipts. Extended installation requests refuse
before any supervisor operation until transactional staging/rollback is ready.
The private invite reader currently opens only on Linux:
it uses no-follow/nonblocking open, owner/mode/fstat checks and identity revalidation.
macOS extended-ACL privacy and Windows private ACLs are not implemented, so both
platforms refuse file loading rather than trusting mode bits. No native private
file loading on this Mac is claimed. Private-file startup output is redacted even
on a TTY. Raw explicit-room startup emits no installation attestation; HTTP-only
receipts capture actual port/settings, and file-based receipts require identity.

The merged #625 single-loaded-token startup/API handoff is preserved. No changes
are made to the token publisher or room-member backend. Pending settings overlays
retain explicit empty values until merge/removal, and unknown settings refuse.
The actual platform renderers have synthetic argument/env fixtures; these do not
prove manager registration, stopped staging, durable rollback or live parity.
Native Linux/Windows PR CI runs the service and private-output fixtures, including
Linux creation-time 0600 permissions, permission/content/path read races, and
Windows explicit ACL refusal. Those platform runs are pending until pushed; local
macOS checks establish its ACL refusal and the portable renderer/schema controls.

The intended policy is native Rust canonical installation after feature parity,
explicit migration only, and refusal rather than loss of unsupported settings.
`ay share join` callers retain `ay serve install --webrtc <link> --join`.

## Parity before delegation

`nativeInstallParity` accepts effective serve arguments plus an explicit list of
effective setting names. Future callers must enumerate **all** settings they
would preserve, including prior registrations and inherited settings; an empty
list does not attest to environment parity. No values go in the plan.

Capabilities describe what the **installer persists**, not what the foreground
daemon parses. They must be established by platform adapter tests, never guessed.
The checked-in current capabilities reflect `ayrs` service installation today:

| Requested behavior                                          | Current contract                                        |
| ----------------------------------------------------------- | ------------------------------------------------------- |
| Bare `--webrtc`, optional `--sighost`                       | Native service args preserve it                         |
| Explicit `--port`, HTTP-only                                | Refused: install currently forces WebRTC and drops port |
| `--join`                                                    | Refused: install drops it                               |
| ICE settings                                                | Refused pending persistence parity                      |
| Room file                                                   | Refused pending loader and persistence parity           |
| Explicit room credential link                               | Refused pending validated private transport             |
| Portless, LAN binding, TLS, token override, unknown options | Refused                                                 |
| Effective setting without explicit persistence capability   | Refused                                                 |

Tests also supply hypothetical future capabilities to pin the desired behavior.
That fixture capability set is not an implemented adapter. `--http` maps only
to explicit `--port`; only `127.0.0.1` can be treated as an equivalent native
binding. `localhost` or `::1` must not silently become an IPv4 listener. Duplicate,
malformed and unknown flags fail with reasons that never echo input values.

## Private room evidence, not a loader

The proposed `--room-file <absolute-path>` transports version 1 JSON containing
`roomUrl` and optional `memberName`. A future adapter must create it privately
and persist **only the file path** in supervisor arguments. Room credentials
must not be stored in supervisor argv, environment, receipts, or serialized plans.

`validatePrivateRoomSnapshot` validates supplied synthetic metadata/content. It
does not open a file or inject environment. The snapshot must describe a regular,
non-symlink file owned by the current user, with exact 0600 permissions on POSIX
or independently verified private ACLs on Windows. It must include a stable
identity, bounded valid JSON, version 1, valid modern room credentials, and no
unknown fields. `memberName` is optional and bounded. A member install requires
a join credential; a viewer-only file cannot satisfy `--join`.

Only a nonsecret path reference is returned. Its room binding remains in transient
memory. A copied or deserialized reference cannot prove validation. Raw-link
compatibility requires the validated file to hold the same normalized room/link;
the planner never returns that link. Before execution a future reader must open
without following symlinks, fstat the open handle, and revalidate identity/content
under the install lock. Tests of snapshots do not prove a filesystem reader safe.

## Registration and transaction requirements

`nativeInstallDecision` reuses #618 inventory ordering and unknown semantics.
Incomplete evidence, unknown running state, or multiple registrations refuse
installation even with migration opt-in. One TypeScript registration requires
explicit opt-in. A stopped source stays stopped; an absent source installs running.

`runInstallTransaction` has only an injected fixture adapter. A future dispatcher
must hold an exclusive install lock throughout preflight, snapshot, execution and
rollback. Preflight must revalidate the evidence under that lock. The snapshot
must durably capture source and target registration, config, private-file identity,
enabled/disabled state, and running/stopped state before the first mutation.

The transaction stops a running source, stages native **stopped**, verifies its
configuration, starts native only when required, and verifies its final state
before removing the old registration. Removal must then be verified. No automatic
migration happens merely because both supervisors are detected.

Every attempted mutation counts even if it rejects after partial side effects.
On failure the adapter must restore and verify native first, then restore the
source exactly from the snapshot. If native restoration fails, the transaction
does not revive the old source and reports incomplete rollback. Snapshots and
adapter error text never appear in results. A native update restores only native;
it does not restore the same registration twice. Adapters must separately test
durability, locking, platform commands, revalidation, configuration equality and
verified restoration; this fixture seam does not establish those guarantees.

## Reproduce offline checks

```sh
bun run test -- ts/nativeInstallContract.spec.ts ts/privateRoomContract.spec.ts ts/serveRegistrationInventory.spec.ts --maxWorkers=1 --coverage.enabled=false
```

Fixtures cover argument/settings loss, private file permissions and room mismatch,
all three platform catalogs, explicit opt-in, stopped-state preservation, partial
failure at each stage, stale preflight evidence, and incomplete rollback. They
never call a process manager, read a real registration, or stop a real daemon.
