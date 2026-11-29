import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteTarget } from "./fleetRemote.ts";
import { hostLabel, loadFleet, parseFleet, resolveFleetCwd } from "./fleetSchema.ts";

const config = (
  extra: string,
  roles = "  lead: {cli: claude, cwd: .}\n  worker: {cli: codex, cwd: ./child/.., reports_to: lead}",
) => `version: 1\nfleet: alpha\n${extra}\nagents:\n${roles}`;
const file = "/repo/alpha/fleet.yaml";
// Local roles resolve against this host's filesystem (a drive path on Windows);
// remote roles keep the destination's own syntax.
const alpha = path.resolve("/repo/alpha");
afterEach(() => vi.unstubAllEnvs());
describe("fleet v1", () => {
  it("compares normalized directories per host and permits sharing by default", () => {
    const f = parseFleet(config(""), file);
    expect(f.sharedCwdGroups).toEqual([{ host: "local", cwd: alpha, roles: ["lead", "worker"] }]);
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
  it("accepts an inline share without exposing its credentials in the label or reference", () => {
    const home = mkdtempSync(path.join(tmpdir(), "fleet-home-"));
    vi.stubEnv("AGENT_YES_HOME", home);
    try {
      const f = parseFleet(
        config("", "  lead: {cli: codex, host: 'https://host-b.example/#k=example-only'}"),
        file,
      );
      expect(f.roles.get("lead")).toMatchObject({
        host: "host-b.example",
        remoteSpec: "fleet-host-b.example",
      });
      expect(remoteTarget("fleet-host-b.example")).toBe("https://host-b.example/#k=example-only");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("keeps the template that named a host, including through a hosts entry", () => {
    vi.stubEnv("FLEET_HOST", "host-b");
    vi.stubEnv("FLEET_MEMBER", "member");
    const f = parseFleet(
      config(
        "hosts: {host-b: {remote: 'host-a:${FLEET_MEMBER}'}}\ndefaults: {host: '${FLEET_HOST}'}",
        "  lead: {cli: codex}\n  worker: {cli: codex, host: 'team-room:${FLEET_MEMBER}'}",
      ),
      file,
    );
    expect(f.roles.get("lead")).toMatchObject({
      host: "host-b",
      remoteSpec: "host-a:${FLEET_MEMBER}",
    });
    expect(f.roles.get("worker")?.remoteSpec).toBe("team-room:${FLEET_MEMBER}");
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
    [
      "  lead: {cli: codex, fork: {fromCwd: ., branch: topic}, from: acme/acme@main}",
      /choose either fork or from/,
    ],
    ["  lead: {cli: codex, host: 'not a host'}", /Invalid host/],
    [
      "  lead: {cli: codex, cwd: '${FLEET_UNSET_DIR}'}",
      /Missing environment variable FLEET_UNSET_DIR/,
    ],
    ["  {}", /Declare at least one agent/],
  ] as const)("rejects invalid role %s", (roles, error) =>
    expect(() => parseFleet(config("", roles), file)).toThrow(error),
  );
  it("rejects traversal in the state filename and unknown fields", () => {
    expect(() => parseFleet(config("").replace("fleet: alpha", "fleet: ../alpha"), file)).toThrow();
    expect(() => parseFleet(config("typo: true"), file)).toThrow();
  });
  it("labels room links and direct remotes without their secrets", () => {
    expect(hostLabel("webrtc://room-alpha:example-only@signal.example")).toBe("room:room-alpha");
    expect(hostLabel("example-only@host-b.example:7432")).toBe("host-b.example:7432");
    for (const spec of ["example-only@host-b.example:7432:agt_aaaa1111", "not a host"])
      expect(() => hostLabel(spec)).toThrow(/Expected a host alias/);
  });
  it("derives provisioned workspaces and applies placement overrides", () => {
    const roles =
      "  lead: {cli: claude, effort: high}\n  worker: {cli: codex, worktree: auto, reports_to: lead}";
    const f = parseFleet(config("", roles), file);
    expect(f.roles.get("worker")).toMatchObject({
      cwd: `fork(${alpha}@fleet/alpha/worker)`,
      fork: { fromCwd: alpha, branch: "fleet/alpha/worker" },
    });
    expect(f.roles.get("lead")?.effort).toBe("high");
    expect(f.sharedCwdGroups).toEqual([]);
    const pinned = parseFleet(
      config(
        "",
        "  lead: {cli: codex, worktree: auto, fork: {fromCwd: ./child/.., branch: topic}}",
      ),
      file,
    );
    expect(pinned.roles.get("lead")?.cwd).toBe(`fork(${alpha}@topic)`);
    const from = parseFleet(config("", roles), file, { name: "worker", from: "acme/acme@main" });
    expect(from.roles.get("worker")?.cwd).toBe("from(acme/acme@main)");
    expect(from.roles.get("worker")).not.toHaveProperty("fork");
    const moved = parseFleet(
      config("", "  lead: {cli: claude}\n  worker: {cli: codex, from: acme/acme@main}"),
      file,
      { name: "worker", host: "host-b", cwd: "/repo/beta" },
    );
    expect(moved.roles.get("worker")).toMatchObject({
      host: "host-b",
      remoteSpec: "host-b",
      cwd: "/repo/beta",
    });
    expect(moved.roles.get("worker")).not.toHaveProperty("from");
    expect(() => parseFleet(config(""), file, { name: "ghost" })).toThrow("Unknown role: ghost");
  });
  it("discovers fleet.yaml before .fleet.yaml in the working directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fleet-alpha-"));
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      expect(() => loadFleet()).toThrow(/ENOENT/);
      writeFileSync(".fleet.yaml", config("").replace("fleet: alpha", "fleet: beta"));
      expect(loadFleet().doc.fleet).toBe("beta");
      writeFileSync("fleet.yaml", config(""));
      expect(loadFleet().doc.fleet).toBe("alpha");
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
