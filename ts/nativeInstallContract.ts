import { isAbsolute } from "node:path";
import { isIP } from "node:net";
import { toWebrtcUrl } from "./webrtcLink.ts";
import { analyzeRegistrationSnapshot } from "./serveRegistrationInventory.ts";
import { privateRoomMatches, type PrivateRoomFile } from "./privateRoomContract.ts";

/** Adapter attestations, not foreground CLI capabilities. Never default to parity. */
export type NativeInstallCapabilities = {
  port: boolean;
  httpOnly: boolean;
  join: boolean;
  roomFile: boolean;
  ice: boolean;
  persistedSettings: readonly string[];
};

/** Current service_args always enables WebRTC; install ignores port and join. */
export const CURRENT_NATIVE_INSTALL: NativeInstallCapabilities = {
  port: false,
  httpOnly: false,
  join: false,
  roomFile: false,
  ice: false,
  persistedSettings: [],
};

type NativeConfig = {
  webrtc: boolean;
  join: boolean;
  port?: number;
  sighost?: string;
  roomFile?: string;
  icePublicIps: string[];
  iceUdpPort?: number;
  settingNames: string[];
};
type Refusal = { kind: "refuse"; reason: string };
export type NativeParity = Refusal | { kind: "ready"; config: NativeConfig };
const refuse = (reason: string): Refusal => ({ kind: "refuse", reason });

/**
 * Offline, strict install parity contract. Raw credentials are never returned.
 * A caller passing --webrtc <link> must first persist it using the separately
 * validated private-file transport, then supply the resulting roomFile path.
 */
export function nativeInstallParity(
  args: readonly string[],
  capabilities: NativeInstallCapabilities = CURRENT_NATIVE_INSTALL,
  options: { privateRoomFile?: PrivateRoomFile; settingNames?: readonly string[] } = {},
): NativeParity {
  const config: NativeConfig = {
    webrtc: false,
    join: false,
    icePublicIps: [],
    settingNames: [...new Set(options.settingNames ?? [])].sort(),
  };
  const seen = new Set<string>();
  let http = false;
  let host: string | undefined;
  let linkedRoom = false;
  let normalizedRoom: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const inline = eq < 0 ? undefined : arg.slice(eq + 1);
    if (
      ![
        "--webrtc",
        "--join",
        "--port",
        "--http",
        "--host",
        "--sighost",
        "--room-file",
        "--ice-public-ip",
        "--ice-udp-port",
      ].includes(flag)
    ) {
      return refuse("Unsupported install argument; native parity is not established");
    }
    if (seen.has(flag) && flag !== "--ice-public-ip") return refuse(`Duplicate ${flag}`);
    seen.add(flag);
    const value = () => {
      if (inline !== undefined) return inline;
      if (args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) return args[++i];
      return undefined;
    };
    switch (flag) {
      case "--webrtc": {
        const link = value();
        config.webrtc = true;
        if (link) {
          normalizedRoom = toWebrtcUrl(link, { join: true }) ?? undefined;
          if (!normalizedRoom) return refuse("Invalid WebRTC room link");
          linkedRoom = true;
        }
        break;
      }
      case "--join":
      case "--http":
        if (inline !== undefined) return refuse(`${flag} takes no value`);
        if (flag === "--join") config.join = true;
        else http = true;
        break;
      case "--port":
      case "--ice-udp-port": {
        const n = value();
        if (
          !n ||
          !/^\d+$/.test(n) ||
          Number(n) > 65535 ||
          (flag === "--ice-udp-port" && Number(n) < 1)
        )
          return refuse(`Invalid ${flag}`);
        if (flag === "--port") config.port = Number(n);
        else config.iceUdpPort = Number(n);
        break;
      }
      case "--host":
        host = value();
        if (!host) return refuse("Missing --host value");
        break;
      case "--sighost": {
        const v = value();
        if (!v || !/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(v)) return refuse("Invalid --sighost");
        config.sighost = v;
        break;
      }
      case "--room-file": {
        const file = value();
        if (!file || !isAbsolute(file))
          return refuse("--room-file requires an absolute private-file path");
        config.roomFile = file;
        break;
      }
      case "--ice-public-ip": {
        const ips = value()
          ?.split(",")
          .map((v) => v.trim());
        if (!ips?.length || ips.some((v) => v !== "auto" && !isIP(v)))
          return refuse("Invalid --ice-public-ip");
        config.icePublicIps.push(...ips);
        break;
      }
    }
  }
  if (host && (host !== "127.0.0.1" || config.port === undefined))
    return refuse("Native install has no equivalent --host binding");
  if (http && config.port === undefined)
    return refuse("Portless HTTP is not supported by native install");
  if (!config.webrtc && config.port === undefined)
    return refuse(
      "Bare install defaults to Portless; explicit native-equivalent flags are required",
    );
  if (config.join && !config.webrtc) return refuse("--join requires --webrtc");
  if (config.roomFile && linkedRoom) return refuse("Choose one room source");
  const fileEvidence = options.privateRoomFile && privateRoomMatches(options.privateRoomFile);
  if (options.privateRoomFile && !fileEvidence)
    return refuse("Private room-file evidence is unvalidated");
  if (config.roomFile && options.privateRoomFile?.path !== config.roomFile)
    return refuse("Private room-file evidence does not match requested path");
  if (options.privateRoomFile && !linkedRoom && !config.roomFile)
    return refuse("Private transport evidence has no matching room input");
  if (linkedRoom) {
    if (!options.privateRoomFile || !fileEvidence)
      return refuse("Room links require validated private-file transport before native install");
    if (!privateRoomMatches(options.privateRoomFile, normalizedRoom))
      return refuse("Private room file does not match requested room");
    config.roomFile = options.privateRoomFile.path;
  }
  if (config.roomFile && !config.webrtc) return refuse("--room-file requires --webrtc");
  if (config.roomFile && !capabilities.roomFile)
    return refuse("Native installer does not preserve private room files");
  if (config.port !== undefined && !capabilities.port)
    return refuse("Native installer does not preserve --port");
  if (!config.webrtc && !capabilities.httpOnly)
    return refuse("Native installer always enables WebRTC; HTTP-only parity is missing");
  if (config.join && !capabilities.join) return refuse("Native installer does not preserve --join");
  if (
    config.join &&
    (!options.privateRoomFile || !privateRoomMatches(options.privateRoomFile, undefined, true))
  )
    return refuse("--join requires private-file evidence containing the join credential");
  if (config.icePublicIps.length || config.iceUdpPort !== undefined) {
    if (!config.webrtc) return refuse("ICE settings require --webrtc");
    if (!capabilities.ice) return refuse("Native installer does not preserve ICE settings");
  }
  if (config.settingNames.some((key) => !capabilities.persistedSettings.includes(key)))
    return refuse("Native installer does not preserve all requested settings");
  if (
    config.settingNames.some((key) =>
      ["AY_ROOM", "AY_ROOM_URL", "AY_JOIN_SECRET", "AY_WEBRTC_URL"].includes(key),
    )
  )
    return refuse("Room credentials require private-file transport, not supervisor environment");
  return { kind: "ready", config };
}

