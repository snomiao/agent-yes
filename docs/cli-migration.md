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

Later stable releases detect the registry deprecation and skip the old package.
The beta workflow publishes only `agent-yes`. Existing published versions stay
available; deprecation does not unpublish them or delete stale directories.

The stable workflow serializes publication and retirement with
`agent-yes-stable-release` and `cancel-in-progress: false`. GitHub does not
guarantee pending-run order, so the helper also rereads registry state and
refuses to write an older version over a newer legacy `latest`. All supported
retirement calls must use this workflow; it cannot serialize external manual
writers or copies of older workflows already running.

Before any legacy write, the helper independently confirms the exact canonical
version, its install-index entry, and a downloaded tarball byte. A failed
canonical publish cannot silently authorize retirement. It waits within a total
30-minute retirement budget, with at most 10 seconds per readiness request and
bounded npm queries. The same budget covers propagation of the final legacy
`latest` before deprecation; the stable job `publish` allows 120 minutes in total.

The step fails if registry state cannot be read or publication/deprecation
fails. It restores the canonical package manifest even on failure. A failed
deprecation can leave the compatibility version published; retrying the helper
can finish without publishing it twice. Existing versions are never
automatically unpublished or retagged for rollback. No registry changes are
made by a local build or by tests.
