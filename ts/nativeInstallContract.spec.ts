import { describe, expect, it } from "vitest";
import { registrationCatalog } from "./serveRegistrationInventory.ts";
import { validatePrivateRoomSnapshot } from "./privateRoomContract.ts";
import {
  CURRENT_NATIVE_INSTALL,
  nativeInstallParity,
  nativeInstallDecision,
  runInstallTransaction,
  type InstallDecision,
  type InstallTransactionAdapter,
} from "./nativeInstallContract.ts";

const future = {
  port: true,
  httpOnly: true,
  join: true,
  roomFile: true,
  ice: true,
  persistedSettings: ["AY_NAME"],
};
const ready = nativeInstallParity(["--webrtc"]);
const roomLink =
  "webrtc://r000000000000:e1." +
  "a".repeat(64) +
  ":j1." +
  "b".repeat(64) +
  "@signal.example.invalid";
function privateFile(path = "/repo/room", roomUrl = roomLink) {
  const proof = validatePrivateRoomSnapshot({
    platform: "linux",
    path,
    contents: JSON.stringify({ version: 1, roomUrl }),
    regularFile: true,
    symlink: false,
    ownerMatches: true,
    mode: 0o600,
    identity: "fixture-inode-v1",
  });
  if (proof.kind !== "validated") throw new Error("Invalid fixture");
  return proof.file;
}
function inventory(platform: "darwin" | "linux" | "win32", present: number[] = []) {
  return {
    platform,
    observations: registrationCatalog(platform).map((r, i) => ({
      ...r,
      state: present.includes(i) ? "present" : "absent",
    })),
  };
}

