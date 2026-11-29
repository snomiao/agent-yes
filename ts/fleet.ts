import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import {
  fleetCredentials,
  hostLabel,
  loadFleet,
  localFleetCwd,
  validateFleetHosts,
  resolveFleetCwd,
  resolveFleetPath,
  sharedCwdGroups,
  stdinSnapshot,
  type Fleet,
  type FleetRole,
} from "./fleetSchema.ts";
import { buildRoleBootstrapPrompt, formatBroadcastMessage } from "./fleetPrompt.ts";
import { fleetRuntime, LaunchRejected, type FleetDeps, type FleetRuntime } from "./fleetRuntime.ts";
import {
  migrateRegistry,
  newRecord,
  persisted,
  readState,
  reconcile,
  resolveDestinations,
  saveState,
  snapshotPath,
  statePath,
  withStateLock,
  writePrivateFile,
  type FleetRecord,
  type FleetState,
  type RoleStatus,
} from "./fleetState.ts";

const help = `Usage: ay fleet <command> [file] [-f <file|->]
  init [file] [--preset voice-3tier|builder-reviewer|research-fanout] [--force]
  validate [file] [--json]
  plan [file] [--json]
  up [file] [--role <role>] [--dry-run] [--json]
  spawn <role> [file] [--task <text>] [--host <host>] [--cwd <dir>] [--from <source>] [--dry-run] [--json]
  forget <role> [file] [--json] | forget --all-unknown [file] [--json]
  adopt <role> <id-or-pid> [file] [--host <host>] [--json]
  ps [file] [--json]
  send <role[,role...]> <message> [file] [--only] [--dry-run] [--json]
  send --all|--cwd <dir> <message> [file] [--dry-run] [--json]
  down [file] [--role <role>] [--force] [--dry-run] [--json]

Defaults to ./fleet.yaml, then ./.fleet.yaml. Shared working directories broadcast by default.
`;
const presets = {
  "builder-reviewer": {
    builder: {
      cli: "codex",
      responsibility: "Implement the requested change.",
      routes: ["reviewer"],
    },
    reviewer: {
      cli: "claude",
      responsibility: "Review the change and report findings.",
      reports_to: "builder",
    },
  },
  "research-fanout": {
    lead: {
      cli: "claude",
      spawns: ["researcher", "analyst"],
      responsibility: "Combine the research findings.",
    },
    researcher: {
      cli: "codex",
      mode: "on-demand",
      reports_to: "lead",
      responsibility: "Gather primary evidence.",
    },
    analyst: {
      cli: "opencode",
      mode: "on-demand",
      reports_to: "lead",
      responsibility: "Check the evidence independently.",
    },
  },
  "voice-3tier": {
    coordinator: {
      cli: "claude",
      spawns: ["lead"],
      responsibility: "Clarify spoken requests and constraints.",
    },
    lead: {
      cli: "codex",
      reports_to: "coordinator",
      spawns: ["worker"],
      responsibility: "Break requests into reviewable tasks.",
    },
    worker: {
      cli: "opencode",
      reports_to: "lead",
      responsibility: "Implement and verify the assigned task.",
    },
  },
};

