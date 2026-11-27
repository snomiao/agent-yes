import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFleet, resolveFleetCwd } from "./fleetSchema.ts";

const config = (
  extra: string,
  roles = "  lead: {cli: claude, cwd: .}\n  worker: {cli: codex, cwd: ./child/.., reports_to: lead}",
) => `version: 1\nfleet: alpha\n${extra}\nagents:\n${roles}`;
const file = "/repo/alpha/fleet.yaml";
afterEach(() => vi.unstubAllEnvs());
describe("fleet v1", () => {
  it("compares normalized directories per host and permits sharing by default", () => {
    const f = parseFleet(config(""), file);
    expect(f.sharedCwdGroups).toEqual([
      { host: "local", cwd: "/repo/alpha", roles: ["lead", "worker"] },
    ]);
    expect(f.order).toEqual(["lead", "worker"]);
    expect(parseFleet(config("defaults: {shared_cwd: warn}"), file).sharedCwdGroups).toHaveLength(
      1,
    );
    expect(() => parseFleet(config("defaults: {shared_cwd: isolated}"), file)).toThrow(/isolated/i);
  });
  it("resolves environment variables in scalar values after parsing YAML", () => {
    vi.stubEnv("FLEET_HOST", "host-b");
    vi.stubEnv("FLEET_ROLE_TEXT", "Review: quality # first");
    const f = parseFleet(
      config(
        "hosts: {host-b: {remote: 'host-a:member'}}",
        '  lead: {cli: codex, cwd: "~/alpha", host: "${FLEET_HOST}", responsibility: "${FLEET_ROLE_TEXT}"}',
      ),
      file,
    );
    expect(f.roles.get("lead")).toMatchObject({
      host: "host-b",
      remoteSpec: "host-a:member",
      cwd: path.join(homedir(), "alpha"),
      responsibility: "Review: quality # first",
    });
  });
  it("keeps absolute remote paths in the destination's syntax", () => {
    expect(resolveFleetCwd("/repo/alpha", String.raw`C:\repo\alpha\..\beta`, "host-b")).toBe(
      String.raw`C:\repo\beta`,
    );
    expect(resolveFleetCwd("/repo/alpha", "/repo/alpha/../beta", "host-b")).toBe("/repo/beta");
  });
  it("accepts an inline share without exposing its credentials in the host label", () => {
    const f = parseFleet(
      config("", "  lead: {cli: codex, host: 'https://host-b.example/#k=example-only'}"),
      file,
    );
    expect(f.roles.get("lead")).toMatchObject({
      host: "host-b.example",
      remoteSpec: "https://host-b.example/#k=example-only",
    });
  });
  it("resolves prompt files relative to the document and combines inline instructions", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fleet-alpha-"));
    try {
      writeFileSync(path.join(dir, "brief.txt"), "Check the result.");
      const f = parseFleet(
        config("", "  lead: {cli: codex, prompt: Implement., prompt_file: brief.txt}"),
        path.join(dir, "config.yaml"),
      );
      expect(f.roles.get("lead")?.prompt).toBe("Implement.\nCheck the result.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ["  lead: {cli: missing}", /unknown cli/i],
    ["  lead: {cli: codex, spawns: [missing]}", /unknown role/],
    ["  lead: {cli: codex, routes: [lead]}", /self-reference/],
    ["  lead: {cli: codex, reports_to: lead}", /self-reference/],
    ["  lead: {cli: codex, prompt_file: absent.md}", /prompt_file/],
    ["  lead: {cli: codex, spawns: [worker]}\n  worker: {cli: claude, spawns: [lead]}", /cycle/],
  ] as const)("rejects invalid role %s", (roles, error) =>
    expect(() => parseFleet(config("", roles), file)).toThrow(error),
  );
  it("rejects traversal in the state filename and unknown fields", () => {
    expect(() => parseFleet(config("").replace("fleet: alpha", "fleet: ../alpha"), file)).toThrow();
    expect(() => parseFleet(config("typo: true"), file)).toThrow();
  });
});