describe("native installer parity contract (no production adapter)", () => {
  it("allows only the current native installer's persisted WebRTC shape", () => {
    expect(nativeInstallParity(["--webrtc", "--sighost", "signal.example.invalid"])).toMatchObject({
      kind: "ready",
      config: { webrtc: true, sighost: "signal.example.invalid" },
    });
    expect(CURRENT_NATIVE_INSTALL).toEqual({
      port: false,
      httpOnly: false,
      join: false,
      roomFile: false,
      ice: false,
      persistedSettings: [],
    });
  });
  it.each([
    [[], "Portless"],
    [["--http"], "Portless"],
    [["--port", "7432"], "--port"],
    [["--webrtc", "--port=7432"], "--port"],
    [["--webrtc", "--join"], "--join"],
    [["--webrtc", "--ice-public-ip", "192.0.2.1"], "ICE"],
    [["--webrtc", "--ice-udp-port=40000"], "ICE"],
    [["--webrtc", "--room-file", "/repo/private-room.json"], "room-file"],
  ])("refuses current installer semantic loss %#", (args, reason) => {
    expect(nativeInstallParity(args as string[])).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining(reason as string),
    });
  });
  it.each(
    [
      ["--share"],
      ["--local"],
      ["--tls-cert", "/repo/cert"],
      ["--token", "synthetic-secret"],
      ["--takeover"],
      ["--allow-spawn"],
      ["--no-rust"],
      ["--daemon"],
      ["extra"],
      ["--webrtc", "--join=false"],
      ["--webrtc", "--http=true"],
      ["--port"],
      ["--port=-1"],
      ["--port=65536"],
      ["--port=NaN"],
      ["--webrtc", "--ice-udp-port=0"],
      ["--webrtc", "--ice-udp-port=65536"],
      ["--webrtc", "--ice-public-ip=invalid"],
      ["--webrtc", "--ice-public-ip=192.0.2.1,"],
      ["--webrtc", "--webrtc"],
      ["--port=1", "--port=2"],
      ["--host"],
      ["--port=7432", "--host=::1"],
      ["--host=127.0.0.1", "--webrtc"],
      ["--sighost"],
      ["--sighost=bad/host", "--webrtc"],
      ["--room-file=relative", "--webrtc"],
      ["--room-file"],
      ["--join", "--port=7432"],
      ["--room-file=/repo/room", "--port=7432"],
      ["--port=7432", "--ice-public-ip=auto"],
    ].map((args) => [args]),
  )("rejects malformed, ambiguous, or unsupported argument fixture %#", (args) => {
    expect(nativeInstallParity(args, future).kind).toBe("refuse");
  });
  it("preserves all supported future transport settings without implicitly enabling WebRTC", () => {
    expect(
      nativeInstallParity(["--http", "--port=0", "--host", "127.0.0.1"], future),
    ).toMatchObject({ kind: "ready", config: { port: 0, webrtc: false } });
    expect(nativeInstallParity(["--port=7432"], { ...future, httpOnly: false })).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining("HTTP-only"),
    });
    expect(
      nativeInstallParity(
        [
          "--webrtc",
          "--port=7432",
          "--join",
          "--room-file=/repo/room",
          "--ice-public-ip=auto,192.0.2.1",
          "--ice-public-ip",
          "2001:db8::1",
          "--ice-udp-port=40000",
        ],
        future,
        { privateRoomFile: privateFile() },
      ),
    ).toMatchObject({
      kind: "ready",
      config: {
        join: true,
        port: 7432,
        roomFile: "/repo/room",
        icePublicIps: ["auto", "192.0.2.1", "2001:db8::1"],
        iceUdpPort: 40000,
      },
    });
  });
  it("keeps existing link/join callers compatible only behind private transport parity", () => {
    const link = roomLink;
    const args = ["--webrtc", link, "--join"];
    expect(nativeInstallParity(args, future).kind).toBe("refuse");
    const result = nativeInstallParity(args, future, {
      privateRoomFile: privateFile("/repo/room.json"),
    });
    expect(result).toMatchObject({
      kind: "ready",
      config: { roomFile: "/repo/room.json", join: true },
    });
    expect(JSON.stringify(result)).not.toContain(link);
    expect(JSON.stringify(result)).not.toContain("e1.");
    expect(nativeInstallParity(["--webrtc=bad-secret"], future)).toEqual({
      kind: "refuse",
      reason: "Invalid WebRTC room link",
    });
    expect(
      nativeInstallParity([...args, "--room-file=/repo/room"], future, {
        privateRoomFile: privateFile(),
      }).kind,
    ).toBe("refuse");
    expect(
      nativeInstallParity(["--webrtc", "--room-file=/repo/room"], future, {
        privateRoomFile: privateFile("/repo/other"),
      }).kind,
    ).toBe("refuse");
    expect(nativeInstallParity(args, future, { privateRoomFile: { path: "relative" } }).kind).toBe(
      "refuse",
    );
    expect(nativeInstallParity(["--webrtc"], future, { privateRoomFile: privateFile() }).kind).toBe(
      "refuse",
    );
    expect(
      nativeInstallParity(args, future, {
        privateRoomFile: privateFile(
          "/repo/room",
          roomLink.replace("r000000000000", "r111111111111"),
        ),
      }).kind,
    ).toBe("refuse");
  });
  it("requires explicit persistence parity for every effective setting name", () => {
    expect(nativeInstallParity(["--webrtc", "--join"], future).kind).toBe("refuse");
    expect(
      nativeInstallParity(["--webrtc", "--join", "--room-file=/repo/room"], future, {
        privateRoomFile: privateFile("/repo/room", roomLink.replace(/:j1\.[a-f0-9]{64}/, "")),
      }).kind,
    ).toBe("refuse");
    expect(
      nativeInstallParity(["--webrtc"], future, { settingNames: ["AY_NAME", "CF_TURN_API_TOKEN"] })
        .kind,
    ).toBe("refuse");
    expect(
      nativeInstallParity(["--webrtc"], future, { settingNames: ["AY_NAME", "AY_NAME"] }),
    ).toMatchObject({ kind: "ready", config: { settingNames: ["AY_NAME"] } });
    expect(
      nativeInstallParity(
        ["--webrtc"],
        { ...future, persistedSettings: ["AY_WEBRTC_URL"] },
        { settingNames: ["AY_WEBRTC_URL"] },
      ).kind,
    ).toBe("refuse");
  });
});

