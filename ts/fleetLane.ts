import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import z from "zod";
import { laneOwner, restartDecision } from "./fleetLaneOwner.ts";
import { launchFleetRole } from "./fleetLaunch.ts";
import { LaunchRejected, type FleetRuntime } from "./fleetRuntime.ts";
import {
  loadFleet,
  localFleetCwd,
  resolveFleetPath,
  type Fleet,
  type FleetRole,
} from "./fleetSchema.ts";
import { readState, saveState, statePath, withStateLock, type LaneState } from "./fleetState.ts";
import { readGlobalPidsStrict } from "./globalPidIndex.ts";
import { readAncestryTable } from "./senderAncestry.ts";

const help = `Usage: ay fleet lane <command> -f <fleet.yaml> [--json]
  plan [--owners <inventory.json>] | status [--role <role[,role...]>]
  wake <role|path|owner/repo|repo> [message|-] [--id <request>] [--resume] [--dry-run]
  stop <role>
  release <role>

Use a separate, existing local checkout for each selected role.
Start the optional watcher with ay lane run --role <roles> -f <fleet.yaml>.
`;

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
type Result = {
  status: string;
  pid?: number;
  waitFor?: number;
  reason?: string;
  delay?: number;
  duplicate?: boolean;
};

// Resolve only configured local checkouts. A repository shorthand never
// selects a sibling worktree or discovers executable policy from disk.
function resolveTarget(fleet: Fleet, name: string) {
  if (fleet.roles.has(name)) return name;
  const full = localFleetCwd(resolveFleetPath(process.cwd(), name));
  const matches = [...fleet.roles.values()].filter((role) => {
    if (role.remoteSpec || role.fork || role.from) return false;
    if (role.cwd === full) return true;
    const parent = path.dirname(role.cwd);
    const worktree = path.basename(parent) === "tree";
    if (worktree && path.basename(role.cwd) !== "main") return false;
    const repo = worktree ? path.dirname(parent) : role.cwd;
    const key = path.basename(repo);
    return [key, path.basename(path.dirname(repo)) + "/" + key].some(
      (k) => k.toLowerCase() === name.toLowerCase(),
    );
  });
  if (matches.length > 1) throw new Error("Ambiguous checkout. Use the role name or absolute path");
  return matches[0]?.name ?? name;
}

function request(lane: LaneState, body: string, id?: string) {
  const now = Date.now();
  const key = hash(id ? "id:" + id : "message:" + body);
  const receipts = lane.receipts ?? [];
  const prior = receipts.find((r) => r.key === key && (id || now - r.at < 60_000));
  if (prior && prior.body !== hash(body))
    throw new Error("Request ID used for a different message");
  const receipt = { key, body: hash(body), at: now, result: "unconfirmed" };
  lane.receipts = [...receipts.slice(-63), receipt];
  return { prior, receipt };
}

