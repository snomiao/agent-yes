import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { runFleet } from "./fleet.ts";
import type { FleetRuntime } from "./fleetRuntime.ts";
import { parseFleet, validateFleetHosts } from "./fleetSchema.ts";
import { readState, snapshotPath, statePath, type LiveAgent } from "./fleetState.ts";

// `-f -` reads the fleet from file descriptor 0; serve it from here.
const stdin = vi.hoisted(() => ({ text: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) =>
    file === 0
      ? stdin.text
      : (actual.readFileSync as (...args: unknown[]) => unknown)(
          file,
          ...rest,
        )) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const roomSecret = "e1." + "5ec2e7".repeat(10) + "5ec2";
const joinSecret = "j1." + "7015ec".repeat(4);
const shareLink = "https://host-b.example/#k=tok-synthetic-4f1d";
const fleetYaml = `version: 1
fleet: alpha
hosts:
  share-b: {remote: "\${FLEET_REMOTE}"}
agents:
  lead: {prompt: "Note \${FLEET_NOTE}.", prompt_file: brief.md, cli: claude}
  sharer: {cli: opencode, host: share-b, cwd: work, reports_to: lead}
`;
const deps = {
  maxBody: 1024,
  envelopeCost: async () => 0,
  remotePost: vi.fn(),
  remoteSend: vi.fn(),
  gracefulExit: async () => "/exit",
};
let dir: string, cwd: string, runtime: FleetRuntime, agents: Map<string | undefined, LiveAgent[]>;
const up = (...args: string[]) => runFleet([...args, "-f", "-", "--json"], deps, runtime);
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fleet-stdin-"));
  vi.stubEnv("AGENT_YES_HOME", dir);
  vi.stubEnv("FLEET_REMOTE", shareLink);
  vi.stubEnv("FLEET_NOTE", "note-synthetic-3c3c");
  // Relative paths in standard input resolve against the working directory.
  await writeFile(path.join(dir, "brief.md"), "Check the result.");
  cwd = process.cwd();
  process.chdir(dir);
  stdin.text = fleetYaml;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  agents = new Map();
  runtime = {
    preflight: vi.fn(async () => {}),
    envelopeCost: vi.fn(async () => 0),
    list: vi.fn(async (spec) => agents.get(spec) ?? []),
    spawn: vi.fn(async (r) => {
      const agent = { cli: r.cli, cwd: r.cwd, pid: 1111, agent_id: `agt_${r.name}` };
      agents.set(r.remoteSpec, [...(agents.get(r.remoteSpec) ?? []), agent]);
      return { agentId: agent.agent_id, cwd: r.cwd };
    }),
    stop: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
  };
});
afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it.each([
  [
    "a room host link",
    `  room-b: {remote: "webrtc://room-alpha:${roomSecret}:${joinSecret}@signal.example"}`,
    "hosts.room-b.remote",
  ],
  [
    "a key/value room link",
    `  room-b: {remote: "https://agent-yes.example/room/#room=alpha&s=\${FLEET_ROOM}&j=${joinSecret}"}`,
    "hosts.room-b.remote",
  ],
  ["a share token", `  share-c: {remote: "${shareLink}"}`, "hosts.share-c.remote"],
  ["a short token@host", '  short: {remote: "abcd@short.example:7432"}', "hosts.short.remote"],
  [
    "a credential in a description",
    `  share-d: {remote: host-a, description: "Also ${shareLink}"}`,
    "hosts.share-d.description",
  ],
] as const)("refuses to start from standard input that holds %s", async (_case, host, where) => {
  vi.stubEnv("FLEET_ROOM", roomSecret);
  stdin.text = fleetYaml.replace("hosts:\n", `hosts:\n${host}\n`);
  // The error says where, without repeating the credential.
  await expect(up("up")).rejects.toThrow(
    `Standard input holds a remote credential in ${where}. Save the link with \`ay remote add <alias> <link>\` or pass it in an environment variable`,
  );
  expect(runtime.spawn).not.toHaveBeenCalled();
  for (const file of [statePath("alpha"), snapshotPath(statePath("alpha"))])
    await expect(stat(file)).rejects.toThrow();
});