describe("registration preflight fixtures", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    it(`${platform}: refuses conflicts even with opt-in`, () => {
      expect(
        nativeInstallDecision({
          parity: ready,
          inventory: inventory(platform, [0, 2]),
          running: {},
          migrate: true,
        }),
      ).toMatchObject({ kind: "refuse", reason: expect.stringContaining("Multiple") });
    });
    it(`${platform}: preserves stopped-state evidence and requires opt-in`, () => {
      const input = {
        parity: ready,
        inventory: inventory(platform, [0]),
        running: { "oxmgr:agent-yes": "stopped" as const },
        migrate: false,
      };
      expect(nativeInstallDecision(input)).toMatchObject({
        kind: "refuse",
        reason: expect.stringContaining("opt-in"),
      });
      expect(nativeInstallDecision({ ...input, migrate: true })).toMatchObject({
        kind: "migrate",
        originalState: "stopped",
      });
      expect(nativeInstallDecision({ ...input, migrate: true, running: {} }).kind).toBe("refuse");
      expect(
        nativeInstallDecision({
          parity: ready,
          inventory: inventory(platform),
          running: {},
          migrate: false,
        }),
      ).toMatchObject({ kind: "install", originalState: "absent" });
    });
  }
  it("refuses invalid and incomplete inventory; parity refusal precedes all inventory", () => {
    expect(
      nativeInstallDecision({ parity: ready, inventory: null, running: {}, migrate: true }).kind,
    ).toBe("refuse");
    expect(
      nativeInstallDecision({
        parity: ready,
        inventory: { platform: "linux", observations: [] },
        running: {},
        migrate: true,
      }).kind,
    ).toBe("refuse");
    expect(
      nativeInstallDecision({
        parity: { kind: "refuse", reason: "unsupported" },
        inventory: null,
        running: {},
        migrate: true,
      }),
    ).toEqual({ kind: "refuse", reason: "unsupported" });
  });
  it("recognizes an existing native registration as an update", () => {
    expect(
      nativeInstallDecision({
        parity: ready,
        inventory: inventory("darwin", [2]),
        running: { "launchd:com.snomiao.ayrs-serve": "running" },
        migrate: false,
      }),
    ).toMatchObject({ kind: "update", originalState: "running" });
  });
});

function transactionFixture(
  fail?: string,
  rollbackFail = false,
  original: "running" | "stopped" = "running",
) {
  const calls: string[] = [];
  const machine = { source: original as string, native: "absent" };
  const snapshot = { private: "synthetic-snapshot-never-log", ...machine };
  const call = async (name: string) => {
    calls.push(name);
    if (name === fail) throw new Error("synthetic-secret-never-return");
  };
  const adapter: InstallTransactionAdapter = {
    async preflight() {
      await call("preflight");
      return fail !== "stale";
    },
    async snapshot() {
      await call("snapshot");
      return snapshot;
    },
    async stopSource() {
      machine.source = "stopped";
      await call("stop-source");
    },
    async stageNative() {
      machine.native = "stopped";
      await call("stage-native");
    },
    async verifyNative(_, state) {
      const name = `verify-${state}`;
      await call(name);
      return machine.native === state && fail !== `false-${state}`;
    },
    async startNative() {
      machine.native = "running";
      await call("start-native");
    },
    async removeSource() {
      machine.source = "absent";
      await call("remove-source");
    },
    async verifySourceAbsent() {
      await call("verify-absent");
      return machine.source === "absent" && fail !== "false-absent";
    },
    async restoreNative(s) {
      expect(s).toBe(snapshot);
      await call("restore-native");
      if (rollbackFail) throw new Error();
      machine.native = snapshot.native;
    },
    async restoreSource(s) {
      expect(s).toBe(snapshot);
      await call("restore-source");
      machine.source = snapshot.source;
    },
  };
  return { calls, adapter, machine };
}
function migration(state: "running" | "stopped"): InstallDecision {
  return nativeInstallDecision({
    parity: ready,
    inventory: inventory("linux", [0]),
    running: { "oxmgr:agent-yes": state },
    migrate: true,
  });
}

