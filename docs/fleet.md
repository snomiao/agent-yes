# Managing agents with a fleet file

A fleet maps logical role names to agent CLIs and workspaces. Run `ay fleet` on the machine managing the fleet. Its registry lives in `$AGENT_YES_HOME/fleets/<fleet>.json`. Each running role keeps its own agent ID. Two roles can use the same CLI and directory.

```sh
ay fleet init --preset builder-reviewer
ay fleet validate
ay fleet plan
ay fleet up
ay fleet ps
```

The other presets are `voice-3tier` and `research-fanout`. Initialization creates a file exclusively unless you pass `--force`. Commands look for `fleet.yaml`, then `.fleet.yaml`. Use a positional filename or `-f <file>` to select another file. Use `-f -` for standard input. Starting an agent from standard input saves a private, resolved YAML snapshot alongside the registry so its briefing can name a readable file. A value written with `${ENV}` stays unexpanded in the snapshot unless an override or path resolution changed it.

## Example topology

```yaml
version: 1
fleet: alpha
hosts:
  host-b:
    remote: "team-room:host-b"
    description: Remote review workspace
defaults:
  mode: resident
  shared_cwd: broadcast
  handoff: dual-track
channels:
  - name: reviews
    description: Review findings
agents:
  lead:
    cli: claude
    cwd: /repo/alpha
    responsibility: Clarify requests, assign changes, and review the result.
    routes: [builder, reviewer]
    spawns: [builder, reviewer]
  builder:
    cli: codex
    cwd: /repo/alpha
    reports_to: lead
    responsibility: Implement changes and coordinate edits with the lead.
    verify: bun test
  reviewer:
    cli: opencode
    host: host-b
    cwd: /repo/alpha
    mode: on-demand
    responsibility: Review the implementation independently.
    reports_to: lead
```

