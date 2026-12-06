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

The stable workflow's retirement step fails if registry state cannot be read or
publication/deprecation fails. It restores the canonical package manifest even
on failure, and a retry can finish deprecation after the final version was
already published. No registry changes are made by a local build or by tests.
