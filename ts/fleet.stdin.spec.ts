import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { runFleet } from "./fleet.ts";
import type { FleetRuntime } from "./fleetRuntime.ts";
import { parseFleet, validateFleetHosts } from "./fleetSchema.ts";
import { readState, snapshotPath, statePath } from "./fleetState.ts";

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

const shareToken = "tok-synthetic-4f1d";
const directToken = "tok-synthetic-9a2b";
const note = "note-synthetic-3c3c";
const fleetYaml = `version: 1
fleet: alpha
hosts:
  share-b: {remote: "\${FLEET_REMOTE}", description: "Fallback ${directToken}@host-c.example:7432"}
channels: ["\${FLEET_NOTE}"]
agents:
  lead: {cli: claude, cwd: /repo/alpha, prompt: "Note \${FLEET_NOTE}.", prompt_file: brief.md}
  sharer: {cli: opencode, host: share-b, cwd: /repo/alpha, reports_to: lead, routes: [direct], prompt_file: brief.md}
  direct: {cli: codex, host: "${directToken}@host-c.example:7432", cwd: /repo/alpha, reports_to: lead}
  boxed: {cli: codex, host: "tok-synthetic-77ab@\${FLEET_BOX}:7432", cwd: /repo/alpha, reports_to: lead}
`;
const deps = {
  maxBody: 1024,
  envelopeCost: async () => 0,
  remotePost: vi.fn(),
  remoteSend: vi.fn(),
  gracefulExit: async () => "/exit",
};
let dir: string, cwd: string, runtime: FleetRuntime;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "fleet-stdin-"));
  vi.stubEnv("AGENT_YES_HOME", dir);
  vi.stubEnv("FLEET_REMOTE", `https://host-b.example/#k=${shareToken}`);
  vi.stubEnv("FLEET_NOTE", note);
  vi.stubEnv("FLEET_BOX", "host-x.example");
  // Relative paths in standard input resolve against the working directory.
  // A prompt file can repeat a host's link; the snapshot must not.
  await writeFile(
    path.join(dir, "brief.md"),
    `Check the result at https://host-b.example/#k=${shareToken}.`,
  );
  cwd = process.cwd();
  process.chdir(dir);
  stdin.text = fleetYaml;
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  runtime = {
    preflight: vi.fn(async () => {}),
    envelopeCost: vi.fn(async () => 0),
    list: vi.fn(async () => []),
    spawn: vi.fn(async (r) => ({ agentId: `agt_${r.name}`, cwd: r.cwd })),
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

it("snapshots a stdin start with its templates and without inline credentials", async () => {
  expect(await runFleet(["up", "-f", "-", "--json"], deps, runtime)).toBe(0);
  const file = snapshotPath(statePath("alpha"));
  const snapshot = await readFile(file, "utf8");
  for (const text of [snapshot, await readFile(statePath("alpha"), "utf8")])
    for (const secret of [shareToken, directToken, note, "tok-synthetic-77ab"])
      expect(text).not.toContain(secret);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  const doc = YAML.parse(snapshot);
  expect(doc.hosts["share-b"].remote).toBe("${FLEET_REMOTE}");
  expect(doc.channels).toEqual(["${FLEET_NOTE}"]);
  expect(doc.agents.sharer).toMatchObject({
    routes: ["direct"],
    prompt: "Check the result at https://host-b.example/#k=***.",
  });
  expect(doc.hosts["share-b"].description).toBe("Fallback ***@host-c.example:7432");
  expect(doc.agents.direct.host).toBe("fleet-host-c.example-7432");
  // Variables inside a link don't make its literal part safe to store.
  expect(doc.agents.boxed.host).toBe("fleet-host-x.example-7432");
  // Paths stay resolved, since the snapshot lives in the registry directory.
  expect(doc.agents.lead).toMatchObject({
    cwd: path.resolve("/repo/alpha"),
    prompt: "Note ${FLEET_NOTE}.\nCheck the result at https://host-b.example/#k=***.",
  });
  // Every briefing names the snapshot, which reloads to the same destinations.
  expect(vi.mocked(runtime.spawn).mock.calls[0]![1]).toContain(file);
  const reloaded = parseFleet(snapshot, file);
  await expect(validateFleetHosts(reloaded)).resolves.toBeUndefined();
  expect(Object.fromEntries([...reloaded.roles].map(([n, r]) => [n, r.remoteSpec]))).toEqual(
    Object.fromEntries(
      [...(await readState(statePath("alpha")))].map(([n, r]) => [n, r.remoteSpec]),
    ),
  );
  // A clean snapshot isn't rewritten by later commands.
  const before = await stat(file);
  expect(await runFleet(["ps", "-f", "-", "--json"], deps, runtime)).toBe(0);
  expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
  expect(reloaded.roles.get("lead")?.prompt).toBe(
    `Note ${note}.\nCheck the result at https://host-b.example/#k=***.`,
  );
});

it("writes nothing for a stdin dry run or a read-only command", async () => {
  expect(await runFleet(["up", "-f", "-", "--dry-run", "--json"], deps, runtime)).toBe(0);
  expect(await runFleet(["ps", "-f", "-", "--json"], deps, runtime)).toBe(0);
  for (const file of [snapshotPath(statePath("alpha")), path.join(dir, "remotes.yaml")])
    await expect(stat(file)).rejects.toThrow();
  expect(runtime.spawn).not.toHaveBeenCalled();
});