const options = {
  file: { type: "string", short: "f" },
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  "dry-run": { type: "boolean" },
  role: { type: "string" },
  task: { type: "string" },
  host: { type: "string" },
  cwd: { type: "string" },
  from: { type: "string" },
  only: { type: "boolean" },
  all: { type: "boolean" },
  "all-unknown": { type: "boolean" },
  force: { type: "boolean" },
  preset: { type: "string" },
} as const;
const allowed: Record<string, string[]> = {
  init: ["preset", "force"],
  validate: ["json"],
  plan: ["json"],
  ps: ["json"],
  forget: ["all-unknown", "json"],
  adopt: ["host", "json"],
  up: ["role", "dry-run", "json"],
  spawn: ["host", "cwd", "from", "task", "dry-run", "json"],
  send: ["all", "only", "cwd", "dry-run", "json"],
  down: ["role", "force", "dry-run", "json"],
};
function parseCommand(argv: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options,
    allowPositionals: true,
    tokens: true,
  });
  const [command, ...args] = positionals;
  if (!command || values.help || command === "help") return;
  if (!Object.hasOwn(allowed, command)) throw new Error(`Unknown command: ${command}`);
  for (const key of Object.keys(values))
    if (key !== "file" && !allowed[command]!.includes(key))
      throw new Error(`Unknown option for ${command}: --${key}`);
  let target: string | undefined, message: string | undefined;
  if (
    command === "spawn" ||
    command === "adopt" ||
    (command === "forget" && !values["all-unknown"])
  ) {
    target = args.shift();
    if (!target) throw new Error(command + " requires a role");
    if (command === "adopt" && !(message = args.shift()))
      throw new Error("adopt requires an agent ID or PID");
  } else if (command === "send") {
    if (values.all && values.cwd) throw new Error("Choose --all or --cwd");
    const selector = tokens.find(
      (token) => token.kind === "option" && (token.name === "all" || token.name === "cwd"),
    );
    const operand = tokens.filter((token) => token.kind === "positional")[1];
    // "send --cwd dir message [file]" and "send role message --cwd dir"
    // both have a positional message; the selector's position distinguishes them.
    const namedTarget =
      !selector ||
      args.length === 3 ||
      (args.length >= 2 && (values.file || (operand && operand.index < selector.index)));
    if (namedTarget) {
      target = args.shift();
      if (!target) throw new Error("send requires a target");
    }
    message = args.shift();
    if (!message?.trim()) throw new Error("send requires a non-empty message");
  }
  if (args.length > 1 || (args.length && values.file))
    throw new Error("Pass one file, positionally or with -f");
  return { command, values, target, message, file: values.file ?? args[0] };
}
type Command = NonNullable<ReturnType<typeof parseCommand>>;
type View = {
  spec: FleetRole;
  row?: FleetRecord;
  status: RoleStatus;
  stream?: boolean;
  error?: string;
};
type ResultRow = {
  role: string;
  cli: string;
  host: string;
  cwd: string;
  status: string;
  address?: string;
  destination?: string;
  parents?: string[];
  error?: string;
};
function registryViews(fleet: Fleet, state: FleetState) {
  const views = new Map<string, View>();
  const names = new Set([...fleet.order, ...state.keys()]);
  for (const name of names) {
    const row = state.get(name);
    const spec = fleet.roles.get(name) ?? { ...row!, name, routes: [], spawns: [], yes: false };
    views.set(name, { spec, row, status: row ? "unknown" : "offline" });
  }
  return views;
}

// Look up each distinct host once. A failed listing preserves its reservations.
async function observe(views: Map<string, View>, runtime: FleetRuntime) {
  const lists = new Map<string | undefined, ReturnType<FleetRuntime["list"]>>();
  const list = (spec?: string) => {
    if (!lists.has(spec)) lists.set(spec, runtime.list(spec));
    return lists.get(spec)!;
  };
  for (const [name, { spec, row }] of views) {
    // A remote row whose fleet file no longer resolves is never looked up elsewhere.
    if (row?.unresolved) {
      views.set(name, { spec, row, status: "unknown", error: row.unresolved });
      continue;
    }
    try {
      const previousHost = row ? row.remoteSpec : spec.remoteSpec;
      const observation = reconcile(row, await list(previousHost));
      if (observation.status === "offline" && spec.remoteSpec !== previousHost)
        await list(spec.remoteSpec);
      views.set(name, { spec, ...observation });
    } catch (e) {
      views.set(name, { spec, row, status: "unknown", error: (e as Error).message });
    }
  }
}

function location(view: View) {
  return (view.status !== "offline" && view.row) || view.spec;
}

async function startRole(
  fleet: Fleet,
  view: View,
  task: string | undefined,
  runtime: FleetRuntime,
  state: FleetState,
  stateFile: string,
) {
  const role = view.spec;
  const reservation = newRecord(role, fleet.fleetPath);
  if (!role.remoteSpec) reservation.agentId = randomBytes(6).toString("hex");
  state.set(role.name, reservation);
  await saveState(stateFile, state);
  try {
    const identity = await runtime.spawn(
      role,
      buildRoleBootstrapPrompt(fleet, role, task),
      fleet.sharedCwdGroups.some((group) => group.roles.includes(role.name)),
      reservation.agentId,
    );
    view.row = { ...reservation, ...identity };
    view.status = "starting";
    state.set(role.name, view.row);
  } catch (error) {
    if (error instanceof LaunchRejected) {
      state.delete(role.name);
      await saveState(stateFile, state);
    }
    throw error;
  }
  await saveState(stateFile, state);
}

