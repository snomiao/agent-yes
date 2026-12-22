# agent-yes on Kubernetes (GKE / EKS / any cluster)

> Status: **design draft — not implemented.** YAML below is a sketch: field names
> follow the upstream docs as of Oct 2026 and have not been applied to a cluster.
> Overview and alternatives: [README.md](./README.md).

## Goal

`POST /api/spawn {from: "owner/repo@branch", cli, prompt}` should be able to start
the agent in a **new isolated pod**, with its own:

- workspace volume;
- credentials;
- CPU/memory limits;
- outbound network policy.

`ls` / `send` / `tail` / the web UI should keep working across all those pods as if
they were local.

## What carries over, what breaks

agent-yes has no central daemon. Wrappers coordinate through **files on one host**
([architecture.md](../architecture.md#process-model--ipc)):

| Mechanism                          | Inside one pod                                                                                            | Across pods                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `$AGENT_YES_HOME/pids.jsonl` index | needs shared PID namespace **or** namespace-independent liveness (see `shareProcessNamespace` below)      | not visible → hub must aggregate                 |
| FIFO `fifo/<pid>.stdin` for `send` | works (with explicit group-rw modes across split UIDs)                                                    | not reachable → `send` goes over HTTP to the pod |
| `<cwd>/.agent-yes/<pid>.raw.log`   | works (with explicit group-rw modes across split UIDs)                                                    | not visible → `tail` goes over HTTP to the pod   |
| Reaper (`reaper.jsonl`, pgid kill) | works inside the `agent` container; cross-container signaling needs a shared PID namespace or IPC control | n/a: pod deletion is the reaper                  |
| `ay serve` stateless observer      | works (subject to PID-namespace liveness contract when split into a sidecar)                              | becomes the per-pod API; a hub fans out to many  |

So the model is: **one pod = one agent-yes host**, with one caveat when splitting
`agent` and `ay serve` into separate containers without a shared PID namespace
(see Security below). The new cluster pieces are a spawn target that creates pods
and a hub that talks to them.

## Architecture

```
            ┌──────────── hub: ay serve (fleet view, holds the k8s client) ────────────┐
 POST /api/spawn {from, cli, prompt, target: "k8s"}                                    │
            │ 1. allowlist / provisionHook gate (unchanged, runs on the hub)            │
            │ 2. create SandboxClaim (or Pod) labelled agent-yes/*                      │
            ▼                                                                           │
 ┌─ workspace pod ── runtimeClassName: gvisor | kata ─────────────────────────┐        │
 │ init  provision:   codehost provision → /ws/<owner>/<repo>/tree/<branch>    │        │
 │ main  agent:       ay <cli> -- <prompt>        (uid 1000, no token)         │◄───────┘
 │ side  ay-serve:    ay serve --token $TOKEN     (uid 1001, token Secret)     │ ls/send/tail
 │ vols  /ws (PVC), /agent-yes-home (PVC, group-shared), token (sidecar only) │  over HTTP
 └────────────────────────────────────────────────────────────────────────────┘
```

### Spawn targets

Add a `target` to `/api/spawn`, with `local` as the default (today's path):

- **`local`**: unchanged.
- **`k8s`**: the hub runs the existing gate (allowlist / `provisionHook`), then turns
  the request into a `SandboxClaim` from a template, or a bare Pod on clusters without
  agent-sandbox. Request fields map as follows:
  - **Bare Pod / direct Sandbox:** `from` → init-container args;
    `cli` + `prompt` → main-container args. A `SandboxClaim` only references a
    `SandboxTemplate` and has no per-claim argument overrides, so a claim-based cold
    start must either have the hub generate a one-off template per request, or use the
    post-claim provisioning described for warm pools below. **Cross-pod `fork` is out of scope for the
    initial target:** `fork.fromCwd` names a local worktree whose path and Git
    metadata do not exist on the new pod's independent PVC. Supporting it needs a
    source-transfer step (push a branch, or clone from the hub) or a shared volume;
    until then `fork` stays `target: local`.
  - **Warm pool (`SandboxWarmPool`):** warm pods run their `initContainers` _before_
    a claim arrives, so repo/branch provisioning and agent start happen **post-claim**
    (for example, via a claim-time RPC or controller exec into the claimed pod rather
    than static init-container args). Claim-based cold starts follow the same rule.
  - owner / repo / branch / requesting agent → Kubernetes labels disallow `/` and cap
    values at 63 characters, so encode or hash `owner/repo` and `branch` for selector
    labels (`agent-yes/repo`, `agent-yes/branch`, `agent-yes/parent`) and store the raw
    values in pod annotations.
- **Later, `ax`**: translate the same request into AX `Workspace` + `Task`
  ([google-ax.md](./google-ax.md)).

Shape the request so the mapping to AX stays trivial:

- `git: [{repo, branch}]`
- `mcp: [...]`
- `egress: {allow: [host:port]}`
- `resources: {cpu, memory}`
- `isolation: container | gvisor | microvm`

### Hub aggregation

- **`ay ls` / web UI:** merge the local `pids.jsonl` with `GET /api/ls` (and
  `GET /api/ls/subscribe` for live updates) from each pod. Pods are found with a
  label selector (`agent-yes/managed=true`).
- **`ay send <kw>` / `tail`:** resolve the keyword to `(pod, pid)`, then use the pod's
  `ay serve` HTTP API instead of a FIFO.
- **Connection to pods:** start with in-cluster Service DNS per pod. agent-sandbox
  already gives each Sandbox a stable hostname and a router. A pod-initiated reverse
  tunnel to the hub is the stricter option (see Security).

## Isolation, per provider

| Concern                  | GKE                                                        | EKS                                                                                                                         | kind / other                                                |
| ------------------------ | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Sandbox runtime          | GKE Sandbox (gVisor) node pool, `runtimeClassName: gvisor` | Install gVisor or Kata yourself (Kata needs bare-metal / nested-virt nodes); or **Fargate** (one microVM per pod, EFS only) | gVisor / Kata installed by you                              |
| agent-sandbox controller | **Managed** GKE feature                                    | Open-source controller                                                                                                      | Open-source controller                                      |
| Model auth without keys  | Claude on **Vertex AI** + Workload Identity                | Claude on **Bedrock** + EKS Pod Identity (EC2 nodes only; on **Fargate** use IRSA)                                          | API-key Secret                                              |
| Egress allowlist         | FQDN network policy (Dataplane V2)                         | Cilium FQDN policy, or an egress proxy (only with a node/VPC rule that drops all other outbound traffic)                    | Cilium / egress proxy (with an enforced drop-all-else rule) |
| Workspace volume         | PD / Filestore                                             | EBS / EFS (Fargate: EFS)                                                                                                    | local-path                                                  |
| Idle suspend             | Agent Substrate (preview, see google-ax.md)                | not available → scale-to-zero by deleting idle pods                                                                         | same as EKS                                                 |

### Credentials

- Claude subscription OAuth credentials are tied to a machine and don't belong in a
  pod. `examples/gcp.sh` already requires an API key for Cloud Run for this reason.
- Prefer **cloud-provider identity** (Vertex / Bedrock), so no long-lived model key
  exists in the pod at all.
- Or use a **credential-injecting egress gateway**: the pod sends requests to the
  model API without a key, and the proxy adds it. This is AX's `Gateway` pattern,
  and it gives the "loop local, tools remote" security benefit while keeping
  closed CLIs in the pod ([deepseek.md](./deepseek.md#where-the-loop-runs-remote-everything-or-remote-tools-only)).
- Otherwise use one k8s Secret per tenant, mounted **only** into the agent container.
- Git push credentials: per-repo deploy keys or a short-lived GitHub App token minted
  by the hub at spawn time. This takes the role `provisionHook` plays on the desktop
  ("pick the identity per owner").

## Sketch manifests (agent-sandbox)

```yaml
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxTemplate
metadata:
  name: agent-yes-claude
spec:
  podTemplate:
    metadata:
      labels: { agent-yes/managed: "true" }
    spec:
      runtimeClassName: gvisor
      automountServiceAccountToken: false
      # Keeping `shareProcessNamespace: false` hides sidecar argv/env from the agent,
      # but prevents cross-container `kill(pid, 0)` / signal delivery on `pids.jsonl`.
      # Even with `shareProcessNamespace: true`, split UIDs (1001 vs 1000) without
      # `CAP_KILL` receive `EPERM` on `kill(pid, 0)` / signals, so cross-container
      # control requires either matching UIDs / `CAP_KILL` (keeping secrets out of
      # argv/env) or an agent-side control protocol (e.g. lockfile/heartbeat + IPC).
      shareProcessNamespace: false
      securityContext: { fsGroup: 2000 } # mounts volumes root:2000; wrapper must still set group-rw modes on new files/FIFOs
      # Cold-start Sandbox / bare Pod only: in a SandboxWarmPool, initContainers run
      # before a claim arrives, so warm-pool provisioning and agent launch happen
      # post-claim (e.g. via claim-time RPC or controller exec into the warm pod).
      initContainers:
        - name: provision
          image: docker.io/snomiao/agent-yes:latest
          # Illustrative wrapper: calls `provision(spec, { wsRoot: "/ws" })` so the
          # checkout lands on the shared volume (not the image's /home/agent), then
          # writes the resolved checkout path to /ws/.checkout-path.
          command: ["codehost", "provision", "--ws-root", "/ws"] # args: owner/repo@branch
          volumeMounts: [{ name: ws, mountPath: /ws }]
      containers:
        - name: agent
          image: docker.io/snomiao/agent-yes:latest
          # UID prerequisite: the current release image creates `agent` with an unpinned
          # UID (1001 on Ubuntu 24.04, where 1000 is `ubuntu`) and installs Bun / `ay` /
          # the CLI under /home/agent. This sketch needs a k8s image variant that pins
          # `agent` to 1000, adds a second user (1001) for the sidecar, and keeps the
          # tool tree world-readable/executable (fsGroup does not chown image layers).
          securityContext: { runAsUser: 1000, runAsNonRoot: true }
          # Override the image's default CMD (`ay serve --webrtc`) so this container
          # runs the coding CLI, not a second control server. `command` replaces the
          # ENTRYPOINT too, so keep tini ahead of the shell: `ay` must not become PID 1
          # (the reaper treats PID 1 as dead). The checkout path can
          # be unknown until provisioning finishes (no explicit branch), and a Pod's
          # `workingDir` is fixed at creation, so the entrypoint reads the path the
          # init step wrote and changes into it before launching `ay`.
          command:
            [
              "/usr/bin/tini",
              "--",
              "sh",
              "-c",
              'd=$(cat /ws/.checkout-path) && [ -n "$d" ] && [ -d "$d" ] && cd "$d" && exec ay "$@"',
              "--",
            ]
          # The hub must escape `$` as `$$` in every arg it builds: Kubernetes expands
          # `$(VAR)` in args before the shell runs, which would rewrite a literal prompt.
          args: ["claude", "--", "<prompt from spawn request>"]
          env:
            - { name: AGENT_YES_HOME, value: /agent-yes-home }
            - { name: CLAUDE_CODE_USE_VERTEX, value: "1" } # or Bedrock / API-key Secret
            - { name: ANTHROPIC_VERTEX_PROJECT_ID, value: "<gcp-project-id>" }
            - { name: CLOUD_ML_REGION, value: "<region>" }
          resources: { limits: { cpu: "2", memory: 4Gi } }
          volumeMounts:
            - { name: ws, mountPath: /ws }
            - { name: home, mountPath: /agent-yes-home }
        - name: ay-serve
          image: docker.io/snomiao/agent-yes:latest
          securityContext: { runAsUser: 1001, runAsNonRoot: true } # reads token via pod fsGroup (gid 2000)
          # `ay serve` defaults to 127.0.0.1 and picks a dynamic port when Portless is
          # absent: pin `--host 0.0.0.0 --port 7777` (matching the Service targetPort,
          # gated by NetworkPolicy to hub ingress only) for Service DNS reachability,
          # or omit the listener and use an outbound tunnel to the hub (see Security
          # rule 4 and open question 1). Both containers share one network namespace, so
          # the agent could bind 7777 while the sidecar restarts and capture the hub's
          # bearer token: the hub must authenticate the sidecar's identity (for example
          # mTLS with credentials only the sidecar holds) before sending the token, or
          # the outbound tunnel must be used instead of a listener.
          # The image ENTRYPOINT is tini and `ay serve --webrtc` is only its default CMD,
          # so `args` must repeat the executable: `ay serve ...`. `--token-file` does not
          # exist yet (open question 1); this manifest depends on that flag landing.
          args:
            [
              "ay",
              "serve",
              "--no-rust",
              "--host",
              "0.0.0.0",
              "--port",
              "7777",
              "--token-file",
              "/run/ay/token",
            ]
          ports: [{ containerPort: 7777 }]
          env: [{ name: AGENT_YES_HOME, value: /agent-yes-home }]
          volumeMounts:
            - { name: home, mountPath: /agent-yes-home }
            - { name: ws, mountPath: /ws, readOnly: true }
            - { name: token, mountPath: /run/ay, readOnly: true } # NOT mounted in `agent`
      volumes:
        # Secret mounts as root:2000 (via pod fsGroup); defaultMode 0440 gives UID 1001
        # group-read access (0400 would deny non-root UID 1001). Not mounted in `agent`.
        # Do NOT share one `ay-serve-token` Secret across sandboxes in a namespace: scoped
        # tokens (`ts/termToken.ts`) bind to a PID without pod identity, and isolated PID
        # namespaces reuse PIDs. Use a unique per-sandbox serve secret (warm-pool instances
        # included), or bind scoped tokens to a verified sandbox identity.
        - { name: token, secret: { secretName: ay-serve-token, defaultMode: 0440 } }
        # ws / home: PVCs via volumeClaimTemplates on the Sandbox
---
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxWarmPool
metadata: { name: agent-yes-warm-claude }
spec:
  replicas: 3
  # References a separate idle warm-pool template (without the cold-start
  # `codehost provision` initContainer above, since initContainers run before a
  # claim arrives); repo provisioning and agent launch happen post-claim.
  sandboxTemplateRef: { name: agent-yes-warm-claude }
```

With a warm pool, image pull and pod startup are already done; on claim, the hub
or controller provisions the requested repo/branch and launches the agent inside
the already-running warm pod (rather than relying on pre-claim `initContainers`).

## Security

The trust boundary moves. On the desktop, the agent already runs as the same user as
`ay serve`. In a pod we can, and should, do better.

**What the code does today** (checked 2026-10-07):

- `ts/serve.ts` `checkAuth` / `authorizeRequest` accept **only** the token, as a
  bearer header or `?token=`. They never trust the `Host` header or the client
  address. So the DeepSeek Harness bug class (trusting a `Host: localhost` claim, see
  [deepseek.md](./deepseek.md)) does not apply as written.
- The token is persisted at `$AGENT_YES_HOME/.serve-token` (mode 0600), by
  `ts/serve.ts` `loadOrCreateToken` and `rs/src/serve/api.rs`
  `load_or_create_token`.
- In a pod where the agent and `ay serve` share `AGENT_YES_HOME` **and a UID**, the
  agent can read the token. It could then call the sidecar's `/api/spawn` or
  `/api/send` over the pod's shared localhost.

**Rules for the k8s target:**

1. **Separate UIDs (file isolation, not network isolation).** The agent runs as 1000
   and `ay serve` as 1001. The token comes from a Secret mounted **only** into the
   sidecar, never written under `AGENT_YES_HOME` and never passed on argv or env
   visible to the agent (`shareProcessNamespace: false`). Because Kubernetes mounts
   Secret volumes owned by `root` (`uid 0`), `defaultMode: 0400` would deny non-root
   UID 1001; the sketch uses pod `fsGroup: 2000` (giving `root:2000` ownership) with
   effective mode `0440` (or `0400` only if an explicit ownership step sets owner
   UID 1001). Separate UIDs protect the token file, but the containers still share
   the Pod's network namespace and can reach each other's listening ports on localhost
   ([Kubernetes Pod networking](https://kubernetes.io/docs/concepts/workloads/pods/#pod-networking)).
   That gives **authenticated reachability** (token-gated), not network isolation.
2. **Shared state through a group, with explicit file/FIFO modes.** `pids.jsonl`,
   the FIFOs (`fifo/<pid>.stdin`), and `.raw.log` files need group read/write
   (`0660` / `0770`) across UID 1000 and UID 1001. Pod `fsGroup` only sets group
   ownership on the mounted volume and existing directories — it does **not**
   override process `umask` or explicit `0600` modes passed when the wrapper creates
   new FIFOs, logs, or index files later. Supporting split UIDs therefore requires
   explicit group-writable creation modes in the wrapper and validation on a real
   cluster. The `.serve-token` path must never exist in the shared home.
3. **No loopback-without-auth** (the optional desktop mode in
   [auth-and-permissions.md](../auth-and-permissions.md)) on this target, ever.
4. **Stricter option: no listening port (still not a full authorization boundary).**
   The sidecar dials _out_ to the hub (WebSocket or the existing WebRTC transport),
   removing the localhost listening port. An outbound tunnel alone still does **not**
   establish an authorization boundary against an agent able to tamper with shared
   control-state files in `/agent-yes-home` (`pids.jsonl`, FIFOs, logs); the sidecar
   must validate and treat all shared state as untrusted input.
5. **Egress allowlist.** Allow only the model endpoint, GitHub and package registries,
   plus the infrastructure a default-deny policy would otherwise break: DNS (UDP/TCP 53
   to cluster DNS) and the cloud credential endpoints (GKE Workload Identity: the
   metadata server; EKS Pod Identity: the node-local agent at `169.254.170.23`; IRSA on Fargate: the
   regional STS endpoint). If the outbound-tunnel option (rule 4) is chosen, also allow
   the hub's control endpoint and any transport infrastructure it needs. Plain
   Kubernetes NetworkPolicy applies to the whole pod, not one container, so this
   exception is visible to the agent container as well.
   Agents run auto-approved, so this is the main thing that limits prompt injection.
6. **Gate on the hub.** The `provisionAllowlist` / `provisionHook` check runs on the
   hub before any pod exists. The pod's own `ay serve` should refuse `/api/spawn`
   (`target: k8s` only from the hub).
7. **Regression test:** a request with `Host: localhost` and no token, or a wrong
   token, gets 401 from both TS and Rust serve.

## Lifecycle

- **Pod restart:** PVCs keep `/ws` and `AGENT_YES_HOME`, so logs and wrapper
  metadata survive; resuming sessions across pod replacement also requires
  persisting the underlying CLI's own state directory (e.g. `CLAUDE_CONFIG_DIR`,
  `CODEX_HOME`) on a PVC, not just `/ws` and `AGENT_YES_HOME`. Pod replacement also
  replaces the `ay` wrapper, so its in-process crash-recovery loop does not carry
  over, and the manifest would re-run the original prompt. The entrypoint therefore
  needs durable state on the PVC: once the CLI creates its session, persist that
  session's actual identifier (for example under `/agent-yes-home/`), and on restart
  resume that exact session (such as `--resume <id>`) instead of `--continue`, which
  can pick the wrong session in a shared workspace. If the pod was interrupted before
  any session identifier was recorded, treat it as a fresh spawn and launch with the
  original prompt.
- **Done / idle:** with `--exit-on-idle`, the wrapper exits and the hub deletes the
  claim; the PVC is kept for N days for inspection. Note that with a default
  `restartPolicy: Always` pod and a long-running `ay-serve` sidecar, Kubernetes
  would immediately restart the exited `agent` container — clean idle completion
  therefore needs compatible pod lifecycle handling (e.g. `restartPolicy: Never` /
  `OnFailure` with a native sidecar or explicit completion signaling to the hub).
  Without `--exit-on-idle`, `idle` / `needs_input` stays visible in the hub and a
  human decides.
- **Scale-to-zero without Substrate:** after an explicit quiescence check
  (confirming no running child processes, active model requests, or background
  work, since `idle` / `needs_input` are UI-derived — consistent with
  [deepseek.md](./deepseek.md)), release idle pods while keeping their PVCs, then
  respawn on the next `send` by resuming the session identifier recorded in the durable
  registry (as in the pod-restart procedure above). How to release depends on the owner:
  delete a bare Pod directly, but for a controller-managed Sandbox scale the Sandbox
  down (zero replicas) rather than deleting its Pod, since the controller would
  recreate a deleted Pod; restore by scaling it back up against the retained PVC. Because the hub finds
  agents only through live pod labels, it must keep a durable workspace registry
  (agent identity, workspace/PVC name, CLI and resume metadata) that outlives the pods,
  so a `send` after a hub restart can still resolve the keyword and resume. Scaling a
  Sandbox back up against a retained PVC creates a replacement pod; warm-pool pods have
  fixed volume mounts and cannot adopt an existing per-agent PVC, so restore costs a
  standard cold pod start plus PVC reattach (a warm pool would need a separate
  data-sync/provisioning path). Substrate (GKE) could make resume sub-second and keep
  in-memory state, but because suspend also drops open external connections, it
  requires both the quiescence check and an explicit reconnect contract
  ([google-ax.md](./google-ax.md)).

## Phased plan

1. **kind + bare Pod.** Add `target: k8s` to `/api/spawn`, an init-container
   provision step and labels. The hub `ls` merges pods. `send` / `tail` go over HTTP.
2. **Token hardening.** Add `--token-file` (or env) to TS and Rust serve, separate
   UIDs, and the 401 regression test. Worth landing for `--share` / Docker even
   without k8s.
3. **agent-sandbox.** Template + warm pool + claim. Test on kind, then GKE (managed)
   and EKS (open-source controller).
4. **Keyless model auth + egress policy** on GKE (Vertex) and EKS (Bedrock).
5. **Optional:** `isolation` per spawn (runtimeClass), Substrate suspend on GKE, an
   `ax` target.

## Open questions

1. **Token from a file.** TS `ay serve` has `--token TOKEN`, but a token on argv is
   visible in `ps` inside the container. Rust serve always uses `.serve-token`. Both
   need a `--token-file` (or `AGENT_YES_SERVE_TOKEN_FILE`) that reads but never
   writes. Neither implements it today, and `--no-rust` alone does not help: TS serve
   only takes `--token` (visible in `ps`) or its own `.serve-token`. Until the flag
   lands, the sidecar manifest above is a target design, not a working config.
2. **One pod per agent, or per workspace?** Several agents in one pod share the
   workspace and the FIFO setup for free. Separate pods give each agent its own
   limits. Suggested default: one pod per spawned _workspace_; sub-agents a pod agent
   spawns stay local to that pod unless they ask for `target: k8s`.
3. **Where the hub runs.** In-cluster (simple RBAC, Service DNS), or on the desktop
   with a kubeconfig (one fleet view across laptop + cluster). `remotes.ts` /
   `webrtcRemote.ts` may already cover the desktop-to-pod transport.
