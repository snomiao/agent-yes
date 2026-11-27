import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import YAML from "yaml";
import {
  hostLabel,
  loadFleet,
  resolveFleetCwd,
  resolveFleetPath,
  sharedCwdGroups,
  type Fleet,
  type FleetRole,
} from "./fleetSchema.ts";
import { buildRoleBootstrapPrompt, formatBroadcastMessage } from "./fleetPrompt.ts";
import { fleetRuntime, LaunchRejected, type FleetDeps, type FleetRuntime } from "./fleetRuntime.ts";
import {
  newRecord,
  readState,
  reconcile,
  saveState,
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
  force: { type: "boolean" },
  preset: { type: "string" },
} as const;
const allowed: Record<string, string[]> = {
  init: ["preset", "force"],
  validate: ["json"],
  plan: ["json"],
  ps: ["json"],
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
  if (command === "spawn") {
    target = args.shift();
    if (!target) throw new Error("spawn requires a role");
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
type View = { spec: FleetRole; row?: FleetRecord; status: RoleStatus; error?: string };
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
// Look up each distinct host once. A failed list keeps its roles unknown,
// preventing a network failure from being interpreted as permission to spawn.
async function observe(fleet: Fleet, state: FleetState, runtime: FleetRuntime) {
  const names = [...fleet.order, ...[...state.keys()].filter((name) => !fleet.roles.has(name))];
  const lists = new Map<string | undefined, ReturnType<FleetRuntime["list"]>>();
  const list = (spec?: string) => {
    if (!lists.has(spec)) lists.set(spec, runtime.list(spec));
    return lists.get(spec)!;
  };
  const views = new Map<string, View>();
  for (const name of names) {
    const row = state.get(name);
    const spec = fleet.roles.get(name) ?? { ...row!, name, routes: [], spawns: [], yes: false };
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
  return views;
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
  const reservation = newRecord(role);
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
) {
  const { command, values } = cmd;
  const dry = Boolean(values["dry-run"]);
  const state = await readState(stateFile);
  const views = await observe(fleet, state, runtime);
  const names = [...views.keys()];
  const groups = sharedCwdGroups([...views].map(([name, v]) => ({ ...location(v), name })));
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
      destination: r.remoteSpec ? hostLabel(r.remoteSpec) : "local",
      cwd: r.cwd,
      status,
      parents: [...(fleet.parents.get(name) ?? [])],
      address: id === undefined ? undefined : r.host === "local" ? String(id) : `${r.host}:${id}`,
      error,
    });
  };
  const specified = values.all ? undefined : (cmd.target ?? values.role);
  const selected = new Set(specified?.split(",") ?? names);
  for (const n of selected) if (!views.has(n)) throw new Error(`Unknown role: ${n}`);
  if (command === "send") {
    if (values.cwd) {
      for (const name of selected) {
        const role = location(views.get(name)!);
        if (role.cwd !== resolveFleetCwd(fleet.dir, values.cwd, role.remoteSpec))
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
    if (result.message.length > limit)
      throw new Error(`Broadcast and body exceed the ${limit}-character limit`);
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
      if (
        !dry &&
        ["up", "spawn", "down"].includes(command) &&
        v.status === "live" &&
        state.get(name)?.starting
      ) {
        state.set(name, v.row!);
        await saveState(stateFile, state);
      }
      if (command === "plan" || command === "ps") {
        let status: string = v.status;
        if (command === "plan" && status === "offline") {
          status = r.mode === "resident" ? "to-spawn" : "on-demand";
          if (!fleet.roles.has(name)) status = "removed";
        }
        add(name, status);
      } else if (command === "send") {
        if (v.status !== "live") {
          add(name, v.status, !dry && specified ? "Role is not live" : undefined);
          continue;
        }
        if (!dry) await runtime.send(v.row!, result.message!);
        add(name, dry ? "would-send" : "sent");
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
            if (!dry) await runtime.send(v.row!, values.task);
            add(name, dry ? "would-send-task" : "sent-task");
          } else add(name, v.status === "live" ? "reused" : "starting");
          continue;
        }
        if (dry) {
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
    command === "spawn"
      ? { name: cmd.target!, host: values.host, cwd: values.cwd, from: values.from }
      : undefined,
  );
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
  const saveInput = file === "-" && ["up", "spawn", "send"].includes(command) && !values["dry-run"];
  if (file === "-") fleet.fleetPath = path.resolve(stateFile.replace(/\.json$/, ".yaml"));
  const run = async () => {
    if (saveInput) await writePrivateFile(fleet.fleetPath, YAML.stringify(fleet.doc));
    const result = await execute(fleet, cmd, runtime, deps.maxBody, stateFile);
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
      command === "send" && !values["dry-run"] && !result.roles.some((r) => r.status === "sent");
    return nobodyReached || result.roles.some((r) => r.error) ? 1 : 0;
  };
  return saveInput || (!values["dry-run"] && ["up", "spawn", "down"].includes(command))
    ? withStateLock(stateFile, run)
    : run();
}
