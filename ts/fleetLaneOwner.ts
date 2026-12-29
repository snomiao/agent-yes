import { localFleetCwd, type FleetRole } from "./fleetSchema.ts";
import type { FleetRecord } from "./fleetState.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import { ageMatchesRegistration, type ProcRow } from "./senderAncestry.ts";

type Owner =
  | { status: "conflict"; reason: string; waitFor?: number }
  | { status: "starting"; delay: number }
  | { status: "unowned" }
  | { status: "live" | "offline"; agent: GlobalPidRecord };

const conflict = (reason: string, waitFor?: number): Owner => ({
  status: "conflict",
  reason,
  waitFor,
});

/** Missing from ps is insufficient evidence to start a replacement. */
function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Only local roles with an unambiguous, stable placement can be supervised. */
export function laneOwner(
  role: FleetRole,
  row: FleetRecord | undefined,
  registry: GlobalPidRecord[],
  table: Map<number, ProcRow>,
  now: number,
): Owner {
  const cwd = localFleetCwd(role.cwd);
  const exists = (pid: number) => table.has(pid) || !gone(pid);
  const matches = (r: GlobalPidRecord) => localFleetCwd(r.cwd) === cwd;
  if (
    row &&
    (row.host !== "local" ||
      row.hostKey ||
      row.inlineHost ||
      row.destination ||
      row.remoteSpec ||
      row.lost ||
      row.cli !== role.cli ||
      localFleetCwd(row.cwd) !== cwd ||
      row.mode !== role.mode ||
      !row.agentId)
  )
    return conflict("Placement or identity changed. Inspect fleet state before adoption");

  const live = registry.filter((r) => r.status !== "exited" && exists(r.pid));
  const candidates = row ? live.filter((r) => r.agent_id === row.agentId) : [];
  if (candidates.length > 1 || live.some((r) => matches(r) && r !== candidates[0]))
    return conflict("Another worker occupies this checkout or shares the agent ID");
  if (!row) return { status: "unowned" };

  const agent = candidates[0];
  if (row.pid && row.pid !== agent?.pid && exists(row.pid))
    return conflict("A saved PID is still alive without its matching registration");
  if (row.lane?.wrapper && row.lane.wrapper !== agent?.wrapper_pid && exists(row.lane.wrapper)) {
    // A stream CLI can exit before its wrapper finishes draining output.
    // Wait for the wrapper's exit without making it a delivery target.
    return conflict("Previous wrapper is still running", row.lane.wrapper);
  }
  if (agent) {
    const proc = table.get(agent.pid);
    const birth = row.lane?.birth;
    if (
      birth &&
      proc &&
      row.pid === agent.pid &&
      Math.abs(now - proc.ageSecs * 1000 - birth) > 2500
    )
      return conflict("The saved PID now belongs to another process");
    if (
      !matches(agent) ||
      agent.cli !== role.cli ||
      agent.started_at < row.startedAt ||
      agent.started_at > now + 1000 ||
      !ageMatchesRegistration(proc?.ageSecs, agent.started_at, now, 2) ||
      (agent.wrapper_pid && agent.wrapper_pid !== agent.pid && proc?.ppid !== agent.wrapper_pid)
    )
      return conflict("Cannot verify PID, process age, parent or checkout");
    return { status: "live", agent };
  }

  // A launch can have exited before the first observation. Never let the
  // preceding incarnation satisfy a fresh reservation with the same stable ID.
  const previous = registry
    .filter(
      (r) =>
        r.agent_id === row.agentId &&
        r.cli === role.cli &&
        matches(r) &&
        r.started_at >= row.startedAt &&
        (!row.pid || r.pid === row.pid),
    )
    .sort((a, b) => b.started_at - a.started_at)[0];
  if (previous && !exists(previous.pid) && (!previous.wrapper_pid || !exists(previous.wrapper_pid)))
    return { status: "offline", agent: previous };
  if (row.starting) {
    const left = row.startedAt + 60_000 - now;
    if (left > 0) return { status: "starting", delay: Math.min(left, 1000) };
  }
  return conflict("No confirmed exit. Inspect the registration before retrying");
}

/** A restart is a new bootstrap. Never repeat the previous task. */
export function restartDecision(row: FleetRecord, agent: GlobalPidRecord, now: number) {
  const lane = row.lane;
  if (!lane) return { status: "unmanaged" };
  if (lane.held) return { status: "held" };
  if (row.mode === "on-demand") return { status: "sleeping" };
  const reason = agent.exit_reason;
  const replacing = reason === "restarted" || reason === "codex_updated";
  if (!replacing && reason !== "crashed" && agent.status === "exited")
    return { status: "ended", reason: reason ?? "unknown" };
  const failures = lane.failures ?? 0;
  if (failures >= 5) return { status: "paused" };
  const due = lane.due ?? now + Math.max(replacing ? 20_000 : 0, 1000 * 2 ** failures);
  if (due > now) return { status: replacing ? "replacing" : "backoff", due, delay: due - now };
  return { status: "restart", failures: failures + 1 };
}