describe("fixture-only transactional migration", () => {
  it("stages/validates replacement before removing the running source", async () => {
    const { adapter, calls, machine } = transactionFixture();
    expect(await runInstallTransaction(migration("running"), adapter)).toEqual({
      ok: true,
      stage: "committed",
      rollback: "unneeded",
    });
    expect(calls).toEqual([
      "preflight",
      "snapshot",
      "stop-source",
      "stage-native",
      "verify-stopped",
      "start-native",
      "verify-running",
      "remove-source",
      "verify-absent",
    ]);
    expect(machine).toEqual({ source: "absent", native: "running" });
  });
  it("never starts either service when the source was originally stopped", async () => {
    const { adapter, calls, machine } = transactionFixture(undefined, false, "stopped");
    expect((await runInstallTransaction(migration("stopped"), adapter)).ok).toBe(true);
    expect(calls).toEqual([
      "preflight",
      "snapshot",
      "stage-native",
      "verify-stopped",
      "verify-stopped",
      "remove-source",
      "verify-absent",
    ]);
    expect(machine).toEqual({ source: "absent", native: "stopped" });
  });
  it.each([
    "stop-source",
    "stage-native",
    "verify-stopped",
    "start-native",
    "verify-running",
    "remove-source",
    "verify-absent",
    "false-stopped",
    "false-running",
    "false-absent",
  ])("rolls back partial side effects at %s without leaking snapshot/error", async (failure) => {
    const { adapter, calls, machine } = transactionFixture(failure);
    const result = await runInstallTransaction(migration("running"), adapter);
    expect(result).toMatchObject({ ok: false, rollback: "complete" });
    expect(calls.slice(-2)).toEqual(["restore-native", "restore-source"]);
    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(machine).toEqual({ source: "running", native: "absent" });
  });
  it("restores an originally stopped source after partial removal", async () => {
    const { adapter, machine } = transactionFixture("remove-source", false, "stopped");
    expect(await runInstallTransaction(migration("stopped"), adapter)).toMatchObject({
      rollback: "complete",
    });
    expect(machine).toEqual({ source: "stopped", native: "absent" });
  });
  it.each(["preflight", "stale", "snapshot"])(
    "makes no changes after %s failure",
    async (failure) => {
      const { adapter, calls } = transactionFixture(failure);
      expect(await runInstallTransaction(migration("running"), adapter)).toMatchObject({
        ok: false,
        rollback: "unneeded",
      });
      expect(calls).not.toContain("stage-native");
      expect(calls).not.toContain("restore-source");
    },
  );
  it("does not revive source after failed native rollback", async () => {
    const { adapter, calls } = transactionFixture("start-native", true);
    expect(await runInstallTransaction(migration("running"), adapter)).toMatchObject({
      ok: false,
      rollback: "incomplete",
    });
    expect(calls).not.toContain("restore-source");
  });
  it("reports incomplete source rollback", async () => {
    const { adapter, calls } = transactionFixture("restore-source");
    adapter.startNative = async () => {
      throw new Error();
    };
    expect(await runInstallTransaction(migration("running"), adapter)).toMatchObject({
      rollback: "incomplete",
    });
    expect(calls.slice(-2)).toEqual(["restore-native", "restore-source"]);
  });
  it("refused decisions never call an adapter", async () => {
    const { adapter, calls } = transactionFixture();
    expect(
      await runInstallTransaction({ kind: "refuse", reason: "blocked" }, adapter),
    ).toMatchObject({ ok: false, stage: "refused" });
    expect(calls).toEqual([]);
  });
  it("new install rolls back native only; native update restores only its native snapshot", async () => {
    for (const source of [undefined, "launchd:com.snomiao.ayrs-serve"]) {
      const { adapter, calls } = transactionFixture("stage-native");
      if (ready.kind !== "ready") throw new Error();
      await runInstallTransaction(
        {
          kind: source ? "update" : "install",
          source,
          originalState: source ? "stopped" : "absent",
          config: ready.config,
        },
        adapter,
      );
      expect(calls.at(-1)).toBe("restore-native");
      expect(calls).not.toContain("restore-source");
    }
  });
});