async function execute(
  fleet: Fleet,
  cmd: Command,
  runtime: FleetRuntime,
  limit: number,
  stateFile: string,
  locked: boolean,
) {
  const { command, values } = cmd;
  const dry = Boolean(values["dry-run"]);
  const state = await readState(stateFile);
  resolveDestinations(state, fleet);
  const views = registryViews(fleet, state);
  if (command !== "adopt" && !(command === "forget" && cmd.target)) await observe(views, runtime);
  const names = [...views.keys()];
  // The registration can reveal the physical path behind a launch directory.
  // Apply that relationship to offline specs and selectors too. Use the actual
  // launch location so a placement override cannot join an unrelated group.
  const liveCwds = new Map<string, string>();
  for (const [name, view] of views) {
    const launch = state.get(name);
    if (view.status === "live" && launch && !launch.remoteSpec && view.row)
      liveCwds.set(localFleetCwd(launch.cwd), localFleetCwd(view.row.cwd));
  }
  const workspace = (cwd: string, remote?: string) => {
    if (remote) return cwd;
    const resolved = localFleetCwd(cwd);
    return liveCwds.get(resolved) ?? resolved;
  };
  const groups = sharedCwdGroups(
    [...views].map(([name, v]) => {
      const role = location(v);
      return { ...role, name, cwd: workspace(role.cwd, role.remoteSpec) };
    }),
  );
  const result = {
    fleet: fleet.doc.fleet,
    file: fleet.fleetPath,
    sharedCwdGroups: groups,
    roles: [] as ResultRow[],
    message: undefined as string | undefined,
  };
  const add = (name: string, status: string, error?: string) => {
    const v = views.get(name)!,
      r = location(v);
    const id = v.row?.agentId ?? v.row?.pid;
    result.roles.push({
      role: name,
      cli: r.cli,
      host: r.host,
      destination: r.remoteSpec
        ? hostLabel(r.remoteSpec)
        : r.hostKey !== undefined || r.inlineHost
          ? r.host
          : "local",
      cwd: workspace(r.cwd, r.remoteSpec),
      status,
      parents: [...(fleet.parents.get(name) ?? [])],
      address: id === undefined ? undefined : r.host === "local" ? String(id) : `${r.host}:${id}`,
      error,
    });
  };
  if (command === "forget") {
    const targets = cmd.target
      ? [cmd.target]
      : [...state.keys()].filter((name) => {
          const view = views.get(name)!;
          return view.status === "unknown" && !view.error;
        });
    for (const name of targets) {
      if (!state.delete(name)) throw new Error(`No reservation for ${name}`);
      add(name, "forgotten");
    }
    if (targets.length) await saveState(stateFile, state);
    return result;
  }
  if (command === "adopt") {
    const name = cmd.target!;
    const role = fleet.roles.get(name)!;
    const previous = state.get(name);
    const destination = (!values.host && previous) || role;
    if (previous?.unresolved && destination === previous) throw new Error(previous.unresolved);
    const candidates = await runtime.list(destination.remoteSpec, false);
    const matches = candidates.filter(
      (a) => a.agent_id === cmd.message || String(a.pid) === cmd.message,
    );
    if (matches.length !== 1)
      throw new Error(`Expected one live agent matching ${cmd.message} on ${destination.host}`);
    const agent = matches[0]!;
    if (agent.cli !== role.cli) throw new Error(`Expected ${role.cli}, found ${agent.cli}`);
    if (!agent.agent_id && agent.started_at === undefined)
      throw new Error("PID-only adoption requires a registration timestamp");
    for (const [other, record] of state) {
      if (
        other !== name &&
        record.remoteSpec === destination.remoteSpec &&
        reconcile(record, [agent]).status === "live"
      )
        throw new Error(`Agent already belongs to ${other}`);
    }
    const row = {
      ...newRecord(role, fleet.fleetPath),
      // Adopting on the host a row already names keeps that row's placement.
      ...(destination === previous
        ? {
            hostKey: previous.hostKey,
            inlineHost: previous.inlineHost,
            file: previous.file,
          }
        : {}),
      host: destination.host,
      remoteSpec: destination.remoteSpec,
      destination: destination.remoteSpec ? hostLabel(destination.remoteSpec) : undefined,
      cwd: agent.cwd,
      pid: agent.pid,
      agentId: agent.agent_id ?? undefined,
      startedAt: agent.started_at ?? Date.now(),
      starting: false,
    };
    state.set(name, row);
    await saveState(stateFile, state);
    views.set(name, { spec: role, row, status: "live" });
    add(name, "adopted");
    return result;
  }
  const specified = values.all ? undefined : (cmd.target ?? values.role);
  const selected = new Set(specified?.split(",") ?? names);
  for (const n of selected) if (!views.has(n)) throw new Error(`Unknown role: ${n}`);
  if (command === "send") {
    if (values.cwd) {
      for (const name of selected) {
        const role = location(views.get(name)!);
        const cwd = resolveFleetCwd(fleet.dir, values.cwd, role.remoteSpec);
        if (workspace(role.cwd, role.remoteSpec) !== workspace(cwd, role.remoteSpec))
          selected.delete(name);
      }
    }
    if (!values.only && fleet.doc.defaults.shared_cwd === "broadcast") {
      for (const group of groups)
        if (group.roles.some((n) => selected.has(n))) {
          for (const n of group.roles) if (views.get(n)!.status === "live") selected.add(n);
        }
    }
    const live = [...selected]
      .map((n) => views.get(n)!)
      .filter((v) => v.status === "live")
      .map((v) => v.row!);
    result.message = formatBroadcastMessage(live, cmd.message!, fleet.fleetPath);
    const message = result.message;
    const costs = await Promise.all(
      live.map((row) =>
        views.get(row.role)?.stream && !row.remoteSpec ? 0 : runtime.envelopeCost(row, message),
      ),
    );
    const transmitted = message.length + Math.max(0, ...costs);
    if (transmitted > limit)
      throw new Error(
        `Broadcast, body and delivery envelope total ${transmitted} characters, over the ${limit}-character limit`,
      );
    if (!selected.size) throw new Error("No live recipients match the selector");
  }
  if (
    (command === "up" || command === "spawn") &&
    fleet.doc.defaults.shared_cwd === "isolated" &&
    groups.length
  )
    throw new Error(`Isolated workspaces required: ${groups[0]!.roles.join(", ")} share a cwd`);
  for (const name of command === "down" ? [...names].reverse() : names) {
    if (!selected.has(name)) continue;
    const v = views.get(name)!,
      r = v.spec;
    try {
      if (v.status === "unknown") {
        add(
          name,
          "unknown",
          v.error ?? "Unconfirmed launch; inspect the host and fleet state before retrying",
        );
        continue;
      }
      const previous = state.get(name);
      if (!dry && v.status === "live" && previous && v.row) {
        const learnedIdentity =
          !previous.agentId && (v.row.agentId || previous.launchAckAt !== undefined);
        if (locked && (previous.starting || learnedIdentity)) {
          state.set(name, v.row);
          await saveState(stateFile, state);
        } else if (learnedIdentity) {
          // A read may discover an identity. Commit only that registration, and
          // only if another manager hasn't already forgotten or replaced it.
          const observed = v.row;
          await withStateLock(stateFile, async () => {
            const current = await readState(stateFile);
            const stored = current.get(name);
            if (
              !stored ||
              JSON.stringify(persisted(stored)) !== JSON.stringify(persisted(previous))
            )
              return;
            current.set(name, observed);
            await saveState(stateFile, current);
          });
        }
      }
      if (command === "plan" || command === "ps") {
        let status: string = v.status;
        if (command === "plan" && status === "offline") {
          if (fleet.roles.has(name)) await runtime.preflight(r);
          status = r.mode === "resident" ? "to-spawn" : "on-demand";
          if (!fleet.roles.has(name)) status = "removed";
        }
        add(name, status);
      } else if (command === "send") {
        if (v.status !== "live") {
          add(name, v.status, !dry && specified ? "Role is not live" : undefined);
          continue;
        }
        add(name, dry ? "would-send" : ((await runtime.send(v.row!, result.message!)) ?? "sent"));
      } else if (command === "down") {
        if (v.status !== "live") {
          if (!dry && v.status === "offline" && state.delete(name))
            await saveState(stateFile, state);
          add(
            name,
            v.status,
            v.status === "starting"
              ? "Registration pending; retry down after registration"
              : undefined,
          );
          continue;
        }
        if (!dry) await runtime.stop(v.row!, Boolean(values.force));
        add(name, dry ? "would-stop" : "stop-requested");
      } else {
        if (!fleet.roles.has(name) || (command === "up" && r.mode === "on-demand" && !specified)) {
          add(name, v.status === "offline" ? "skipped" : v.status);
          continue;
        }
        if (v.status !== "offline") {
          if (command === "spawn" && (values.host || values.cwd || values.from))
            throw new Error("Role already running; stop it before overriding its workspace");
          if (command === "spawn" && values.task) {
            if (v.status !== "live")
              throw new Error("Role is still starting; retry the task after registration");
            add(
              name,
              dry ? "would-send-task" : ((await runtime.send(v.row!, values.task)) ?? "sent-task"),
            );
          } else add(name, v.status === "live" ? "reused" : "starting");
          continue;
        }
        if (dry) {
          await runtime.preflight(r);
          add(name, "would-spawn");
          continue;
        }
        await startRole(
          { ...fleet, sharedCwdGroups: groups },
          v,
          values.task,
          runtime,
          state,
          stateFile,
        );
        add(name, "started");
      }
    } catch (e) {
      add(name, "error", (e as Error).message);
    }
  }
  return result;
}

