import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import z from "zod";
import { ageMatchesRegistration, readAncestryTable } from "./senderAncestry.ts";
import { readGlobalPids } from "./globalPidIndex.ts";
import { resolveRemoteSpec, type ResolvedRemote } from "./remotes.ts";
import { getProvisionRoot } from "./workspaceConfig.ts";
import { loadProvision } from "./ws.ts";
import { spawnOptionNames, spawnOptionArgs } from "./spawnOptions.ts";
import type { FleetRole } from "./fleetSchema.ts";
import { reconcile, type FleetRecord, type LiveAgent } from "./fleetState.ts";
import { ownFetch } from "./ownFetch.ts";
import { selfEnv } from "./ownEnv.ts";

const exec = promisify(execFile);
export type FleetDeps = {
  remotePost: (
    remote: ResolvedRemote,
    pathname: string,
    body: unknown,
    signal?: AbortSignal,
  ) => Promise<Response>;
  remoteSend: (remote: ResolvedRemote, msg: string) => Promise<number>;
  gracefulExit: (cli: string) => Promise<string | undefined>;
  maxBody: number;
  envelopeCost: (body: string, remote?: ResolvedRemote) => Promise<number>;
};
export type FleetRuntime = {
  list: (remote?: string, retry?: boolean) => Promise<LiveAgent[]>;
  preflight: (role: FleetRole) => Promise<void>;
  envelopeCost: (row: FleetRecord, body: string) => Promise<number>;
  spawn: (
    role: FleetRole & { laneManaged?: boolean },
    prompt: string,
    shared: boolean,
    id?: string,
  ) => Promise<{ agentId?: string; pid?: number; launchAckAt?: number; cwd: string }>;
  send: (row: FleetRecord, body: string) => Promise<"queued" | "unconfirmed" | void>;
  sendGuarded?: (row: FleetRecord, body: string) => Promise<"queued" | "unconfirmed" | void>;
  stop: (row: FleetRecord, force: boolean) => Promise<void>;
};
// Only definite rejections may release a launch reservation automatically.
export class LaunchRejected extends Error {}

export function fleetLaunchEnv(id?: string, shared = false): NodeJS.ProcessEnv {
  const env = selfEnv();
  for (const key of ["AGENT_YES_PID", "AGENT_YES_PARENT_PID", "AGENT_YES_CWD", "AGENT_YES_CLI"])
    delete env[key];
  return {
    ...env,
    AGENT_YES_AGENT_ID: id,
    AGENT_YES_ATTACH: "0",
    ...(shared ? { AGENT_YES_NO_CWD_WARN: "1" } : {}),
  };
}

