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
import type { FleetRole } from "./fleetSchema.ts";
import type { FleetRecord, LiveAgent } from "./fleetState.ts";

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
};
export type FleetRuntime = {
  list: (remote?: string) => Promise<LiveAgent[]>;
  spawn: (
    role: FleetRole,
    prompt: string,
    shared: boolean,
    id?: string,
  ) => Promise<{ agentId: string; cwd: string }>;
  send: (row: FleetRecord, body: string) => Promise<void>;
  stop: (row: FleetRecord, force: boolean) => Promise<void>;
};
// Only definite rejections may release a launch reservation automatically.
export class LaunchRejected extends Error {}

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
      const invocation = exec(process.execPath, [entry, ...args], opts);
      invocation.child.stdin?.end(input);
      await invocation;
    } catch (e) {
      const failure = e as { stderr?: string; code?: number };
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
      const message = `${endpoint} returned HTTP ${r.status}`;
      if (endpoint === "/api/spawn" && r.status >= 400 && r.status < 500)
        throw new LaunchRejected(message);
      throw new Error(message);
    }
    return r;
  }
  return {
    async list(spec) {
      if (!spec) return readGlobalPids({ liveOnly: true });
      const r = await remote(spec);
      const get = (route: string) =>
        fetch(r.url + route, {
          headers: { Authorization: `Bearer ${r.token}` },
          signal: AbortSignal.timeout(15_000),
        });
      let res = await get("/api/agents");
      if (
        res.status === 404 ||
        res.status === 405 ||
        (res.ok && res.headers.get("content-type")?.includes("text/html"))
      )
        res = await get("/api/ls");
      if (!res.ok) throw new Error(`Agent list returned HTTP ${res.status}`);
      const rows = z
        .array(
          z.object({
            agent_id: z.string().nullish(),
            pid: z.number().int().positive(),
            cli: z.string(),
            cwd: z.string(),
            started_at: z.number().optional(),
            status: z.string().optional(),
          }),
        )
        .parse(await res.json());
      return rows.filter((row) => row.status !== "exited");
    },
    async spawn(r, prompt, shared, id) {
      if (r.remoteSpec) {
        if (r.model || r.advisor || r.args?.length)
          throw new LaunchRejected("Remote /api/spawn does not accept model, advisor or args");
        const resp = await post(r.remoteSpec, "/api/spawn", {
          cli: r.cli,
          cwd: r.fork || r.from ? undefined : r.cwd,
          from: r.from,
          create: r.create,
          fork: r.fork,
          yes: r.yes,
          prompt,
        });
        return z
          .object({ agentId: z.string().min(1), cwd: z.string().default(r.cwd) })
          .parse(await resp.json());
      }
      const cwd = await localCwd(r).catch((e) => {
        throw new LaunchRejected((e as Error).message);
      });
      const env = {
        ...process.env,
        AGENT_YES_AGENT_ID: id,
        AGENT_YES_ATTACH: "0",
        ...(shared ? { AGENT_YES_NO_CWD_WARN: "1" } : {}),
      };
      await ay(
        [
          "--detach",
          ...(r.yes ? ["-y"] : []),
          r.cli,
          ...(r.model ? ["--model", r.model] : []),
          ...(r.advisor ? ["--advisor", r.advisor] : []),
          ...(r.args ?? []),
          "--",
          prompt,
        ],
        { env, cwd },
      );
      return { agentId: id!, cwd };
    },
    async send(row, body) {
      const target = row.agentId ?? String(row.pid);
      if (!row.remoteSpec)
        return ay(["send", "--force", "--", target, body], {}, body === "-" ? body : undefined);
      const code = await deps.remoteSend(
        { ...(await remote(row.remoteSpec)), keyword: target },
        body,
      );
      if (code !== 0) throw new Error(`Remote send failed (exit ${code})`);
    },
    async stop(row, force) {
      const target = row.agentId ?? String(row.pid);
      if (!row.remoteSpec) {
        const live = (await readGlobalPids({ liveOnly: true })).find(
          (r) => r.pid === row.pid && r.agent_id === row.agentId,
        );
        if (!live) throw new Error("Role identity changed before shutdown");
        if (force) return ay(["kill", String(live.pid)]);
        if (live.mode !== "stream") return ay(["stop", target]);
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
