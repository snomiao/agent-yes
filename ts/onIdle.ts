import { parseArgs } from "node:util";
import ms from "ms";
import { validateIdleRequest, type IdleRequest } from "./idleHooks.ts";
import { callIdle } from "./idleSocket.ts";
import type { GlobalPidRecord } from "./globalPidIndex.ts";
import type { SenderVia } from "./senderAncestry.ts";

const help = `Usage: ay on-idle [--json]
       ay on-idle <duration> [--name <name>] <message...>
       ay on-idle --cancel <name|all>

Register one message for this agent, after its current work finishes.
The same name replaces an earlier message. Names default to default or compact.
List with no arguments. Messages expire when the session ends.
Examples:
  ay on-idle 3m --name ci "Check CI results"
  ay on-idle 25m "/compact"
  ay on-idle --cancel ci`;

export function parseIdle(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      help: { type: "boolean", short: "h" },
      name: { type: "string" },
      cancel: { type: "string" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
  });
  let request: IdleRequest;
  if (values.cancel !== undefined) {
    if (positionals.length || values.name !== undefined)
      throw new Error("--cancel takes only the hook name or all");
    request = { op: "cancel", name: values.cancel };
  } else if (!positionals.length && values.name === undefined) request = { op: "list" };
  else {
    const [duration, ...words] = positionals;
    if (!duration || !words.length) throw new Error(help);
    const message = words.join(" ");
    const delayMs = ms(duration as ms.StringValue);
    request = {
      op: "set",
      delayMs,
      message,
      name: values.name ?? (/^\/compact(?: |$)/.test(message) ? "compact" : "default"),
    };
  }
  return { request, json: values.json };
}

export async function cmdOnIdle(
  args: string[],
  identify: () => Promise<{ agent: GlobalPidRecord | null; via: SenderVia }>,
) {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(help);
    return 0;
  }
  if (process.platform === "win32") throw new Error("Idle hooks require a Unix runner");
  const { request, json } = parseIdle(args);
  for (let attempt = 0; ; attempt++) {
    const { agent, via } = await identify();
    if (agent?.wrapper_pid && agent.agent_id && (via === "env" || via === "ancestry")) {
      validateIdleRequest(request, agent.cli);
      try {
        const reply = await callIdle(agent.wrapper_pid, agent.agent_id, request);
        if (!reply.ok) throw new Error(reply.error);
        if (json) console.log(JSON.stringify(reply));
        else {
          if (request.op === "set")
            console.log(
              `Registered "${request.name}" once after ${ms(request.delayMs)} idle. Cancel with ay on-idle --cancel ${request.name}`,
            );
          if (request.op === "cancel") console.log("Cancelled " + request.name);
          if (!reply.hooks.length) console.log("No pending idle messages.");
          for (const hook of reply.hooks)
            console.log(
              `${hook.name}\t${ms(hook.delayMs)}\t${hook.remainingMs === null ? "waiting for idle" : ms(hook.remainingMs) + " left"}\t${hook.message}`,
            );
        }
        return 0;
      } catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
        if (attempt >= 4)
          throw new Error(
            "No idle listener. Start this interactive agent with a supporting ay build.",
          );
      }
    } else if (attempt >= 4 || !process.env.AGENT_YES_PID)
      throw new Error("Run inside a verified ay agent. The wrapper must be a live ancestor.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
