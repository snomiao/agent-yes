import type { Fleet, FleetRole } from "./fleetSchema.ts";

const handoff = {
  "dual-track":
    "Send clarified intent and constraints first. Attach the raw verbatim request and message IDs. When work can start in parallel, forward the raw request immediately and follow up with clarification using the same IDs.",
  verbatim: "Forward the raw verbatim request with its message IDs.",
  summary: "Summarize the intent, constraints and expected result.",
};

export function buildRoleBootstrapPrompt(fleet: Fleet, role: FleetRole, task?: string) {
  const send = (name: string) =>
    role.remoteSpec
      ? `@${name}`
      : `ay fleet send ${name} "<message>" -f '${fleet.fleetPath.replaceAll("'", "'\\''")}'`;
  const peers = fleet.sharedCwdGroups
    .find((g) => g.roles.includes(role.name))
    ?.roles.filter((n) => n !== role.name);
  const children = fleet.order.filter((n) => fleet.parents.get(n)!.has(role.name));
  return [
    `<ay-fleet-role fleet="${fleet.doc.fleet}" role="${role.name}">`,
    role.remoteSpec
      ? `Fleet file on the managing host: ${fleet.fleetPath}. Peer roster: ${
          [...fleet.roles.values()]
            .filter((p) => p.name !== role.name)
            .map((p) => `@${p.name} (${p.cli}, ${p.host})`)
            .join(", ") || "none"
        }.`
      : `Read ${fleet.fleetPath} first for the full team topology and shared consensus.`,
    "Run ay fleet routing commands on the managing host. From a remote host, reply using the ay send address in <ay-msg> or a shared channel.",
    role.role,
    role.responsibility,
    ...[...fleet.parents.get(role.name)!].map((n) => `Report upstream: ${send(n)}`),
    ...children.map((n) => `Coordinate downstream: ${send(n)}`),
    ...[...new Set(role.routes)]
      .filter((n) => !children.includes(n))
      .map((n) => `Route: ${send(n)}`),
    handoff[fleet.doc.defaults.handoff],
    peers?.length
      ? `Shared cwd peers: ${peers.map((n) => "@" + n).join(", ")}. Coordinate edits and respect each role's responsibility.`
      : undefined,
    role.prompt,
    task,
    role.verify && `Verify: ${role.verify}`,
    "</ay-fleet-role>",
  ]
    .filter(Boolean)
    .join("\n");
}

export type Recipient = { role: string; host: string; cli: string; agentId?: string; pid?: number };
export function formatBroadcastMessage(recipients: Recipient[], body: string, fleetPath: string) {
  if (recipients.length < 2) return body;
  const to = recipients.map((r) => `@${r.role} (${r.cli} ${r.host}#${r.agentId ?? r.pid})`);
  return `To: ${to.join(", ")}\nCoordinate before acting. Respect default roles. Read ${fleetPath} on the managing host for team consensus.\n${body}`;
}
