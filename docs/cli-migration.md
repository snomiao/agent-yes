# One package, one command family

agent-yes is a meta-harness that drives other agent harnesses. Install the
`agent-yes` package and choose the harness with `ay <harness>`:

| Legacy entry | Canonical command |
| --- | --- |
| `claude-yes`, `cy` | `ay claude` |
| `codex-yes` | `ay codex` |
| `qwen-yes` | `ay qwen` |
| `grok-yes` | `ay grok` |
| Other `<harness>-yes` aliases | `ay <harness>` |

The aliases remain compatibility entries during this deprecation. Their
argument parsing and target harness do not change. Agent launches print a
notice on stderr; version, help, and management output retain their existing
behavior. No removal date is set by this change. The `agent-yes` command and
the separate `liagent` tool are not CLI-specific aliases.

## Move an existing install

If `agent-yes` is already installed, use `ay <harness>` immediately. If the
installed package is `claude-yes`, replace it using the same package manager.
Uninstall it first because the packages expose overlapping command names:

```bash
# npm
npm uninstall -g claude-yes
npm install -g agent-yes

# Bun
bun remove -g claude-yes
bun add -g agent-yes

# pnpm
pnpm remove -g claude-yes
pnpm add -g agent-yes
```

Migrate scripts as well as interactive commands. Wrapper options go before
the harness name, and harness options go after it:

```bash
# Before
claude-yes --timeout 60s -- "run the tests"

# After
ay --timeout 60s claude -- "run the tests"
ay codex --model example-model -- "review the change"
ay ls --json
```

Install and authenticate the underlying harness separately, as before.

## Package retirement sequence

The next stable release publishes one final `claude-yes` compatibility version
before applying npm's deprecation notice to all `claude-yes` versions. That
version explains the migration and stops automatic updates of the retired
package. Installing `agent-yes` is an explicit user action. npm deprecation does not
rewrite an already installed version. An older updater can reach the final
compatibility release while it matches the canonical release; after agent-yes
advances again, that older updater may request an unpublished legacy version.
Use the manual migration above rather than relying on that old updater.

The compatibility release is published once. Any stable `claude-yes` at or
above `COMPAT_SINCE` (1.321.0, the first release carrying the compatibility
code) counts as it, so later stable releases never publish `claude-yes` again.
Each stable release then deprecates only the `claude-yes` versions the registry
does not already show as deprecated, at most 100 per `npm deprecate` call
(every call rewrites the whole packument), rereading the registry between
calls and retrying a failed call up to four times. A run with nothing left to
deprecate makes no registry write.
The beta workflow publishes only `agent-yes`. Existing published versions stay
available; deprecation does not unpublish them or delete stale directories.

The stable workflow serializes retirement, its own job `retire`, with
`agent-yes-stable-release` and `cancel-in-progress: false`. The job that
publishes `agent-yes` is not in the group: GitHub keeps one pending job per
group, so a third queued run would cancel a pending publish and leave its tag
off npm. A cancelled pending retirement loses nothing, because the newest
run's retirement does the same work. GitHub does not guarantee pending-run
order, so the helper also rereads registry state and refuses to publish a
compatibility release once one exists. All supported retirement calls must use this workflow; it cannot serialize external manual
writers or copies of older workflows already running.

Before any legacy write, the helper independently confirms the exact canonical
version, its install-index entry, and a downloaded tarball byte. A failed
canonical publish cannot silently authorize retirement. It waits within a total
30-minute retirement budget, with at most 10 seconds per readiness request and
bounded npm queries. The same budget covers propagation of the final legacy
`latest` before deprecation; the stable job `retire` allows 45 minutes in total.

The helper fails if registry state cannot be read or publication/deprecation
fails, and prints npm's own error (an auth error says that `npm deprecate`
needs `NPM_TOKEN`: trusted publishing covers `npm publish` only). The step
runs in the job `retire`, after the job `publish` has dispatched the Docker
image, with `continue-on-error`: a failure is a `::warning` annotation rather
than a failed release, it can skip neither the Docker image nor the job
`verify`, and the next stable release resumes where it stopped. It restores
the canonical package manifest even on failure. Existing versions are never automatically unpublished or
retagged for rollback. No registry changes are made by a local build or by
tests.
