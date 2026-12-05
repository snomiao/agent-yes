/** Offline registration evidence for #602. Never probes or changes a supervisor. */
export type InventoryPlatform = "darwin" | "linux" | "win32";
export type RegistrationState = "present" | "absent" | "unknown";
export type Registration = {
  backend: "oxmgr" | "pm2" | "launchd" | "systemd-user" | "task-scheduler";
  name: string;
  runtime: "typescript" | "rust";
};
export type Observation = Pick<Registration, "backend" | "name"> & {
  state: RegistrationState;
};

/** Inventory registrations, not running processes: stopped services still count. */
export function registrationCatalog(platform: InventoryPlatform): Registration[] {
  const native = { darwin: "launchd", linux: "systemd-user", win32: "task-scheduler" } as const;
  return [
    { backend: "oxmgr", name: "agent-yes", runtime: "typescript" },
    { backend: "pm2", name: "agent-yes", runtime: "typescript" },
    { backend: native[platform], name: "com.snomiao.ayrs-serve", runtime: "rust" },
    ...(platform === "linux"
      ? [{ backend: "oxmgr", name: "ayrs-serve", runtime: "rust" } as const]
      : []),
  ];
}

/**
 * Strict synthetic snapshot format; arbitrary supervisor output is not accepted.
 * Missing observations are unknown, never proof of absence. A query failure or
 * a stale receipt must be recorded as unknown by a future evidence collector.
 */
export function analyzeRegistrationSnapshot(input: unknown) {
  if (!input || typeof input !== "object") throw new Error("Expected an inventory snapshot");
  const { platform, observations } = input as Record<string, unknown>;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error("Unsupported inventory platform");
  }
  if (!Array.isArray(observations)) throw new Error("Expected observations array");
  const catalog = registrationCatalog(platform);
  const states = new Map<string, RegistrationState>();
  for (const row of observations) {
    if (!row || typeof row !== "object") throw new Error("Invalid observation");
    const { backend, name, state } = row as Record<string, unknown>;
    if (!catalog.some((r) => r.backend === backend && r.name === name)) {
      throw new Error("Observation is outside this platform's registration catalog");
    }
    if (state !== "present" && state !== "absent" && state !== "unknown") {
      throw new Error("Invalid registration state");
    }
    const key = `${backend}:${name}`;
    if (states.has(key)) throw new Error("Duplicate registration evidence");
    states.set(key, state);
  }
  const registrations = catalog.map((r) => ({
    ...r,
    state: states.get(`${r.backend}:${r.name}`) ?? "unknown",
  }));
  const present = registrations.filter((r) => r.state === "present");
  const incomplete = registrations.some((r) => r.state === "unknown");
  return {
    platform,
    // This is a registration collision risk, not proof of a shared room or port.
    outcome: present.length > 1 ? "conflict" : incomplete ? "unknown" : "clear",
    incomplete,
    registrations,
    // Policy and execution deliberately remain outside this offline detector.
    actions: [] as never[],
  };
}
