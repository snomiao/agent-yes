# Managed agent worktrees

```sh
ay --worktree=admin claude -- "build the admin page"
ay --worktree=tests codex -- "add regression coverage"
```

Put `--worktree` before the CLI name. It is an agent-yes option, available to
all supported agent CLIs through either runtime. After the CLI name or `--`,
it belongs to that CLI or prompt. No short alias is claimed.

The first launch creates a new branch with that name from the **invoking
checkout's committed HEAD**, at the primary checkout's
`.agent-yes/.worktrees/<name>`. Uncommitted edits are not copied. Names are
simple branch names, without slashes or `..`. Existing branches are never
reset or checked out elsewhere automatically.

A subsequent launch reuses the directory only if Git still registers it on the
matching branch. Files and edits are preserved. A live registered agent in that
worktree (or a child directory) makes launch refuse; it never stops that agent.
An incomplete or invalid global PID registry makes reuse/removal refuse rather
than treating an omitted record as proof of idleness. Retry after a pending
write completes; the command does not discard or repair registry data.

Git operations are serialized, but this is not a universal admission lock for
other tools that start agents or edit the worktree outside this command.

The agent starts with that directory as its actual cwd, so config discovery,
logs, `ay ls`, and relative paths use the worktree. The command adds a rooted
`/.agent-yes/` entry to Git's local `info/exclude`, without editing tracked
`.gitignore` files. Existing tracked files remain tracked.

## Dependencies and watchers

Dependencies are not installed automatically and `node_modules` is never
symlinked from another checkout. If required, enter the worktree and run the
repository's normal install command, chosen according to its lockfile and docs,
before launching the agent again.

Git's exclude rules do **not** control every test runner or watcher. Configure
those tools to ignore `**/.agent-yes/**`, or restrict discovery to source/test
directories (for example `bun test ts`). Otherwise a tool launched in the primary
checkout may discover nested tests or watch files in a managed worktree. This
repository's Vitest discovery already limits itself to `ts/` and
`tests/ui-logic/`.

## Removal

Run from another checkout of the same repository:

```sh
ay worktree rm admin
```

Removal refuses a live registered agent, uncommitted or untracked changes,
commits not merged into the invoking checkout's HEAD, and removal from inside
the target directory. It uses `git worktree remove` without `--force` and leaves
the branch intact. Merge or retain your work explicitly before removing it.
An ignored dependency directory may be removed with the worktree; Git does not
consider ignored build artifacts uncommitted source changes.
