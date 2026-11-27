import { expect, it } from "vitest";
import { buildRoleBootstrapPrompt, formatBroadcastMessage } from "./fleetPrompt.ts";
import { parseFleet } from "./fleetSchema.ts";
const file = "/repo/alpha/fleet.yaml";
const recipients = [
  { role: "lead", cli: "claude", host: "host-a", agentId: "agt_aaaa1111" },
  { role: "worker", cli: "codex", host: "host-b", pid: 1111 },
];
it("puts every identity and coordination instruction before the original text", () => {
  const msg = formatBroadcastMessage(recipients, "Review the change.", file);
  expect(msg).toMatch(/^To: @lead \(claude host-a#agt_aaaa1111\), @worker \(codex host-b#1111\)/);
  expect(msg).toContain(`Respect default roles. Read ${file} first`);
  expect(msg).toMatch(/\nReview the change\.$/);
  expect(formatBroadcastMessage(recipients.slice(0, 1), "Review.", file)).toBe("Review.");
});
it("briefs roles with topology, dual-track handoffs, peers, and verification", () => {
  const f = parseFleet(
    "version: 1\nfleet: alpha\nagents:\n  worker: {cli: codex, reports_to: lead, responsibility: Build., verify: bun test}\n  lead: {cli: claude}",
    file,
  );
  const brief = buildRoleBootstrapPrompt(f, f.roles.get("worker")!, "Check it.");
  for (const part of [
    '<ay-fleet-role fleet="alpha" role="worker">',
    file,
    "Build.",
    "ay fleet send lead",
    "intent and constraints",
    "raw verbatim",
    "message IDs",
    "in parallel",
    "@lead",
    "Verify: bun test",
    "Check it.",
  ])
    expect(brief).toContain(part);
  expect(buildRoleBootstrapPrompt(f, f.roles.get("lead")!)).toContain(
    "downstream: ay fleet send worker",
  );
});
