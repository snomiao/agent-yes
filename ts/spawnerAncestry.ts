/**
 * Who spawned this `ay <cli>` launch — when the environment does not say.
 *
 * `AGENT_YES_PID` is how a nested launch learns its parent agent, and from it
 * the `<ay-init-msg>` wrapper and the finished/stuck ping to the parent. But the
 * variable is only a claim passed along by the wrapper: a harness that scrubs the
 * environment (or a session resumed outside the wrapper) drops it, and the child
 * then got a bare, unattributed prompt with nobody to report to.
 *
 * The process tree is the fact the kernel keeps. A launch made from an agent's
 * shell tool is a descendant of that agent's wrapper however many shells deep, so
 * when the env is missing we walk up from our own pid and stop at the first
 * ancestor that is a LIVE registered agent (same rule `ay send` uses to attribute
 * its sender — see ts/senderAncestry.ts).
 *
 * Never invents a parent: no registered ancestor ⇒ undefined ⇒ top-level agent.
 */

import { isAttributableAgent } from "./attributableAgent.ts";
import { readGlobalPids, type GlobalPidRecord } from "./globalPidIndex.ts";
import {
  ageMatchesRegistration,
  findAgentAncestor,
  readAncestryTable,
  type ProcRow,
} from "./senderAncestry.ts";

/** Pure core: the parent wrapper pid among `records` for the ancestry in `table`. */
export async function parentFromAncestry(
  records: GlobalPidRecord[],
  table: Map<number, ProcRow>,
  selfPid: number = process.pid,
): Promise<number | undefined> {
  // Only a real agent is a parent. A recovered `unknown` row or a shell lane
  // above an ordinary terminal is skipped, so the walk goes on upward and a
  // human's launch stays top-level (see attributableAgent.ts).
  const live = records.filter((r) => r.status !== "exited" && isAttributableAgent(r));
  const byPid = (pid: number) =>
    live.find((r) => r.wrapper_pid === pid) ?? live.find((r) => r.pid === pid) ?? null;
  const hit = await findAgentAncestor(
    selfPid,
    (pid) => {
      const rec = byPid(pid);
      if (!rec) return null;
      // pids are reused: a process younger than the registration is not that agent.
      return ageMatchesRegistration(table.get(pid)?.ageSecs, rec.started_at) ? rec : null;
    },
    { readTable: async () => table },
  );
  if (!hit) return undefined;
  const wrapper = hit.wrapper_pid ?? hit.pid;
  return Number.isInteger(wrapper) && wrapper > 0 ? wrapper : undefined;
}

/**
 * Skip the walk under a test runner — a spec that spawns `ay` would otherwise
 * adopt whatever agent happens to be running the test suite as its parent — and
 * when explicitly opted out with `AGENT_YES_NO_INFER_PARENT=1`.
 */
function inferenceDisabled(env: NodeJS.ProcessEnv): boolean {
  return env.AGENT_YES_NO_INFER_PARENT === "1" || !!env.VITEST || env.NODE_ENV === "test";
}

/**
 * The parent agent's wrapper pid: `AGENT_YES_PID` when valid, else the nearest
 * registered ancestor. Best-effort — any failure means "no parent", never an error.
 */
export async function inferParentAgentPid(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | undefined> {
  const fromEnv = Number(env.AGENT_YES_PID);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  if (inferenceDisabled(env)) return undefined;
  try {
    const table = await readAncestryTable();
    if (!table) return undefined;
    return await parentFromAncestry(await readGlobalPids(), table);
  } catch {
    return undefined;
  }
}