The example expects a saved WebRTC remote named `team-room` with a member named `host-b`. A host can also reference a saved HTTP or Tailscale remote, a share link supplied through an environment variable such as `remote: "${FLEET_REMOTE}"`, or an inline link (see [Remote credentials](#remote-credentials)). `local` always means the machine running the fleet manager. Plans and status use the YAML host names. The fleet file lives on the managing machine. Remote briefings include a peer roster. Remote roles can reply using the address in an incoming message or a shared channel. Run logical routing commands on the managing machine, which holds the registry and the remote aliases.

Role keys name the recipients used by `routes`, `reports_to`, and `spawns`. Reporting and spawning relationships determine startup and shutdown order. Routes may be bidirectional. A role briefing includes these logical routes, the fleet file path, the role's responsibilities, shared-directory peers, and its optional verification command. Channel declarations describe the team's channels.

## Remote credentials

The registry and the standard-input snapshot never store a remote credential. They name each remote host by a reference:

- A saved remote alias, such as `team-room:host-b`, is stored as written.
- A host written as `${FLEET_REMOTE}` (or `team-room:${MEMBER}`) is stored as that template and expanded from the manager's environment whenever it contacts the host. Keep the variable set for `ps`, `send`, and `down`. While it is unset, the role reports `unknown` and keeps its registry entry.
- A link that carries its own secret (an `ay share` link, `token@host:port`, or a room link), written in the fleet file or passed with `--host`, is saved in the private remote store `$AGENT_YES_HOME/remotes.yaml` (mode 0600) under an alias such as `fleet-host-b.example`. The registry stores the alias. An alias that already holds the same credential is reused, and an alias that holds a different one is never overwritten. For a room host link, only the view link is saved. A link with variables inside it, such as `https://${BOX}/#k=…`, is expanded and saved the same way. `validate`, `plan`, and dry runs save nothing.

The snapshot also keeps credentials out of every other string, such as prompts, channels, descriptions, and inlined `prompt_file` contents. A value that still equals the expansion of its `${ENV}` template is written as the template. Elsewhere, a recognised link (a share link, a room link, or `token@host:port`) has its credential masked, as does any credential of a fleet host that the text repeats. The remote store is updated under a machine-wide lock shared with `ay remote` and `ay connect`, and is replaced atomically.

A registry or snapshot written by an older release is rewritten on the next command that reads it. Each stored link is replaced by the reference the fleet file now uses for it, or by a saved alias. In the snapshot, a value that still equals the expansion of the current fleet file's template becomes the template again, and any other credential is removed.

## Paths and interpolation

Strings support `${ENV}` interpolation. Relative directories and `prompt_file` paths use the YAML file's directory, or the current directory for standard input. A leading `~` in a path expands to the manager user's home. Use an absolute destination path for a remote workspace. A prompt file can supplement an inline `prompt`.

## Starting and stopping roles

```sh
ay fleet up --dry-run
ay fleet up --role lead
ay fleet spawn reviewer --task "Review the change in /repo/alpha."
ay fleet ps --json
ay fleet down --dry-run
ay fleet down
```

`up` starts resident roles in leadership order and reuses live roles. `up --role` or `spawn` can start an on-demand role. A task given to `spawn` goes into the initial briefing or is delivered to the existing role. Use `--host`, `--cwd`, and `--from` to override placement for a new launch. `down` requests shutdown in reverse order. Use `ps` to confirm exits. `down --force` requests a kill for each selected live role.

A plain workspace uses `cwd`. To provision one, set `from` to a workspace source and optionally `create: true` to create a missing branch. Use `fork: {fromCwd: /repo/alpha, branch: review}` for a clean sibling worktree. With a plain cwd, `worktree: auto` requests a fork on branch `fleet/<fleet>/<role>`. `worktree: shared` uses the selected workspace. Plans label pending provisioning requests by source or fork. Status shows the directory returned by the host. Remote provisioning uses the destination's hooks and admission policy. Use `model` to select a model, `advisor` for a Claude advisor, and `effort` for Claude or agy (`low`, `medium`, `high`, or `xhigh`). Arbitrary vendor `args` are local-only. Remote model and advisor names accept 1–80 ASCII letters, digits, or `._:@/-` and must start with a character other than `-`. The manager checks the destination's `/api/spawn-config` before requesting these options. Upgrade a serve that lacks the requested capability or remove the option. A task sent to a busy role can report `queued` or `unconfirmed`.

A remote launch acknowledgment can arrive before the agent registers. Its status is `starting` while registration is pending. Older serves may return only a launcher PID. The manager matches it to a live registration by PID (or wrapper PID), CLI, working directory and launch time, then records the registered identity. An interrupted or unverifiable launch remains reserved as `unknown`.

Inspect the host before releasing a reservation, since a subsequent `up` may start a new agent. Use `adopt` to bind a role to an exact live agent ID or PID. The optional host selects where to look. Use `forget` to remove a registry entry while leaving its process running. Bulk removal clears unconfirmed launches and preserves entries whose host listing failed.

```sh
ay fleet adopt reviewer agt_aaaa1111 fleet.yaml --host host-b --json
ay fleet forget reviewer fleet.yaml --json
ay fleet forget --all-unknown fleet.yaml --json
```

## Shared workspaces and delivery

```sh
ay fleet send builder "Check the current diff."
ay fleet send builder "Check the current diff." --only
ay fleet send builder,reviewer "Review the same change." --dry-run
ay fleet send --cwd /repo/alpha "Coordinate the next edit."
ay fleet send --all "Report your status." --json
```

By default, sending to the builder also reaches the live lead in the same workspace on the same host. A reviewer on another host only receives explicitly selected messages, including directory-wide and fleet-wide selections. Every recipient of a multi-recipient send sees the same header.

```text
To: @builder (codex local#agt_aaaa1111), @lead (claude local#agt_bbbb2222)
Coordinate before acting. Respect default roles. Read /repo/alpha/fleet.yaml on the managing host for team consensus.
Check the current diff.
```

`--only` selects the named recipients without adding their peers. Set `shared_cwd: warn` to display shared groups and send only to explicitly selected roles. Set `shared_cwd: isolated` to reject shared workspaces. A dry run shows the recipients and body without delivering anything. The manager checks the header, body, and largest selected delivery envelope against the 1,024-character limit before sending to any recipient. For long handoffs, send a file reference accessible to every recipient. Per-role results identify any delivery that needs attention.

## Dual-track handoff

The default handoff starts with clarified intent and constraints, followed by the raw request and its message IDs. For example, send “Coordinate edits in /repo/alpha. Verify with bun test.” and attach the verbatim request with its original ID. When another role can start immediately, forward the raw request first, then send clarification with the same ID so it can correlate both messages. Select `handoff: verbatim` or `handoff: summary` to change the guidance.
