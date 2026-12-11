/**
 * `ay send .` — "the agent I am running inside". Resolved from AGENT_YES_PID
 * ONLY (the wrapper pid ay exports to the agent's processes), never from the
 * cwd or the process ancestry, so a `.` can never land on some other agent.
 */
export const SELF_SEND_KEYWORDS: readonly string[] = [".", "./"];

export function isSelfSendKeyword(keyword: string | undefined): boolean {
  return keyword !== undefined && SELF_SEND_KEYWORDS.includes(keyword);
}

export function resolveSelfRecord<R extends { pid: number; wrapper_pid?: number | null }>(
  envPid: string | undefined,
  records: readonly R[],
): R {
  if (!envPid) throw new Error("ay send .: not inside an ay agent (AGENT_YES_PID unset)");
  const pid = Number(envPid);
  if (!/^\d+$/.test(envPid.trim()) || !pid)
    throw new Error(`ay send .: AGENT_YES_PID=${envPid} is not a pid`);
  const match = records.find((r) => r.wrapper_pid === pid) ?? records.find((r) => r.pid === pid);
  if (!match)
    throw new Error(
      `ay send .: AGENT_YES_PID=${pid} matches no live agent (stale env, or the record aged out); nothing was sent`,
    );
  return match;
}