it("saves standard input as written and resolves its hosts through that copy", async () => {
  const base = process.cwd();
  expect(await up("up")).toBe(0);
  const file = snapshotPath(statePath("alpha"));
  const text = await readFile(file, "utf8");
  for (const secret of ["tok-synthetic-4f1d", "note-synthetic-3c3c"])
    expect(text).not.toContain(secret);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  // Templates stay unexpanded; relative paths become absolute, since the copy lives elsewhere.
  expect(YAML.parse(text)).toMatchObject({
    hosts: { "share-b": { remote: "${FLEET_REMOTE}" } },
    agents: {
      lead: { prompt: "Note ${FLEET_NOTE}.", prompt_file: path.join(base, "brief.md"), cwd: base },
      sharer: { cwd: path.join(base, "work") },
    },
  });
  expect((await readState(statePath("alpha"))).get("sharer")).toMatchObject({
    hostKey: "share-b",
    file,
  });
  // Every briefing names the copy, which reloads to the same destinations.
  expect(vi.mocked(runtime.spawn).mock.calls[0]![1]).toContain(file);
  const reloaded = parseFleet(text, file);
  await expect(validateFleetHosts(reloaded)).resolves.toBeUndefined();
  expect(reloaded.roles.get("sharer")?.remoteSpec).toBe(shareLink);
  expect(reloaded.roles.get("lead")?.prompt).toBe("Note note-synthetic-3c3c.\nCheck the result.");
  // A later command, through the copy, still reaches the host.
  process.chdir(cwd);
  expect(await runFleet(["ps", "--json", "-f", file], deps, runtime)).toBe(0);
  expect(runtime.list).toHaveBeenLastCalledWith(shareLink);
});

it("writes nothing for a stdin dry run or a read-only command, and saves the copy an adopt names", async () => {
  stdin.text = fleetYaml.replace("${FLEET_REMOTE}", shareLink);
  // Nothing is saved, so a credential in the input is not refused here.
  expect(await up("up", "--dry-run")).toBe(0);
  expect(await up("ps")).toBe(0);
  for (const file of [statePath("alpha"), snapshotPath(statePath("alpha"))])
    await expect(stat(file)).rejects.toThrow();
  stdin.text = fleetYaml;
  agents.set(shareLink, [
    { cli: "opencode", cwd: "/repo/alpha", pid: 1111, agent_id: "agt_sharer" },
  ]);
  expect(await up("adopt", "sharer", "agt_sharer")).toBe(0);
  expect((await readState(statePath("alpha"))).get("sharer")?.file).toBe(
    snapshotPath(statePath("alpha")),
  );
  await expect(stat(snapshotPath(statePath("alpha")))).resolves.toBeTruthy();
});

it("migrates old rows onto the copy a stdin start saves, and leaves an unsaved start unbound", async () => {
  const legacy = (role: string, remoteSpec: string) => ({
    role,
    host: "share-b",
    remoteSpec,
    cli: "opencode",
    cwd: "/repo/alpha",
    agentId: `agt_${role}`,
    mode: "resident",
    startedAt: 1000,
    starting: false,
  });
  const registry = statePath("alpha");
  await mkdir(path.dirname(registry), { recursive: true });
  await writeFile(registry, JSON.stringify({ sharer: legacy("sharer", shareLink) }));
  expect(await up("up")).toBe(0);
  expect((await readState(registry)).get("sharer")).toMatchObject({
    hostKey: "share-b",
    file: snapshotPath(registry),
  });
  // A read-only stdin command keeps an alias row without naming an unsaved input.
  await writeFile(registry, JSON.stringify({ aliased: legacy("aliased", "host-a:member") }));
  expect(await up("ps")).toBe(0);
  const row = (await readState(registry)).get("aliased")!;
  expect(row).toMatchObject({ hostKey: "host-a:member" });
  expect(row.file).toBeUndefined();
});

it("doesn't take an ordinary URL in a prompt for a credential", async () => {
  stdin.text = fleetYaml.replace(
    "Note ${FLEET_NOTE}.",
    "See https://docs.example/page#setup:steps",
  );
  expect(await up("up")).toBe(0);
});
