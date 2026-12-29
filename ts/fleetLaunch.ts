import { randomBytes } from "node:crypto";
import { buildRoleBootstrapPrompt } from "./fleetPrompt.ts";
import { LaunchRejected, type FleetRuntime } from "./fleetRuntime.ts";
import type { Fleet, FleetRole } from "./fleetSchema.ts";
import { newRecord, saveState, type FleetState, type LaneState } from "./fleetState.ts";

/** Caller holds the fleet lock. An uncertain launch keeps its reservation. */
export async function launchFleetRole(
  fleet: Fleet,
  role: FleetRole,
  task: string | undefined,
  runtime: FleetRuntime,
  state: FleetState,
  stateFile: string,
  lane?: LaneState,
) {
  const previous = state.get(role.name);
  const reservation = newRecord(role, fleet.fleetPath);
  if (!role.remoteSpec)
    reservation.agentId = (lane && previous?.agentId) || randomBytes(6).toString("hex");
  if (lane) reservation.lane = lane;
  state.set(role.name, reservation);
  await saveState(stateFile, state);
  try {
    const identity = await runtime.spawn(
      lane ? { ...role, laneManaged: true } : role,
      buildRoleBootstrapPrompt(fleet, role, task),
      fleet.sharedCwdGroups.some((group) => group.roles.includes(role.name)),
      reservation.agentId,
    );
    state.set(role.name, { ...reservation, ...identity });
  } catch (error) {
    if (error instanceof LaunchRejected) {
      if (lane && previous) state.set(role.name, previous);
      else state.delete(role.name);
      await saveState(stateFile, state);
    }
    throw error;
  }
  await saveState(stateFile, state);
}