async function stateDigest(file: string) {
  try {
    return hash(await readFile(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

async function observeOwners() {
  const registry = await readGlobalPidsStrict();
  const table = await readAncestryTable();
  if (!table) throw new Error("Cannot verify local process ownership");
  return { registry, table, now: Date.now() };
}

export async function runFleetLane(argv: string[], runtime: FleetRuntime) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      file: { type: "string", short: "f" },
      json: { type: "boolean" },
      role: { type: "string" },
      id: { type: "string" },
      owners: { type: "string" },
      resume: { type: "boolean" },
      "dry-run": { type: "boolean" },
      expect: { type: "string" },
      arm: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, target, message] = positionals;
  if (!command || values.help || command === "help") {
    process.stdout.write(help);
    return 0;
  }
  const reading = command === "status" || command === "plan";
  const sync = command === "sync";
  const wake = command === "wake";
  if (
    values.file === "-" ||
    (values.owners !== undefined && command !== "plan") ||
    (!reading && !sync && !wake && !["stop", "release"].includes(command)) ||
    (reading || sync ? !!target : !target || values.role !== undefined) ||
    positionals.length > (wake ? 3 : reading || sync ? 1 : 2) ||
    (!wake && (values.id !== undefined || values.resume || values["dry-run"])) ||
    (!sync && (values.arm || values.expect !== undefined)) ||
    (sync && (!values.role || !values.expect)) ||
    (values.id !== undefined && (!values.id.trim() || !message))
  )
    throw new Error(help);
  const body = message === "-" ? readFileSync(0, "utf8") : message;
  if (body !== undefined && !body.trim()) throw new Error("Empty wake message");

  const fleet = loadFleet(values.file);
  const file = path.resolve(statePath(fleet.doc.fleet));
  const names = target ? [resolveTarget(fleet, target)] : (values.role?.split(",") ?? fleet.order);
  const selected = [...new Set(names)].map((name) => {
    const role = fleet.roles.get(name);
    if (!role) throw new Error(`Unknown role: ${name}`);
    if (
      role.remoteSpec ||
      role.fork ||
      role.from ||
      !statSync(role.cwd, { throwIfNoEntry: false })?.isDirectory() ||
      fleet.sharedCwdGroups.some((group) => group.roles.includes(name))
    )
      throw new Error(`${name} needs a dedicated existing local checkout`);
    return role;
  });
  // Include expanded prompts, actual workspaces and defaults. The running
  // watcher must never silently accept a change to its launch instructions.
  const revision = hash(
    JSON.stringify([file, fleet.fleetPath, fleet.doc, [...fleet.roles], names]),
  );
  if (sync && values.expect !== revision)
    throw new Error("Fleet changed. Review the plan and restart the watcher");

  const ownerSchema = z
    .object({
      pid: z.number().int().positive().max(0x7fffffff),
      agentId: z.string().min(1),
    })
    .strict();
  let owners: Record<string, z.infer<typeof ownerSchema>> | undefined;
  if (values.owners !== undefined) {
    const input = z
      .record(z.string(), ownerSchema)
      .safeParse(JSON.parse(await readFile(values.owners, "utf8")));
    if (!input.success) throw new Error("Expected a JSON object mapping roles to {pid, agentId}");
    owners = input.data;
  }

  const perform = async () => {
    const state = await readState(file);
    if ([...state.values()].some((r) => r.remoteSpec))
      throw new Error("Migrate legacy fleet state with fleet ps before managing lanes");
    let observed = await observeOwners();
    const save = () => saveState(file, state);
    const roles: (Result & { role: string; mode: string })[] = [];
    for (const role of selected) {
      // A detached launch can take seconds. Do not act on another role
      // using ages and registrations sampled before the launch.
      if (roles.at(-1)?.status === "restarting") observed = await observeOwners();
      const before = JSON.stringify(state.get(role.name));
      const result = await act(role);
      if (!reading && !values["dry-run"] && before !== JSON.stringify(state.get(role.name)))
        await save();
      roles.push({ role: role.name, mode: role.mode, ...result });
    }

    async function act(role: FleetRole): Promise<Result> {
      const row = state.get(role.name);
      if (
        [...state.values()].some(
          (r) =>
            r.role !== role.name &&
            r.host === "local" &&
            (localFleetCwd(r.cwd) === role.cwd || (row?.agentId && row.agentId === r.agentId)),
        )
      )
        return {
          status: "conflict",
          reason: "Another role has reserved this identity or checkout",
        };
      const { registry, table, now } = observed;
      // An external inventory is evidence for comparison only. It never
      // becomes a reservation and cannot enable a launch, send or stop.
      if (owners) {
        const saved = owners[role.name];
        const pid = saved?.pid;
        const a = registry.find((r) => r.pid === pid && r.status !== "exited");
        if (
          !a?.agent_id ||
          a.agent_id !== saved?.agentId ||
          (row && (row.pid !== pid || row.agentId !== a.agent_id))
        )
          return { status: "conflict", reason: "No matching registration for the supplied owner" };
        const check = laneOwner(
          role,
          row ?? {
            role: role.name,
            host: role.host,
            mode: role.mode,
            cli: role.cli,
            cwd: role.cwd,
            pid,
            agentId: a.agent_id,
            startedAt: a.started_at,
          },
          registry,
          table,
          now,
        );
        return check.status === "live" && check.agent.pid === pid
          ? { status: "matched", pid }
          : {
              status: "conflict",
              reason:
                check.status === "conflict" ? check.reason : "Cannot verify the supplied owner",
            };
      }
      const owner = laneOwner(role, row, registry, table, now);
      if (command === "release") {
        if (row) delete row.lane;
        return { status: "released" };
      }
      if (owner.status === "conflict") return owner;
      const lane: LaneState = { ...row?.lane };
      if (owner.status === "live" && row) {
        const a = owner.agent;
        if (row.pid !== a.pid || lane.birth === undefined)
          lane.birth = now - table.get(a.pid)!.ageSecs * 1000;
        row.pid = a.pid;
        row.startedAt = a.started_at;
        row.starting = false;
        delete row.launchAckAt;
        lane.wrapper = a.wrapper_pid ?? undefined;
        delete lane.due;
        if (now - a.started_at >= 60_000) delete lane.failures;
        if (sync && (values.arm || row.lane)) row.lane = lane;
      }
      if (command === "stop" && row) {
        row.lane = { ...lane, held: true, due: undefined };
        await save();
        if (owner.status === "live") {
          await runtime.stop(row, false);
          return { status: "stop-requested", pid: row.pid };
        }
        if (owner.status === "starting")
          return { status: "conflict", reason: "Held. Retry stop after registration" };
        return { status: "held" };
      }
      if (owner.status === "starting") {
        if (sync && values.arm && row) row.lane = lane;
        return owner;
      }
      if (wake) {
        if ((lane.held || (lane.failures ?? 0) >= 5) && !values.resume)
          return { status: "conflict", reason: "Held or paused. Use wake --resume to restart" };
        const req = body ? request(lane, body, values.id) : undefined;
        if (req?.prior) return { status: req.prior.result, duplicate: true };
        if (values["dry-run"])
          return {
            status: owner.status !== "live" ? "would-start" : body ? "would-send" : "would-reuse",
            pid: owner.status === "live" ? owner.agent.pid : undefined,
          };
        delete lane.held;
        delete lane.failures;
        delete lane.due;
        if (owner.status === "live" && row) {
          row.lane = lane;
          if (!body || !req) return { status: "live", pid: row.pid };
          if (!runtime.sendGuarded) throw new Error("Guarded delivery is unavailable");
          // Record before delivery. Losing the reply must not repeat a task.
          await save();
          req.receipt.result = (await runtime.sendGuarded(row, body)) ?? "sent";
          return { status: req.receipt.result, pid: row.pid };
        }
        delete lane.wrapper;
        delete lane.birth;
        await launchFleetRole(fleet, role, body, runtime, state, file, lane);
        if (req) req.receipt.result = "started";
        return { status: "started", delay: 500 };
      }
      if (owner.status === "live") {
        if (!reading && !row?.lane) return { status: "unmanaged" };
        // Only a worker observed alive for a minute earns a reset. Time
        // spent down must never erase a persisted pause.
        const delay =
          lane.failures && !lane.held
            ? Math.max(1, owner.agent.started_at + 60_000 - now)
            : undefined;
        return { status: lane.held ? "held" : "live", pid: owner.agent.pid, delay };
      }
      if (owner.status === "unowned" || !row) return { status: "unowned" };
      const decision = restartDecision(row, owner.agent, now);
      if (decision.due && row.lane) row.lane.due = decision.due;
      if (sync && decision.status === "restart") {
        try {
          await launchFleetRole(fleet, role, undefined, runtime, state, file, {
            receipts: lane.receipts,
            failures: decision.failures,
          });
        } catch (error) {
          // A definite rejection restored the previous reservation. Count
          // that attempt too. Never automatically retry an uncertain start.
          if (error instanceof LaunchRejected) {
            row.lane = { ...lane, failures: decision.failures, due: undefined };
            return restartDecision(row, owner.agent, now);
          }
          if (!state.get(role.name)?.starting) throw error;
          return {
            status: "starting",
            reason: "Unconfirmed launch. Waiting for registration",
            delay: 1000,
          };
        }
        return { status: "restarting", delay: 500 };
      }
      return decision;
    }
    const result = {
      fleet: fleet.doc.fleet,
      file: fleet.fleetPath,
      stateFile: file,
      stateDigest: await stateDigest(file),
      revision,
      roles,
    };
    process.stdout.write(
      (values.json
        ? JSON.stringify(result)
        : roles
            .map((r) =>
              [r.role, r.mode, r.status, r.pid, r.duplicate ? "(duplicate)" : "", r.reason]
                .filter(Boolean)
                .join(" "),
            )
            .join("\n")) + "\n",
    );
    return !reading &&
      !sync &&
      roles.some(
        (r) =>
          r.status === "conflict" ||
          (wake && r.status === "starting" && body) ||
          r.status === "unconfirmed",
      )
      ? 1
      : 0;
  };
  return reading || values["dry-run"] ? perform() : withStateLock(file, perform);
}
