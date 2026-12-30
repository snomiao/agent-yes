# `ay box` — run an agent with full permission, isolated

`ay box <cli> [args…]` runs an agent CLI with its full-permission flag inside a
container:

| CLI    | flag added                                   |
| ------ | -------------------------------------------- |
| claude | `--dangerously-skip-permissions`             |
| codex  | `--dangerously-bypass-approvals-and-sandbox` |

The box:

- never writes your working copy by default: it works in a **private clone** of
  your repo at `/work` (see [Fork mode](#fork-mode-the-default)) and hands the
  result back as a branch. `--rw` mounts the real folder read-write, `--ro`
  read-only. Plus any extra read-only mounts you configure — never the rest of
  your home directory;
- reaches the internet, but not the host, the LAN, a tailnet (`100.64/10`),
  other containers, link-local (`169.254/16`, cloud metadata), multicast, or
  anything over IPv6;
- gets its own Docker network, created at start and removed at exit;
- gets a read-only copy of your host login with the refresh token stripped.

What `ay box` runs outside the container (docker, git, the launcher itself) gets
nothing from the folder's `.env` files, and its preferences are always your own.
stderr names the agent-yes settings of such a file, which are not used. The same
goes for `ay prune --worktrees`.

```bash
ay box setup          # one-time, interactive (or: ay box setup --yes)
ay box doctor         # verify engine, image, credentials, the mode, isolation
ay box claude -- "fix the failing test"      # fork: result on branch ay/box/<id>
ay box claude -p "do todo.md"                # ends by itself when done, then hands back
ay box --branch feat/parser codex            # work on (or continue) a named branch
ay box codex --branch feat/parser            # same: box flags work on either side
ay box --ro claude -p "explain the build"    # read-only, nothing comes back
ay box --rw claude                           # edit the real folder (old behaviour)
ay box ls             # runs and where their work went
ay box apply <id>     # a run's changes onto your working copy, uncommitted
ay box drop <id>      # discard a run (its ay/box branch, clone, record); asks first, --yes skips
ay box config         # show prefs; `config set limits.memory 8g`, `config edit`
ay box gc             # finish interrupted hand-backs, prune handed-back clones, leftovers
```

## Fork mode (the default)

`ay box <cli>` in a git repo makes a **private clone of the repo at HEAD** on
the host and mounts that at `/work`. Your checkout, your index and your stash
are never written; nothing reaches them until you merge or apply.

- **Own `.git`, borrowed objects.** The clone is made with `git clone --shared`
  from the repo's common git dir: it has its own `.git` directory (refs, index,
  config, hooks) and borrows the host's object store through
  `objects/info/alternates`. That store is mounted **read-only** at the same
  path inside the box, so nothing is copied and nothing in the host's `.git` is
  writable from the box. The host `.git` itself is never mounted or linked (a
  worktree's gitdir points at host paths, and a writable host `.git` would let
  the box plant hooks or config the host later runs).
- **gc caveat.** A `--shared` clone breaks if the host prunes objects it
  borrows. ay keeps them reachable: every run has a host ref
  `refs/ay-box/<id>` (the start commit, then the handed-back tip) plus its
  branch. Do not delete those refs while you still want the clone; `ay box
  drop <id>` removes them together with the clone.
- **Same subdir.** Launched from `repo/src/app`, the agent starts at
  `/work/src/app` in a clone of the whole repo. CLI trust entries are set for
  `/work`, which covers every subdir.
- **Dirty working copy.** The box starts from HEAD only. If anything is
  uncommitted, ay prints a loud warning listing what is left out (staged,
  unstaged, untracked) and repeats it in the end-of-run summary;
  `--skip-dirty-warning` hides it. `--include-dirty` carries staged, unstaged
  and untracked (not ignored) changes in — via `git stash create` (your stash
  list is untouched) plus the untracked files — as one commit "ay box: carried
  uncommitted changes" in the clone. `ay box apply` then applies only what the
  box did on top of that.
- **Ignored files are never copied** (`node_modules`, `.env*`, build output).
  `--include <path>` (repeatable) copies one in, e.g. `--include .env.local`;
  it stays out of the hand-back. `node_modules` is never copied — host binaries
  are for your OS, the box is Linux — the box installs dependencies itself,
  with a package-cache volume per repo (`repoCache`, on by default) so a fresh
  clone does not install cold.
- **Not a git repo?** The folder is copied (copy-on-write clones on APFS,
  `node_modules` skipped) to `~/.agent-yes/box/wt/…`, `git init` + one commit
  happen **in the copy only**, and the result comes back as a patch. ay refuses
  `/`, your home directory (or anything above it), and folders over
  `copyLimitMb` (default 2048). The real folder is never `git init`ed.
- **Submodules** initialized on the host are cloned the same way (`--shared`
  from the host's copy, at the commit the superproject records); others stay
  empty. **Git LFS**: the clone checks out pointer files (`GIT_LFS_SKIP_SMUDGE`);
  the box cannot reach the host's LFS store.

### Where the clone lives

1. If your checkout is at `<anywhere>/{ws|gh}/<owner>/<repo>/tree/<name>` (one
   folder per branch), the clone is its sibling
   `…/<repo>/tree/<branch with / → ->`, e.g. `tree/ay-box-20261218-a1b2` or,
   with `--branch feat/readonly`, `tree/feat-readonly`.
2. Otherwise `~/.agent-yes/box/wt/<repo>-<hash>/<branch with / → ->` — never
   inside the repo.

### Box flags

`--fork`, `--rw`, `--ro`, `--branch <name>`, `--include-dirty`,
`--include <path>`, `--skip-dirty-warning`, `--prune-on-exit` and `--keep` are
ay's on **either side of the CLI name**: `ay box claude --branch feat/x -p "…"`
is the same run as `ay box --branch feat/x claude -p "…"`. A literal `--` ends
them: everything after it goes to the CLI untouched (`ay box claude -- --keep`
gives claude the text `--keep`). None of these names is a claude or codex flag
today; if a CLI ever gains one, ay still takes it and prints a one-line note.

### One-shot runs

A run with `-p`/`--prompt` (on either side of the CLI name), or one whose stdin
is not a terminal, ends by itself once the agent is done: after 30 s idle with
no working marker on screen ay types the CLI's exit command, waits for the run
to hand its work back, and exits. Pick another idle time with `--timeout 2m`,
or keep the session open with `--timeout 0`. `ay box codex exec "…"` exits on
its own and is left alone. Interactive runs are unchanged.

With stdout not a terminal (`ay box claude -p "…" > out.log`, a script, an
agent's shell tool), ay starts the run in the background as it does for any
`ay <cli>` and returns at once with its pid; `out.log` gets that notice. The
run still ends, hands its branch back and writes its summary to its own log:
follow it with `ay tail <pid>`, read it afterwards with `ay cat --all <pid>`,
and `ay box ls` shows it as running until then. Add `--attach` to wait for it
in the foreground instead, with the agent's output in `out.log`.

If the box cannot start (the container engine does not answer, the image
cannot be built, a login is missing, the clone is gone), the run stops with
`ay box: cannot start: …` and the reason, instead of being restarted as if
the CLI had crashed.

### Branches

- Without `--branch`: a new branch `ay/box/<yyyymmdd>-<rand4>` from HEAD.
- `--branch <name>`: if `<name>` does not exist it is made from HEAD; if it
  does, the clone starts from its tip and keeps committing there. ay never
  resets or force-moves it. If the clone folder for that branch exists and is a
  box clone of the same branch, it is **reused** (that is how a later run
  continues there); if it is anything else (your worktree, another branch), ay
  refuses.

### Hand-back

When the agent exits (or is stopped), ay commits anything uncommitted in the
clone as "ay box: wip" — **inside a helper box** (no network, no
capabilities, the box user), because after a run the clone's `.git` is
box-written and the host must not run git in it (its config could name
commands such as `core.fsmonitor`). The host then only `git fetch`es from the
clone, which runs git's upload-pack — documented as safe on untrusted
repositories (no hooks, no config-defined commands). No other command of ay
runs git in a clone on the host, nor in a work tree that was made from one:
`ay ls` and the console show the branch of the run and no counts of changes,
`ay ws` says why it has no status, and a clone cannot be forked or refreshed,
nor can `ay box` or `ay --worktree` make another checkout from it. (Typed in a
clone, `ay box` asks `git rev-parse` where it is, which starts no program.)
The console does not offer it as a checkout of its repository. The branch is
updated:

- `ay/box/<id>`: always (it is ay's);
- `--branch <name>`: only when it is a fast-forward and not checked out;
  otherwise `<name>` is left alone and the work goes to `ay/box/<id>`.

ay prints the diffstat and the commands:

```text
ay box: run 20261218-a1b2 finished
  branch  ay/box/20261218-a1b2 (2 files changed, 14 insertions(+), 3 deletions(-))
  merge   git merge ay/box/20261218-a1b2
  apply   ay box apply 20261218-a1b2   (changes onto your working copy, uncommitted)
  drop    ay box drop 20261218-a1b2
  clone   kept at /x/ws/acme/widget/tree/ay-box-20261218-a1b2
```

`ay box drop <id>…` asks before it removes anything when it runs on a
terminal; `--yes` (`-y`) skips the question, and without a terminal it does not
ask. `drop`, `apply`, `ls` and `gc` reject flags they do not know instead of
reading them as run names.

`ay box apply <id> [path…]` applies all of a run's changes, or only the given
paths, as uncommitted changes (3-way if a plain apply does not fit). For a
non-repo folder it applies the patch onto the folder.

If a run is killed before it can hand back, `ay box gc` does it.

### Cleanup

Clones are **kept** by default. `ay prune --worktrees` (and `ay box gc`)
removes kept clones whose work is already on their branch: owner gone, handed
back, and — checked in a helper box — HEAD still the handed-back tip with
nothing uncommitted. A clone with newer work is kept and reported.
`--prune-on-exit` deletes the clone after a successful hand-back, as soon as the
runner has ended (`ay box config set pruneOnExit true` makes that the default;
`--keep` overrides it). The fetched branch always survives. If the run goes on by
then (by `ay restart`, after a crash, or as the next run for the same `--branch`),
the clone stays until that work is handed back as well. Where nothing comes after
all, `ay box gc` removes it.

What you put where a clone was, a work tree for its branch, say, is yours: no
command of ay takes it for the clone. ay knows a clone by the time at which its
directory was made, since an agent can change everything else about it. Where it
cannot tell (the run is of an older version, or the file system does not keep
that time), `ay box drop` refuses and leaves the choice to you: delete the
directory, or move it away. Without the run's record, ay would treat a clone like
any checkout of yours.

### Resume

A CLI prints how to resume its session when it exits. In a box that command
would be wrong (the session lives in the box's state volume) and dangerous (it
would run `--dangerously-skip-permissions` on the host), so ay rewrites it:

```text
Resume in the box: ay box claude --resume <session>
```

(`ay box codex resume <session>` for codex). ay records which run printed
which session, so that command resumes in the **same clone and branch** (the
clone is re-made from the branch if it was pruned, unless a later run has one for
that branch by then), with the same `/work/<rel>` path and the same per-repo
state volume — the session file is found. A run started with `--rw`/`--ro`
resumes in the same folder with the same mode.

## Modes

| mode             | `/work`                   | your folder     | result                         |
| ---------------- | ------------------------- | --------------- | ------------------------------ |
| `fork` (default) | private clone (or a copy) | never written   | branch `ay/box/<id>` (a patch) |
| `--rw`           | the folder, read-write    | edited directly | in place                       |
| `--ro`           | the folder, read-only     | never written   | nothing (analysis only)        |

Set the default with `ay box config set mode rw` (or in `ay box setup`).
`--rw` prints a one-line notice. In every mode ay's own logs go to
`<cwd>/.agent-yes/` on the host (written by the host-side runner).

## How it fits into ay

`ay box claude …` becomes a normal `ay claude …` launch with a small shim named
`claude` first on `PATH`. The ay runner starts the shim in its PTY like any
CLI; the shim runs `box-exec.js run claude …` (`ts/box/execEntry.ts`), which runs
the real CLI in the container. What it mounts, the run's record says. So the pid
index, logs, `ay ls / tail / status / send / notify`, auto-yes, idle timeouts and
the restart after a crash work unchanged. The agent inside cannot reach the host,
so `ay send` from inside a box to other agents does not work.

bun, too, goes by files of the directory it is started in. So whatever is started with
it for a boxed run (the shim, the clean-up, another `ay` for a restart, an update or a
message) starts in the root directory. What belongs in the run's directory goes there
by itself (`ts/box/outside.ts`).

`ay restart` puts a running agent into its box again where it finds the shim in the
environment of its runner: on Linux, with the native runner. Elsewhere, and once the
agent has ended, it would start the CLI on the host. It refuses then, and names the
command that goes on with the run in its box. (A CLI names its session when it ends,
so stop a running one first.) The console's restart refuses as well. Both know the
agents of a run by its record, so not after `ay box drop`. While one `ay restart` of
an agent is under way, another one is refused: it would start a second agent in the
clone.

After a run its log stays readable: the hand-back summary ends with
`log  ay cat --all <pid>` (`ay tail` is for live agents; for an exited one it
says so and points there). ay writes that log in the clone's `.agent-yes/`;
when the clone is pruned (`--prune-on-exit`, `ay box gc`) the logs move to
`~/.agent-yes/box/logs/<id>/` first and `ay cat --all <pid>` follows them.
`ay result` has nothing for a box run: the agent cannot reach the host's ay
to `ay result set` one, so read the log or the branch instead.

## Engine

`ay box` uses the `docker` CLI you already have, in its **current context**
(OrbStack, Docker Desktop, colima, a remote `DOCKER_HOST`, or podman's
docker-compatible CLI). It never installs an engine and never switches your
context. With no working engine, `ay box setup` / `doctor` list the options
and stop.

Quirks handled:

- **Credential helper not on PATH.** When `~/.docker/config.json` names a
  `credsStore` (e.g. `osxkeychain`) whose `docker-credential-*` binary is not on
  `PATH`, box appends the engine's bin dir (e.g. `~/.orbstack/bin`) to the PATH
  it gives docker. `doctor` reports it.
- **Docker Desktop on macOS** reaches the host through its NAT VM
  (`192.168.65.x`, `host.docker.internal`); those ranges are blocked.
- **OrbStack** exposes the host at `0.250.250.x` and machines on `198.19.x`;
  both ranges are blocked.
- **Linux hosts**: bind mounts keep numeric owners, so the box user is given
  your uid/gid at start and files in `/work` stay yours.

### Image

The box image is built locally `FROM` the base image you choose (default
`snomiao/agent-yes:latest`; any image with `apt-get` or `apk` works, e.g. the
mini image). It adds only `iptables`, `setpriv` and any enabled CLI the base
lacks, and is tagged `agent-yes-box:<hash of base id + Dockerfile>` — a new
base or CLI set builds a new tag, otherwise the cached one is reused. The build
gets the Dockerfile on stdin and no build context.

## Isolation

The entrypoint (generated per run, mounted read-only) runs as root only to:

1. install `iptables` OUTPUT rules: allow `lo`, ESTABLISHED/RELATED, DNS to
   the resolvers in `/etc/resolv.conf`, then your `allowHosts` exceptions, then
   REJECT `0/8 10/8 100.64/10 127/8 169.254/16 172.16/12 192.0.0/24
   192.168/16 198.18/15 224/4 240/4`; drop all IPv6 egress except `lo`. Any
   failure aborts the container (fail closed);
2. prepare each CLI's state dir and credential link;
3. `setpriv` to the image's unprivileged user with no inheritable caps, an
   empty bounding set and `no_new_privs`, then exec the CLI.

The container gets `NET_ADMIN`/`NET_RAW` only for step 1, runs with
`--security-opt no-new-privileges` and `--init`, never `--privileged`, never
the Docker socket. Nothing the agent runs can change the rules afterwards.

`allowHosts` entries (`host`, `host:port`, `cidr`, `cidr:port`) punch holes in
the private ranges, e.g. an internal registry. Hostnames are resolved inside
the box at start; one that does not resolve stops the run.

Public addresses — including your own public IP — are internet. Anything you
expose publicly is reachable from the box like from anywhere else.

### Whose settings count

What runs on the host for a boxed agent goes by your settings, not by the
project's: the agent can write its files. `ay box` takes nothing from
`.agent-yes.config.*`, `.agent-yes/config.ts` or `.env` in the project, and tells
you when there are any. Put what boxed agents need into
`~/.agent-yes.config.yaml`.

### `ay box doctor`

Live checks, each "blocked" paired with a **control**: the same probe from an
unfirewalled container on the same network. A block counts as proven only when
the control could reach the target (required for the peer-container case):

- internet reachable; peer container, host (a listener doctor starts on the
  host for the check), tailnet, link-local, LAN gateway and IPv6 blocked;
- agent is non-root with no effective capabilities, `iptables -F` is denied,
  host home and `/Users` are absent, staged credentials are read-only;
- each enabled CLI and git are installed in the image; each credential is
  found and its box copy has no refresh token (values are never printed);
- the configured **mode** works: for `fork`, a full round trip on a throwaway
  repo (private clone with borrowed objects → a write and the wip commit in a
  helper box → fetched back as a branch); for `rw`/`ro`, that `/work` is
  writable/read-only.

## Credentials

The host stays the only refresher; the box can never write back.

- **Where:** setup records _where_ each login lives, never the secret:
  claude — the macOS login Keychain item `Claude Code-credentials` (read with
  `security find-generic-password -w`, which only reads; macOS may ask once to
  allow access), else `~/.claude/.credentials.json` (or under
  `$CLAUDE_CONFIG_DIR`); codex — `~/.codex/auth.json` (or `$CODEX_HOME`).
- **Strip:** claude keeps only `claudeAiOauth.{accessToken, expiresAt, scopes,
  subscriptionType, rateLimitTier}` (no refresh token, no MCP server logins).
  codex keeps its file with `tokens.refresh_token` blanked and `last_refresh`
  set to now, so it does not attempt a refresh it cannot complete.
- **Stage:** per run, a `0700` dir under `~/.agent-yes/box/runs/<id>/` holds the
  stripped copy; the whole dir is mounted read-only and the CLI's credential
  path inside the box is a symlink into it. Re-copies are atomic renames inside
  that dir (a single-file bind mount would keep the replaced inode).
- **Watch:** every 30 s box checks the host login (file mtime, or the Keychain
  item's modification date — no secret read). On change it re-stages the
  stripped copy. Within 10 minutes of expiry it runs the CLI's own cheap auth
  command on the host (`claude auth status`, `codex login status`; configurable
  as `clis.<cli>.refreshCommand`) and warns if the login still did not renew.
- **Does the CLI re-read it mid-run?** claude: **yes** — measured with one
  long-lived boxed claude: a turn on an invalid staged token failed with 401;
  after the valid token was re-staged, the next turn succeeded without a
  restart. codex: treated as **read at start only** (not measured mid-run).
  When the host login changed during a codex run and codex then exits with an
  error, box restarts it once with the new login. Interactive sessions are
  also restarted by the ay runner's own crash restart.

Tokens are never printed, logged or written to prefs.

## State, caches, cleanup

- CLI state (sessions, settings) lives in a per-repo volume
  `ay-box-state-<repo>-<hash>` (keyed by the repo's git common dir, so every
  clone, worktree and subdir of a repo shares it; a non-repo folder gets its
  own), so `--continue` and `--resume` work across fresh clones and different
  repos never share state. Package downloads go to a per-repo
  `ay-box-pkg-<repo>-<hash>` volume (`repoCache: false` turns it off). Remove
  with `docker volume rm`.
- `cacheVolumes` (`npm`, `bun`, `pip`, `uv`, `go`) are opt-in named volumes
  **shared across all folders** — faster installs, but one box can poison
  another's cache. Leave them off for untrusted work.
- ay writes its own logs to `<cwd>/.agent-yes/`, which is inside `/work`
  (in a fork: inside the clone, excluded from the hand-back).
- Run records (which clone, branch, sessions) live in
  `~/.agent-yes/box/records/`; non-repo patches next to them.
- Every run removes its container, network and staging dir on exit or signal;
  a detached janitor does the same if the run is SIGKILLed. `ay box gc` (and
  `doctor`) remove anything left by a crashed run.

## Prefs

`~/.agent-yes/box.yaml` (next to agent-yes's other state; `$AGENT_YES_HOME`
moves it), mode `0600`:

```yaml
engine: docker
image: snomiao/agent-yes:latest
clis:
  claude:
    {
      enabled: true,
      credential: { kind: keychain, service: Claude Code-credentials, account: alice },
    }
  codex: { enabled: true, credential: { kind: file, path: /home/alice/.codex/auth.json } }
allowHosts: ["10.0.0.5:5432"]
mounts: ["/data/reference:/ref"] # read-only
cacheVolumes: []
limits: { cpus: "4", memory: 8g }
mode: fork # or: rw | ro (per run: --fork / --rw / --ro)
pruneOnExit: false # delete a fork's clone after hand-back (per run: --prune-on-exit / --keep)
repoCache: true # per-repo package-cache volume
copyLimitMb: 2048 # largest non-repo folder fork mode copies
```

Older files with `sameFolder: warn|worktree` still load: the key is ignored
(fork mode replaces it), `ay box config` / `doctor` say so, and the next save
drops it.

## Extending: backends, remote, load balancing

Everything engine-specific goes through `ContainerBackend` (`ts/box/backend.ts`):
`health()`, `capacity()`, image id/pull/build, network create/remove,
run/run-and-capture/start, container IP, remove, list owned resources, and the
release commands the janitor runs. The Docker CLI backend
(`ts/box/dockerBackend.ts`) is the only one today. Planned seams, not built:

- **Other engines** (podman natively, Apple `container`, …): one more class.
- **Remote containers** (a remote `DOCKER_HOST`/ssh context, a cloud runner):
  such a backend reports `local = false`. Bind mounts do not exist there, so the
  working folder and the staged credentials must be **shipped** (synced in, and
  results synced back) instead of mounted. TODO in `backend.ts`.
- **Load balancing** across engines/hosts: `capacity()` (cpus, memory, running
  boxes, a per-backend concurrency cap) and `health()` are what a scheduler
  needs to pick the least-loaded healthy backend per run.
