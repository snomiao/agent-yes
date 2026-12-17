# `ay box` — run an agent with full permission, isolated

`ay box <cli> [args…]` runs an agent CLI with its full-permission flag inside a
container:

| CLI    | flag added                                   |
| ------ | -------------------------------------------- |
| claude | `--dangerously-skip-permissions`             |
| codex  | `--dangerously-bypass-approvals-and-sandbox` |

The box:

- sees only the current folder, mounted read-write at `/work` (plus any extra
  read-only mounts you configure) — never the rest of your home directory;
- reaches the internet, but not the host, the LAN, a tailnet (`100.64/10`),
  other containers, link-local (`169.254/16`, cloud metadata), multicast, or
  anything over IPv6;
- gets its own Docker network, created at start and removed at exit;
- gets a read-only copy of your host login with the refresh token stripped.

```bash
ay box setup          # one-time, interactive (or: ay box setup --yes)
ay box doctor         # verify engine, image, credentials, isolation
ay box claude -- "fix the failing test"
ay box --timeout 5m claude -p "do todo.md"   # ay flags before the CLI name
ay box config         # show prefs; `config set limits.memory 8g`, `config edit`
ay box gc             # remove leftovers of crashed runs
```

## How it fits into ay

`ay box claude …` becomes a normal `ay claude …` launch with a small shim named
`claude` first on `PATH`. The ay runner starts the shim in its PTY like any
CLI; the shim runs `box-exec.js claude …` (`ts/box/execEntry.ts`), which runs the real CLI in the
container. So the pid index, logs, `ay ls / tail / status / send / notify`,
auto-yes, idle timeouts and restarts work unchanged. The agent inside cannot
reach the host, so `ay send` from inside a box to other agents does not work.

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

### `ay box doctor`

Live checks, each "blocked" paired with a **control**: the same probe from an
unfirewalled container on the same network. A block counts as proven only when
the control could reach the target (required for the peer-container case):

- internet reachable; peer container, host (a listener doctor starts on the
  host for the check), tailnet, link-local, LAN gateway and IPv6 blocked;
- agent is non-root with no effective capabilities, `iptables -F` is denied,
  host home and `/Users` are absent, staged credentials are read-only;
- each enabled CLI is installed in the image; each credential is found and its
  box copy has no refresh token (values are never printed).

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

- CLI state (sessions, settings) lives in a per-folder volume
  `ay-box-state-<folder>-<hash>`, so `--continue` works across runs of the same
  folder and different folders never share state. Remove with
  `docker volume rm`.
- `cacheVolumes` (`npm`, `bun`, `pip`, `uv`, `go`) are opt-in named volumes
  **shared across all folders** — faster installs, but one box can poison
  another's cache. Leave them off for untrusted work.
- ay writes its own logs to `<folder>/.agent-yes/`, which is inside `/work`.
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
sameFolder: warn # or: worktree — run in a fresh managed worktree when another agent works here
```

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