export function sendExitStatus(code?: number, stderr = "") {
  if (code === 4 || code === 6) return "queued";
  if (code === 5) return "unconfirmed";
  if (code === 1 && /^warning: couldn't confirm the CLI acted on this message/m.test(stderr))
    return "unconfirmed";
}

async function httpFailure(endpoint: string, response: Response) {
  const detail = (await response.text()).trim();
  return `${endpoint} returned HTTP ${response.status}${detail ? ": " + detail : ""}`;
}

async function localCwd(r: FleetRole) {
  if (!r.fork && !r.from) {
    await mkdir(r.cwd, { recursive: true });
    return r.cwd;
  }
  const prov = await loadProvision();
  const wsRoot = getProvisionRoot();
  if (r.fork) {
    const result = await prov.forkWorktree({ ...r.fork, wsRoot });
    if (!result.ok) throw new Error(result.error ?? "Fork failed");
    return result.folder;
  }
  const spec = prov.parseSource(r.from!);
  if (!spec) throw new Error("Invalid workspace source");
  let result = await prov.provision(spec, { wsRoot });
  if (!result.ok && result.reason === "branch-not-found" && r.create)
    result = await prov.createBranch(spec, { wsRoot });
  if (!result.ok) throw new Error(result.error ?? "Provisioning failed");
  return result.folder;
}

export function fleetRuntime(deps: FleetDeps): FleetRuntime {
  const remotes = new Map<string, Promise<ResolvedRemote>>();
  function remote(spec: string) {
    if (!remotes.has(spec))
      remotes.set(
        spec,
        resolveRemoteSpec(spec).then((r) => {
          if (!r || r.keyword)
            throw new Error("Expected a saved remote, share link, or room member");
          return r;
        }),
      );
    return remotes.get(spec)!;
  }
  // Run the same entry as the manager. Isolate cmdSend/cmdStop stdout so JSON
  // output has one document even when a primitive prints its own diagnostics.
  const entry = path.resolve(process.argv[1]!);
  async function ay(
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
    input?: string,
  ) {
    try {
      const invocation = exec(process.execPath, [entry, ...args], { env: selfEnv(), ...opts });
      invocation.child.stdin?.end(input);
      await invocation;
    } catch (e) {
      const failure = e as { stderr?: string; code?: number };
      if (args[0] === "send") {
        const status = sendExitStatus(failure.code, failure.stderr);
        if (status) return status;
      }
      throw new Error(failure.stderr?.trim() || `ay ${args[0]} failed (exit ${failure.code})`);
    }
  }
  async function post(spec: string, endpoint: string, body: unknown) {
    const r = await deps.remotePost(
      await remote(spec),
      endpoint,
      body,
      AbortSignal.timeout(endpoint === "/api/spawn" ? 120_000 : 30_000),
    );
    if (!r.ok) {
      const message = await httpFailure(endpoint, r);
      if (endpoint === "/api/spawn" && r.status >= 400 && r.status < 500)
        throw new LaunchRejected(message);
      throw new Error(message);
    }
    return r;
  }
  function get(r: ResolvedRemote, route: string) {
    return ownFetch(r.url + route, {
      headers: { Authorization: `Bearer ${r.token}` },
      signal: AbortSignal.timeout(15_000),
    });
  }
  async function listRemote(spec: string) {
    const r = await remote(spec);
    let res = await get(r, "/api/agents");
    if (
      res.status === 404 ||
      res.status === 405 ||
      (res.ok && res.headers.get("content-type")?.includes("text/html"))
    )
      res = await get(r, "/api/ls");
    if (!res.ok) throw new Error(await httpFailure("Agent list", res));
    const rows = z
      .array(
        z.object({
          agent_id: z.string().nullish(),
          pid: z.number().int().positive(),
          cli: z.string(),
          cwd: z.string(),
          wrapper_pid: z.number().nullish(),
          started_at: z.number().optional(),
          status: z.string().optional(),
        }),
      )
      .safeParse(await res.json().catch(() => null));
    if (!rows.success) throw new Error("Agent list returned invalid registration data");
    return rows.data.filter((row) => row.status !== "exited");
  }
  async function preflight(role: FleetRole) {
    if (!role.remoteSpec) return;
    spawnOptionArgs(role.cli, role);
    const requested = spawnOptionNames.filter((key) => role[key] !== undefined);
    if (!requested.length) return;
    const res = await get(await remote(role.remoteSpec), "/api/spawn-config");
    const config = res.ok ? await res.json().catch(() => null) : null;
    if (
      !requested.every(
        (key) => Array.isArray(config?.spawnOptions) && config.spawnOptions.includes(key),
      )
    )
      throw new LaunchRejected(
        `${role.host}: serve must advertise spawn support for ${requested.join(", ")}${res.ok ? "" : " (" + (await httpFailure("/api/spawn-config", res)) + ")"}`,
      );
  }
  return {
    preflight,
    async envelopeCost(row, body) {
      return deps.envelopeCost(body, row.remoteSpec ? await remote(row.remoteSpec) : undefined);
    },
    async list(spec, retry = true) {
      if (!spec) return readGlobalPids({ liveOnly: true });
      try {
        return await listRemote(spec);
      } catch (error) {
        if (!retry || !/no host in the room/i.test((error as Error).message)) throw error;
        remotes.delete(spec);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return listRemote(spec);
      }
    },
    async spawn(r, prompt, shared, id) {
      if (r.remoteSpec) {
        try {
          await preflight(r);
        } catch (e) {
          throw new LaunchRejected((e as Error).message);
        }
        const resp = await post(r.remoteSpec, "/api/spawn", {
          cli: r.cli,
          model: r.model,
          advisor: r.advisor,
          effort: r.effort,
          cwd: r.fork || r.from ? undefined : r.cwd,
          from: r.from,
          create: r.create,
          fork: r.fork,
          yes: r.yes,
          prompt,
        });
        const data = await resp.json().catch(() => {
          throw new Error("/api/spawn returned invalid JSON; inspect the remote launch");
        });
        if (data?.ok === false) {
          const reason = typeof data.error === "string" && data.error.trim();
          throw new Error(`/api/spawn reported a failed launch${reason ? ": " + reason : ""}`);
        }
        const parsed = z
          .object({
            ok: z.literal(true).optional(),
            agentId: z.string().min(1).optional(),
            pid: z.number().int().positive().optional(),
            cwd: z.string().min(1).default(r.cwd),
          })
          .safeParse(data);
        if (!parsed.success || (!parsed.data.agentId && !parsed.data.pid))
          throw new Error(
            "/api/spawn returned an invalid launch acknowledgment; expected an agentId or positive pid and a working directory",
          );
        const { agentId, pid, cwd } = parsed.data;
        return agentId ? { agentId, cwd } : { pid, cwd, launchAckAt: Date.now() };
      }
      const cwd = await localCwd(r).catch((e) => {
        throw new LaunchRejected((e as Error).message);
      });
      const env = fleetLaunchEnv(id, shared);
      await ay(
        [
          "--detach",
          // A lane manages recovery itself. An inner retry would bypass
          // on-demand completion, explicit holds and the restart budget.
          ...(r.laneManaged ? ["--robust", "false"] : []),
          ...(r.yes ? ["-y"] : []),
          r.cli,
          ...(r.model ? ["--model", r.model] : []),
          ...(r.advisor ? ["--advisor", r.advisor] : []),
          ...(r.effort ? ["--effort", r.effort] : []),
          ...(r.args ?? []),
          "--",
          prompt,
        ],
        { env, cwd },
      );
      return { agentId: id!, cwd };
    },
    async sendGuarded(row, body) {
      if (!row.pid || row.remoteSpec) throw new Error("Expected a local lane owner");
      // Use the exact registration and keep normal send guards. In particular,
      // do not turn a failed recent-read check into a forced send.
      return ay(["send", "--stdin", "--cwd", row.cwd, String(row.pid)], {}, body);
    },
    async send(row, body) {
      const target = row.agentId ?? String(row.pid);
      if (!row.remoteSpec)
        return ay(["send", "--force", "--", target, body], {}, body === "-" ? body : undefined);
      const code = await deps.remoteSend(
        { ...(await remote(row.remoteSpec)), keyword: target },
        body,
      );
      if (code === 4 || code === 6) return "queued";
      if (code !== 0) throw new Error(`Remote send failed (exit ${code})`);
    },
    async stop(row, force) {
      const target = row.agentId ?? String(row.pid);
      if (!row.remoteSpec) {
        const live = (await readGlobalPids({ liveOnly: true })).find(
          (r) => r.pid === row.pid && reconcile(row, [r]).status === "live",
        );
        if (!live) throw new Error("Role identity changed before shutdown");
        if (force) {
          await ay(["kill", String(live.pid)]);
          return;
        }
        if (live.mode !== "stream") {
          await ay(["stop", target]);
          return;
        }
        // Stream input is a JSON protocol. Its wrapper handles SIGTERM by
        // terminating its child group and flushing the session logs.
        const processInfo = (await readAncestryTable())?.get(live.pid);
        if (
          !live.wrapper_pid ||
          processInfo?.ppid !== live.wrapper_pid ||
          !ageMatchesRegistration(processInfo.ageSecs, live.started_at)
        )
          throw new Error("Cannot verify the stream wrapper for shutdown");
        process.kill(live.wrapper_pid, "SIGTERM");
        return;
      }
      if (force) {
        await post(row.remoteSpec, "/api/kill", { keyword: target });
        return;
      }
      const cmd = await deps.gracefulExit(row.cli);
      if (!cmd) {
        // Match ay stop's default for vendors without a textual exit command.
        const interrupt = { keyword: target, msg: "", code: "ctrl-c", force: true };
        await post(row.remoteSpec, "/api/send", interrupt);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await post(row.remoteSpec, "/api/send", interrupt);
        return;
      }
      await post(row.remoteSpec, "/api/send", {
        keyword: target,
        msg: cmd,
        code: "enter",
        force: true,
      });
    },
  };
}
