# Managing agents with a fleet file

A fleet maps logical role names to agent CLIs and workspaces. Run `ay fleet` on the machine managing the fleet. Its registry lives in `$AGENT_YES_HOME/fleets/<fleet>.json`. Each running role keeps its own agent ID. Two roles can use the same CLI and directory. For canonical role/shape terminology, human-to-agent shorthand (`sub:`, `bg:`, `wt:`, `lead:`, `delegate:`, `swarm:`), and when to pick a subagent vs worktree agent vs fleet vs swarm, see [Fleet concepts, naming & shorthand](fleet-concepts.md).

```sh
ay fleet init --preset builder-reviewer
ay fleet validate
ay fleet plan
ay fleet up
ay fleet ps
```

The other presets are `voice-3tier` and `research-fanout`. Initialization creates a file exclusively unless you pass `--force`. Commands look for `fleet.yaml`, then `.fleet.yaml`. Use a positional filename or `-f <file>` to select another file. Use `-f -` for standard input. Starting an agent from standard input saves the input as a private YAML copy alongside the registry, so its briefing can name a readable file. See [Remote credentials](#remote-credentials) for what the copy keeps.

## Local supervision

Run `ay fleet lane plan --json` to inspect local ownership without writing
state. `ay fleet lane wake <role> --dry-run` previews a launch or reuse.
`ay fleet lane stop <role>` requests a graceful stop and holds the role.
The [optional native watcher](../modules/lane/README.md) adds `ay lane run`
for selected roles on macOS. Use the same fleet file with both commands.
Review the handover instructions before switching an existing supervisor.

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

The example expects a saved WebRTC remote named `team-room` with a member named `host-b`. A host can also reference a saved HTTP or Tailscale remote, a share link supplied through an environment variable such as `remote: "${FLEET_REMOTE}"`, or a link written in the file itself. `local` always means the machine running the fleet manager. Plans and status use the YAML host names. The fleet file lives on the managing machine. Remote briefings include a peer roster. Remote roles can reply using the address in an incoming message or a shared channel. Run logical routing commands on the managing machine, which holds the registry and the remote aliases.

Role keys name the recipients used by `routes`, `reports_to`, and `spawns`. Reporting and spawning relationships determine startup and shutdown order. Routes may be bidirectional. A role briefing includes these logical routes, the fleet file path, the role's responsibilities, shared-directory peers, and its optional verification command. Channel declarations describe the team's channels.

## Remote credentials

The registry never stores a remote destination. For each remote role it records the host as written, such as a `hosts:` key, `team-room:host-b`, or `${FLEET_REMOTE}`, together with the fleet file it came from. Commands that need the destination read that file again, and `${ENV}` references are expanded at that moment. Credentials therefore stay where you put them: in the fleet file, in the environment, or in a saved remote.

- While a variable a host needs is unset, a command that reads that file fails and names the variable. A role read through another file of the fleet reports `unknown` with the same message.
- If a role's file is gone, or an edit points the running role at a different destination (another room, host, or alias), the role reports `unknown` instead of looking there. A new token for the same destination is fine. Run `ay fleet forget <role>`, then `ay fleet up`.
- `--host` takes a `hosts:` key or a saved alias. For a link with its own credential, save it first with `ay remote add <alias> <link>`.
- Standard input is saved as written, with `${ENV}` unexpanded. Its relative paths are made absolute, since the copy lives in the registry directory, and comments are not kept. Standard input that holds a credential written literally is refused, and the error names the field. This covers a room secret, a join secret, `#k=`, or a `token@host:port`, including in prompts or descriptions. Save the link with `ay remote add` or pass it in an environment variable instead.

A registry from an older release, which stored destinations, is rewritten on the next command that reads it:
- A row whose link the current fleet file still uses records that role's host.
- A row stored as an alias keeps it.
- Any other row reports `unknown` until you forget it and start the role again.
- An older standard-input copy that holds a credential has it masked.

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
