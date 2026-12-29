# Watch local fleet roles

`ay lane` adds an optional macOS watcher to [ay fleet](../../docs/fleet.md).
One process watches the selected roles. It uses the fleet registry, lock,
bootstrap prompt, launcher and delivery commands. No background service is
installed. You choose when to run it.

## Build and try it

Use a checkout with the lane commands and a compatible Rust runner. Build the
library yourself and review its dependencies. A native module runs with your
user permissions. Only register a library you trust.

```sh
bun install --frozen-lockfile
bun run build
cargo build --locked --release --manifest-path modules/lane/Cargo.toml
bun ./dist/agent-yes.js fleet lane --help
```

With a version of `ay` that includes [the local module loader](https://github.com/snomiao/agent-yes/issues/787)
and `fleet lane`, register the library explicitly.

```sh
ay mod add lane ./modules/lane/target/release/liblane.dylib
ay lane --help
```

For development without a loader, run the same watcher against the local build.

```sh
./modules/lane/target/release/ay-lane --ay "$PWD/dist/agent-yes.js" plan -f fleet.yaml
```

### Two roles

Save this as `fleet.yaml` next to two existing, separate local directories.
Review the file before starting an agent. The watcher pins the resolved
configuration, including the prompts, for the duration of a run. It refuses
changed instructions at the next reconciliation. Restart it to accept edits.

```yaml
version: 1
fleet: alpha
agents:
  build: { cli: codex, cwd: ./one }
  review: { cli: codex, cwd: ./two, mode: on-demand }
```

```sh
ay lane plan -f fleet.yaml --json
ay lane wake build --dry-run -f fleet.yaml
ay lane wake build -f fleet.yaml
ay lane run --role build,review -f fleet.yaml
```

In another terminal in the same directory, try the on-demand role.

```sh
ay lane status
printf '%s\n' 'Review the staged changes' | ay lane wake review - --id review-1
ay lane stop review
ay lane wake review --resume
```

The one-shot commands also work as `ay fleet lane <command>`. Only `run`
requires the native watcher. It stays in the foreground. Terminating it
leaves the workers running. One watcher can hold the lock for a fleet.

- `run` requires an explicit role list. It attaches to verified live roles.
  An unowned role stays unowned until you explicitly wake it or adopt it
  through the fleet manager. After adopting, start the watcher again.
- Workers launched by the lane have wrapper retries disabled so that one
  manager controls restarts. A worker you adopt retains its existing retry
  settings until it exits. Check those settings before handover.
- A resident role restarts on an unexpected exit. A completion, user abort
  or fatal exit ends the run. An on-demand role starts on `wake` and stays
  down after it exits. There is no automatic idle shutdown.
- When a stream CLI exits before its wrapper, the watcher waits for the
  wrapper to finish writing the final status. During that interval it
  reports a conflict and refuses to send, stop or launch another worker.
- `wake` accepts a role, exact checkout path or unambiguous repository
  shorthand. It searches the configured local roles only. The primary
  `owner/repo/tree/main` checkout also accepts `owner/repo` or `repo`.
  Use a path or role for sibling worktrees.
- A wake without a message reuses a running worker. A message goes through
  the normal `ay send` checks, including recent reads when required. Check
  `ay tail` first. The manager stores hashes and results for the last 64
  requests per role. Repeating an ID with different text fails. Without an
  ID, identical messages deduplicate for 60 seconds. A queued or uncertain
  delivery is never retried automatically. Check the target before sending
  again. A crash after reservation can leave a request unconfirmed.
- `stop` and `ay fleet down` persist a hold before requesting shutdown.
  Check `status` to confirm the PID has gone. Use `wake --resume` to clear a
  hold or restart a paused role. A failed or interrupted launch keeps its
  reservation whenever delivery to the launcher is uncertain.

## Hand over one role

1. Compare independent records before changing either supervisor. For
   example, an inventory file for one role could contain
   `{"build":{"pid":1111,"agentId":"aaaa1111bbbb"}}`. Run
   `ay lane plan --role build --owners inventory.json --json`. This checks
   the PID, ID, CLI, checkout and process age without adopting anything.
2. Investigate any `conflict`. A live PID can be absent from the index.
   A checkout can also have several possible owners. Keep the original
   manager responsible until you can verify the match independently.
   The watcher cannot discover a worker missing from both sources.
3. For a verified match, disable restart for that role in the old manager
   and confirm it has released the worker. Preserve the old configuration.
   Use `ay fleet adopt build <agent-id>` if the fleet has no reservation.
   Check `ay lane status --role build` and then run
   `ay lane run --role build -f fleet.yaml`.
4. To roll back, detach the watcher, check the current owner, then
   `ay lane release build`. Release clears the lane policy and receipts
   while preserving the fleet record and running worker. Re-enable the
   previous manager only after confirming it will reuse that same owner.
   `ay mod rm lane` removes the command registration.

Use dedicated local directories. Shared workspaces, remote hosts and
provisioning during restart are outside the scope of this watcher. The
fleet lock serializes cooperative local operations. Independent launchers
and old clients that discard lane metadata can still race. Do not let
two managers supervise the same role.

## How it works

The watcher uses a single kqueue for process exits and fleet state changes.
It rechecks the state digest after subscribing to cover atomic replacements.
It requests a timeout only for a pending registration or a restart deadline.
This follows [Apple's guidance on avoiding timer wakeups](https://developer.apple.com/library/archive/documentation/Performance/Conceptual/EnergyGuide-iOS/MinimizeTimerUse.html).
A short-lived fleet command handles each reconciliation. A corrupt index,
missing process table or changed configuration stops reconciliation. Inspect
the state before starting the watcher again.

The watcher allows up to 60 seconds for a launch to register. It waits at
least 20 seconds for a replacement after an explicit restart or CLI update.
Other rapid failures back off for 1, 2, 4, 8 and 16 seconds. After five
attempts the watcher pauses until an explicit resume. A healthy minute
resets the count. Recovery sends the role briefing without the previous task.

## Verify locally

```sh
cargo test --locked --manifest-path modules/lane/Cargo.toml
cargo clippy --locked --manifest-path modules/lane/Cargo.toml --all-targets -- -D warnings
node node_modules/vitest/vitest.mjs run ts/fleetLane.spec.ts ts/fleet.spec.ts --coverage.enabled=false
```

On macOS, after building the library and CLI above, pass the absolute path
of a compatible native `agent-yes` binary to the offline integration check.
It copies the build into a temporary home and uses a fake CLI on a private
PATH. It needs no account.

```sh
python3 modules/lane/tests/smoke.py "$PWD/rs/target/debug/agent-yes"
```
