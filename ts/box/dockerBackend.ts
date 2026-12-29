/**
 * The Docker CLI backend: the user's own `docker`, in its current context.
 * I/O only — the argv and PATH logic it uses is pure and lives in backend.ts.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { ownEnv } from "../ownEnv.ts";
import {
  BOX_LABEL,
  type BackendCapacity,
  type BackendHealth,
  type ContainerBackend,
  dockerPathFix,
  dockerRunArgs,
  type OwnedResource,
  type RunSpec,
} from "./backend.ts";

export class DockerCliBackend implements ContainerBackend {
  readonly name = "docker";
  readonly local = true;
  readonly docker: string;
  readonly env: NodeJS.ProcessEnv;
  readonly pathNote?: string;

  constructor(opts: { dockerPath?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.docker = opts.dockerPath || "docker";
    // What the agent in the box gets is in the RunSpec. docker itself runs on the
    // host, for the user: a .env file here has no say in which engine or login.
    const base = opts.env ?? ownEnv();
    const fix = dockerPathFix(base);
    // DOCKER_CLI_HINTS=false: no "What's next" upsell lines in the agent's screen.
    this.env = { ...base, PATH: fix.path, DOCKER_CLI_HINTS: "false" };
    this.pathNote = fix.note;
  }

  private exec(
    args: string[],
    opts: { timeoutMs?: number; input?: string } = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = execFile(
        this.docker,
        args,
        { env: this.env, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 << 20 },
        (err, stdout, stderr) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 1
            : 0;
          resolve({
            code,
            stdout: String(stdout),
            stderr: String(stderr || (err && !stderr ? err.message : "")),
          });
        },
      );
      if (opts.input !== undefined) {
        child.stdin?.end(opts.input);
      }
    });
  }

  private async ok(args: string[], what: string, timeoutMs?: number): Promise<string> {
    const r = await this.exec(args, { timeoutMs });
    if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim() || `docker exited ${r.code}`}`);
    return r.stdout;
  }

  async health(): Promise<BackendHealth> {
    const notes: string[] = [];
    if (this.pathNote) notes.push(this.pathNote);
    const ctx = await this.exec(["context", "show"], { timeoutMs: 10_000 });
    if (ctx.code !== 0 && /ENOENT|not found/i.test(ctx.stderr))
      return { ok: false, notes, error: `docker CLI not found (${this.docker})` };
    const r = await this.exec(["info", "--format", "{{json .}}"], { timeoutMs: 20_000 });
    if (r.code !== 0)
      return {
        ok: false,
        context: ctx.stdout.trim() || undefined,
        notes,
        error: r.stderr.trim().split("\n").slice(-1)[0] || "docker info failed",
      };
    let info: Record<string, unknown> = {};
    try {
      info = JSON.parse(r.stdout) as Record<string, unknown>;
    } catch {
      /* keep empty */
    }
    const opsys = String(info.OperatingSystem ?? "");
    const engine = /orbstack/i.test(opsys)
      ? "OrbStack"
      : /docker desktop/i.test(opsys)
        ? "Docker Desktop"
        : /colima/i.test(String(info.Name ?? ""))
          ? "colima"
          : opsys || "docker";
    if (engine === "Docker Desktop" && process.platform === "darwin")
      notes.push(
        "Docker Desktop on macOS: containers sit behind its NAT VM; the host is reachable as 192.168.65.x / host.docker.internal, which the box firewall blocks",
      );
    return {
      ok: true,
      engine,
      context: ctx.stdout.trim() || undefined,
      serverVersion: String(info.ServerVersion ?? "") || undefined,
      serverOs: String(info.OSType ?? "") || undefined,
      notes,
    };
  }

  async capacity(): Promise<BackendCapacity> {
    const r = await this.exec(["info", "--format", "{{.NCPU}} {{.MemTotal}}"], {
      timeoutMs: 20_000,
    });
    const [cpus, mem] = r.stdout.trim().split(/\s+/).map(Number);
    const ps = await this.exec(["ps", "-q", "--filter", `label=${BOX_LABEL}=run`]);
    return {
      cpus: Number.isFinite(cpus) ? cpus : undefined,
      memBytes: Number.isFinite(mem) ? mem : undefined,
      runningBoxes: ps.stdout.split("\n").filter(Boolean).length,
    };
  }

  async imageId(ref: string): Promise<string | null> {
    const r = await this.exec(["image", "inspect", "--format", "{{.Id}}", ref]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  async imageUser(ref: string): Promise<string> {
    const r = await this.exec(["image", "inspect", "--format", "{{.Config.User}}", ref]);
    return r.code === 0 ? r.stdout.trim() : "";
  }

  async pullImage(ref: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.docker, ["pull", ref], {
        env: this.env,
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`docker pull ${ref} failed (${code})`)),
      );
    });
  }

  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>): Promise<void> {
    const args = ["build", "-t", tag];
    for (const [k, v] of Object.entries(labels)) args.push("--label", `${k}=${v}`);
    args.push("-");
    await new Promise<void>((resolve, reject) => {
      // Dockerfile on stdin, no build context: nothing from the host is sent.
      const child = spawn(this.docker, args, {
        env: this.env,
        stdio: ["pipe", "inherit", "inherit"],
      });
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`docker build failed (${code})`)),
      );
      child.stdin!.end(dockerfile);
    });
  }

  async createNetwork(name: string, labels: Record<string, string>): Promise<void> {
    const args = ["network", "create", "--driver", "bridge"];
    for (const [k, v] of Object.entries(labels)) args.push("--label", `${k}=${v}`);
    await this.ok([...args, name], `create network ${name}`);
  }

  async removeNetwork(name: string): Promise<void> {
    await this.exec(["network", "rm", name], { timeoutMs: 30_000 });
  }

  run(spec: RunSpec): ChildProcess {
    return spawn(this.docker, dockerRunArgs(spec, "attached"), { env: this.env, stdio: "inherit" });
  }

  attachedCommand(spec: RunSpec) {
    return { file: this.docker, args: dockerRunArgs(spec, "attached"), env: this.env };
  }

  runCapture(spec: RunSpec, timeoutMs = 120_000) {
    return this.exec(dockerRunArgs(spec, "capture"), { timeoutMs });
  }

  async startDetached(spec: RunSpec): Promise<void> {
    await this.ok(dockerRunArgs(spec, "detached"), `start ${spec.name}`);
  }

  async containerIp(name: string, network: string): Promise<string | null> {
    const r = await this.exec([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      name,
    ]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  async removeContainer(name: string): Promise<void> {
    await this.exec(["rm", "-f", name], { timeoutMs: 30_000 });
  }

  releaseCommands(container: string, network: string): string[][] {
    return [
      [this.docker, "rm", "-f", container],
      [this.docker, "network", "rm", network],
    ];
  }

  async listOwned(): Promise<OwnedResource[]> {
    const out: OwnedResource[] = [];
    const parse = (line: string) => {
      const [name, labelStr] = line.split("\t");
      const labels: Record<string, string> = {};
      for (const kv of (labelStr ?? "").split(",")) {
        const i = kv.indexOf("=");
        if (i > 0) labels[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return { name: name!, labels };
    };
    const c = await this.exec([
      "ps",
      "-a",
      "--filter",
      `label=${BOX_LABEL}`,
      "--format",
      "{{.Names}}\t{{.Labels}}",
    ]);
    for (const l of c.stdout.split("\n").filter(Boolean))
      out.push({ kind: "container", ...parse(l) });
    const n = await this.exec([
      "network",
      "ls",
      "--filter",
      `label=${BOX_LABEL}`,
      "--format",
      "{{.Name}}\t{{.Labels}}",
    ]);
    for (const l of n.stdout.split("\n").filter(Boolean))
      out.push({ kind: "network", ...parse(l) });
    return out;
  }
}

/** The configured backend. One today; a registry/scheduler can replace this later. */
export function createBackend(prefs: { engine: string; dockerPath?: string }): ContainerBackend {
  if (prefs.engine !== "docker") throw new Error(`unsupported box engine: ${prefs.engine}`);
  return new DockerCliBackend({ dockerPath: prefs.dockerPath });
}