export type InstallDecision =
  | Refusal
  | {
      kind: "install" | "migrate" | "update";
      originalState: "running" | "stopped" | "absent";
      source?: string;
      config: NativeConfig;
    };

/** All evidence is supplied by fixtures; this does not collect host state. */
export function nativeInstallDecision(input: {
  parity: NativeParity;
  inventory: unknown;
  running: Record<string, "running" | "stopped" | "unknown">;
  migrate: boolean;
}): InstallDecision {
  if (input.parity.kind === "refuse") return input.parity;
  let inventory;
  try {
    inventory = analyzeRegistrationSnapshot(input.inventory);
  } catch {
    return refuse("Invalid registration evidence");
  }
  if (inventory.incomplete) return refuse("Registration evidence is incomplete");
  if (inventory.outcome === "conflict")
    return refuse("Multiple registrations require explicit reconciliation before installation");
  const source = inventory.registrations.find((r) => r.state === "present");
  if (!source) return { kind: "install", originalState: "absent", config: input.parity.config };
  const id = `${source.backend}:${source.name}`;
  const state = input.running[id];
  if (state !== "running" && state !== "stopped")
    return refuse("Registered service running state is unknown");
  if (source.runtime === "typescript" && !input.migrate)
    return refuse("TypeScript registration exists; migration requires explicit opt-in");
  return {
    kind: source.runtime === "typescript" ? "migrate" : "update",
    source: id,
    originalState: state,
    config: input.parity.config,
  };
}

/** No production adapter is supplied. Snapshot values must never be logged. */
export interface InstallTransactionAdapter {
  preflight(): Promise<boolean>;
  snapshot(): Promise<unknown>;
  stopSource(): Promise<void>;
  stageNative(config: NativeConfig): Promise<void>; // register stopped
  verifyNative(config: NativeConfig, state: "running" | "stopped"): Promise<boolean>;
  startNative(): Promise<void>;
  removeSource(): Promise<void>;
  verifySourceAbsent(): Promise<boolean>;
  restoreNative(snapshot: unknown): Promise<void>;
  restoreSource(snapshot: unknown): Promise<void>; // exact original enabled/running state
}

/**
 * Fixture-only transaction seam. A future adapter must implement durable
 * snapshots, revalidation under an outer exclusive lock, stopped staging and
 * exact restore. The caller must hold that lock through commit/rollback.
 * Partial side effects on a rejected promise are included in rollback.
 */
export async function runInstallTransaction(
  decision: InstallDecision,
  adapter: InstallTransactionAdapter,
) {
  if (decision.kind === "refuse")
    return { ok: false, stage: "refused", rollback: "unneeded" } as const;
  let stage = "preflight";
  let snapshot: unknown;
  let touched = false;
  try {
    if (!(await adapter.preflight())) throw new Error();
    stage = "snapshot";
    snapshot = await adapter.snapshot();
    if (decision.source && decision.originalState === "running") {
      stage = "stop-source";
      touched = true;
      await adapter.stopSource();
    }
    stage = "stage-native";
    touched = true;
    await adapter.stageNative(decision.config);
    stage = "verify-staged";
    if (!(await adapter.verifyNative(decision.config, "stopped"))) throw new Error();
    const state = decision.originalState === "stopped" ? "stopped" : "running";
    if (state === "running") {
      stage = "start-native";
      await adapter.startNative();
    }
    stage = "verify-native";
    if (!(await adapter.verifyNative(decision.config, state))) throw new Error();
    if (decision.kind === "migrate") {
      stage = "remove-source";
      await adapter.removeSource();
      stage = "verify-source-absent";
      if (!(await adapter.verifySourceAbsent())) throw new Error();
    }
    return { ok: true, stage: "committed", rollback: "unneeded" } as const;
  } catch {
    if (!touched) return { ok: false, stage, rollback: "unneeded" } as const;
    try {
      // Never revive the old service until native rollback is confirmed.
      await adapter.restoreNative(snapshot);
      if (decision.kind === "migrate") await adapter.restoreSource(snapshot);
      return { ok: false, stage, rollback: "complete" } as const;
    } catch {
      return { ok: false, stage, rollback: "incomplete" } as const;
    }
  }
}
