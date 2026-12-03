import path from "node:path";
import { expect, it } from "vitest";
import { buildRoleBootstrapPrompt, formatBroadcastMessage } from "./fleetPrompt.ts";
import { parseFleet } from "./fleetSchema.ts";
const file = "/repo/alpha/fleet.yaml";
// parseFleet records the file as a local absolute path (a drive path on Windows).
const fleetPath = path.resolve(file);
const recipients = [
  { role: "lead", cli: "claude", host: "host-a", agentId: "agt_aaaa1111" },
  { role: "worker", cli: "codex", host: "host-b", pid: 1111 },
];
it("puts every identity and coordination instruction before the original text", () => {
  const msg = formatBroadcastMessage(recipients, "Review the change.", file);
  expect(msg).toMatch(/^To: @lead \(claude host-a#agt_aaaa1111\), @worker \(codex host-b#1111\)/);
  expect(msg).toContain(`Respect default roles. Read ${file} on the managing host`);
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
    fleetPath,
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

it("gives remote roles the manager file location, peer roster and one route per child", () => {
  const fleet = parseFleet(
    "version: 1\nfleet: alpha\nagents:\n  lead: {cli: claude, host: host-b, spawns: [worker], routes: [worker]}\n  worker: {cli: codex}",
    file,
  );
  const prompt = buildRoleBootstrapPrompt(fleet, fleet.roles.get("lead")!);
  expect(prompt).toContain("Fleet file on the managing host: " + fleetPath);
  expect(prompt).toContain("@worker (codex, local)");
  expect(prompt).toContain("ay send address in <ay-msg>");
  expect(prompt).toContain("Coordinate downstream: @worker");
  expect(prompt).not.toContain("Route: @worker");
});

it("lists no peers for a lone remote role and routes each peer once", () => {
  const fleet = parseFleet(
    "version: 1\nfleet: alpha\nagents:\n  lead: {cli: claude, host: host-b}",
    file,
  );
  expect(buildRoleBootstrapPrompt(fleet, fleet.roles.get("lead")!)).toContain("Peer roster: none.");
  const peers = parseFleet(
    "version: 1\nfleet: alpha\nagents:\n  lead: {cli: claude, routes: [worker, worker]}\n  worker: {cli: codex, cwd: /repo/beta}",
    file,
  );
  const brief = buildRoleBootstrapPrompt(peers, peers.roles.get("lead")!);
  expect(brief.match(/Route: ay fleet send worker/g)).toHaveLength(1);
});