function print(json: boolean | undefined, value: unknown, lines: string[]) {
  process.stdout.write((json ? JSON.stringify(value, null, 2) : lines.join("\n")) + "\n");
}
export async function runFleet(argv: string[], deps: FleetDeps, runtime = fleetRuntime(deps)) {
  const cmd = parseCommand(argv);
  if (!cmd) {
    process.stdout.write(help);
    return 0;
  }
  const { file, command, values } = cmd;
  if (command === "init") {
    const preset = values.preset ?? "builder-reviewer";
    if (!Object.hasOwn(presets, preset)) throw new Error(`Unknown preset: ${preset}`);
    const yaml = YAML.stringify({
      version: 1,
      fleet: preset,
      agents: presets[preset as keyof typeof presets],
    });
    if (file === "-") process.stdout.write(yaml);
    else {
      await writeFile(resolveFleetPath(process.cwd(), file ?? "fleet.yaml"), yaml, {
        flag: values.force ? "w" : "wx",
      });
      process.stdout.write(`Created ${file ?? "fleet.yaml"}\n`);
    }
    return 0;
  }
  const fleet = loadFleet(
    file,
    command === "spawn" || command === "adopt"
      ? { name: cmd.target!, host: values.host, cwd: values.cwd, from: values.from }
      : undefined,
  );
  if (["validate", "plan", "up", "spawn", "adopt"].includes(command))
    await validateFleetHosts(fleet);
  if (command === "validate") {
    print(
      values.json,
      {
        valid: true,
        fleet: fleet.doc.fleet,
        roles: fleet.order,
        sharedCwdGroups: fleet.sharedCwdGroups,
      },
      [
        `Valid fleet ${fleet.doc.fleet} (${fleet.order.length} roles)`,
        ...fleet.sharedCwdGroups.map(
          (g) =>
            `Shared cwd (${fleet.doc.defaults.shared_cwd}): ${g.host} ${g.cwd} [${g.roles.join(", ")}]`,
        ),
      ],
    );
    return 0;
  }
  const stateFile = statePath(fleet.doc.fleet);
  const saveInput =
    file === "-" && ["up", "spawn", "send", "adopt"].includes(command) && !values["dry-run"];
  if (file === "-") fleet.fleetPath = path.resolve(snapshotPath(stateFile));
  // A stdin start is saved as written, so a credential in it would be copied.
  const credentials = saveInput ? fleetCredentials(fleet) : [];
  if (credentials.length)
    throw new Error(
      `Standard input holds a remote credential in ${credentials.join(", ")}. ` +
        "Save the link with `ay remote add <alias> <link>` or pass it in an environment variable, and name that instead",
    );
  // Strip what an older release stored, under its own brief lock: the state
  // lock isn't reentrant, and a locked command takes it below.
  await migrateRegistry(stateFile, fleet, { stdin: file === "-", saving: saveInput });
  const locked =
    saveInput ||
    (!values["dry-run"] && ["up", "spawn", "down", "adopt", "forget"].includes(command));
  const run = async () => {
    if (saveInput) await writePrivateFile(fleet.fleetPath, stdinSnapshot(fleet));
    const result = await execute(fleet, cmd, runtime, deps.maxBody, stateFile, locked);
    print(values.json, result, [
      `Fleet ${fleet.doc.fleet}`,
      ...result.roles.map(
        (r) =>
          `  ${r.parents?.length ? r.parents.join(", ") + " -> " : ""}${r.role}  ${r.status}  ${r.cli}  ${r.host}${r.destination && r.destination !== r.host ? " (" + r.destination + ")" : ""}  ${r.cwd}${r.address ? "  " + r.address : ""}${r.error ? "  " + r.error : ""}`,
      ),
      ...result.sharedCwdGroups.map(
        (g) =>
          `Shared cwd (${fleet.doc.defaults.shared_cwd}): ${g.host} ${g.cwd} [${g.roles.join(", ")}]`,
      ),
      ...(values["dry-run"] && result.message ? [result.message] : []),
    ]);
    const nobodyReached =
      command === "send" &&
      !values["dry-run"] &&
      !result.roles.some((r) => ["sent", "queued", "unconfirmed"].includes(r.status));
    return nobodyReached || result.roles.some((r) => r.error) ? 1 : 0;
  };
  return locked ? withStateLock(stateFile, run) : run();
}
