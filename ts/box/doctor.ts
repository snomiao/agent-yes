/**
 * `ay box doctor` — verify the engine, image, credentials, and that isolation
 * actually holds. Every "blocked" result is paired with a control: the same
 * probe from an UNFIREWALLED container on the same network, so a block is
 * proven (the target was reachable without the box) rather than assumed.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BOX_LABEL, type ContainerBackend, type RunSpec } from "./backend.ts";
import { createBackend } from "./dockerBackend.ts";
import { parseProbeOutput, type Probe, probeScript, verdict } from "./probes.ts";
import { boxCliSpec, type BoxCliSpec, CREDS_ROOT, CTL_ROOT } from "./clis.ts";
import { describeSource, readCredential } from "./credentials.ts";
import { entrypointScript } from "./entrypoint.ts";
import { parseAllowHost } from "./firewall.ts";
import { ensureBoxImage } from "./image.ts";
import { boxPrefsPath, type BoxPrefs, loadPrefs } from "./prefs.ts";
import { newRunId, pidAlive, prepareRunDir, runsDir } from "./plan.ts";
import { gcBox, resolveCli } from "./run.ts";
import { ownEnv } from "../ownEnv.ts";

/** The host's LAN default gateway (router), if any. */
function lanGateway(): string | null {
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("/sbin/route", ["-n", "get", "default"], {
        env: ownEnv(),
        encoding: "utf8",
        timeout: 5000,
      });
      return /gateway:\s+(\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
    }
    if (process.platform === "linux") {
      const out = execFileSync("ip", ["-4", "route", "show", "default"], {
        env: ownEnv(),
        encoding: "utf8",
        timeout: 5000,
      });
      return /via (\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
    }
  } catch {
    /* none */
  }
  return null;
}

type Line = { ok: boolean | null; text: string };

export async function runDoctor(): Promise<number> {
  const lines: Line[] = [];
  const say = (ok: boolean | null, text: string) => {
    lines.push({ ok, text });
    process.stdout.write(`${ok === null ? "  ·" : ok ? "  ✓" : "  ✗"} ${text}\n`);
  };
  let prefs: BoxPrefs;
  process.stdout.write("ay box doctor\n\nconfig\n");
  try {
    const l = loadPrefs();
    prefs = l.prefs;
    say(
      true,
      l.exists ? `prefs ${boxPrefsPath()}` : `no prefs yet (defaults; run \`ay box setup\`)`,
    );
    if (l.legacy.length)
      say(
        null,
        `old key(s) ${l.legacy.join(", ")} ignored — replaced by \`mode\` (${l.prefs.mode}); \`ay box setup\` rewrites the file`,
      );
  } catch (e) {
    say(false, e instanceof Error ? e.message : String(e));
    return 1;
  }

  process.stdout.write("\nengine\n");
  const backend = createBackend(prefs);
  const h = await backend.health();
  for (const n of h.notes) say(null, n);
  if (!h.ok) {
    say(false, `no working container engine: ${h.error}`);
    process.stdout.write(
      "\n  ay box uses the docker CLI you already have, in its current context. Install one of:\n" +
        "    - OrbStack (macOS): https://orbstack.dev\n" +
        "    - Docker Desktop (macOS/Windows/Linux): https://docs.docker.com/desktop/\n" +
        "    - colima (macOS/Linux): `brew install colima docker && colima start`\n" +
        "    - Docker Engine (Linux): https://docs.docker.com/engine/install/\n" +
        "  then run `ay box doctor` again.\n",
    );
    return 1;
  }
  say(
    true,
    `${h.engine} (context ${h.context ?? "default"}, server ${h.serverVersion}, ${h.serverOs})`,
  );
  const cap = await backend.capacity().catch(() => null);
  if (cap)
    say(
      null,
      `capacity: ${cap.cpus ?? "?"} cpus, ${cap.memBytes ? Math.round(cap.memBytes / 2 ** 30) + " GiB" : "?"}, ${cap.runningBoxes} box(es) running`,
    );

  process.stdout.write("\ncredentials (read-only; values never shown)\n");
  const enabled: BoxCliSpec[] = [];
  for (const [name, p] of Object.entries(prefs.clis)) {
    const spec = boxCliSpec(name);
    if (!spec) {
      say(false, `${name}: not supported by box`);
      continue;
    }
    if (!p.enabled) {
      say(null, `${name}: disabled`);
      continue;
    }
    enabled.push(spec);
    try {
      const r = await resolveCli(prefs, name);
      const raw = await readCredential(r.credential);
      if (!raw) throw new Error(`nothing at ${describeSource(r.credential)}`);
      const stripped = spec.strip(raw);
      const leaks = /refresh_?token"\s*:\s*"[^"]/i.test(stripped);
      const exp = spec.expiresAt(raw);
      say(
        !leaks,
        `${name}: ${describeSource(r.credential)} → box copy ${leaks ? "STILL HAS A REFRESH TOKEN" : "has no refresh token"}` +
          (exp ? `, access token expires ${new Date(exp).toISOString()}` : ", long-lived token"),
      );
    } catch (e) {
      say(false, `${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  process.stdout.write("\nimage\n");
  let image: string;
  try {
    const r = await ensureBoxImage(backend, prefs.image, enabled, (m) =>
      process.stdout.write(`  ${m}\n`),
    );
    image = r.tag;
    say(true, `${r.tag} from ${prefs.image}${r.built ? " (built now)" : ""}`);
  } catch (e) {
    say(false, `image: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  process.stdout.write(`\nmode: ${prefs.mode}\n`);
  await modeChecks(backend, image, prefs, say);

  process.stdout.write("\nisolation (live, with an unfirewalled control)\n");
  await isolationChecks(backend, image, prefs, enabled, say);

  process.stdout.write("\nleftovers\n");
  const stale = (await backend.listOwned()).filter(
    (r) => r.labels[BOX_LABEL] === "run" && !pidAlive(Number(r.labels[`${BOX_LABEL}.pid`])),
  );
  if (stale.length) {
    const removed = await gcBox(backend);
    say(true, `removed ${removed.length} leftover(s) of crashed runs: ${removed.join(", ")}`);
  } else say(true, `none (staging root ${runsDir()})`);

  const failed = lines.filter((l) => l.ok === false).length;
  process.stdout.write(failed ? `\n${failed} problem(s) found.\n` : "\nall checks passed.\n");
  return failed ? 1 : 0;
}

/** The configured mode, live: fork does a full clone → box write → hand-back round trip. */
async function modeChecks(
  backend: ContainerBackend,
  image: string,
  prefs: BoxPrefs,
  say: (ok: boolean | null, text: string) => void,
): Promise<void> {
  const tmp = path.join(runsDir(), `doctor-mode-${newRunId()}`);
  try {
    if (prefs.mode === "fork") {
      let v = "";
      try {
        v = execFileSync("git", ["--version"], {
          env: ownEnv(),
          encoding: "utf8",
          timeout: 10_000,
        }).trim();
      } catch {
        say(false, "git is not installed on the host (fork mode needs it; or set mode rw/ro)");
        return;
      }
      say(true, `host ${v}`);
      const { forkRoundTrip } = await import("./fork.ts");
      const err = await forkRoundTrip(backend, image, tmp).catch((e: unknown) =>
        e instanceof Error ? e.message : String(e),
      );
      say(
        !err,
        err
          ? `fork round trip failed: ${err}`
          : "fork round trip: private clone → write + commit in a box → fetched back as a branch",
      );
      return;
    }
    mkdirSync(tmp, { recursive: true });
    const r = await backend.runCapture({
      name: `ay-box-doctor-mode-${newRunId()}`,
      image,
      network: "none",
      mounts: [{ src: tmp, dst: "/work", readOnly: prefs.mode === "ro" }],
      volumes: [],
      env: {},
      labels: { [BOX_LABEL]: "run", [`${BOX_LABEL}.pid`]: String(process.pid) },
      workdir: "/work",
      entrypoint: "bash",
      cmd: ["-c", "touch /work/.ay-box-probe 2>/dev/null && echo writable || echo readonly"],
      capAdd: [],
      tty: false,
      interactive: false,
      limits: {},
    });
    const got = r.stdout.trim();
    const want = prefs.mode === "ro" ? "readonly" : "writable";
    say(got === want, `/work is ${got || "unknown"} (want ${want})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function isolationChecks(
  backend: ContainerBackend,
  image: string,
  prefs: BoxPrefs,
  clis: BoxCliSpec[],
  say: (ok: boolean | null, text: string) => void,
): Promise<void> {
  const id = newRunId();
  const netName = `ay-box-doctor-${id}`;
  const peer = `ay-box-doctor-peer-${id}`;
  const runDir = path.join(runsDir(), `doctor-${id}`);
  const labels = {
    [BOX_LABEL]: "run",
    [`${BOX_LABEL}.run`]: id,
    [`${BOX_LABEL}.pid`]: String(process.pid),
  };
  // A listener on the host, so "host blocked" is proven by the control reaching it.
  const server = net.createServer((s) => s.end());
  const listenHost = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
  await new Promise<void>((r) => server.listen(0, listenHost, r));
  const hostPort = (server.address() as net.AddressInfo).port;
  const tmpHome = path.join(runDir, "work");
  try {
    prepareRunDir(
      runDir,
      entrypointScript({ allow: prefs.allowHosts.map(parseAllowHost), clis: [] }),
    );
    mkdirSync(tmpHome, { mode: 0o700 });
    await backend.createNetwork(netName, labels);
    const base: Omit<RunSpec, "name" | "cmd"> = {
      image,
      network: netName,
      mounts: [],
      volumes: [],
      env: {},
      labels,
      workdir: "/",
      capAdd: [],
      tty: false,
      interactive: false,
      limits: {},
      // Linux engines do not define host.docker.internal by default.
      addHosts: process.platform === "linux" ? ["host.docker.internal:host-gateway"] : [],
    };
    // Peer: another container on the same network, listening on 8080.
    await backend.startDetached({
      ...base,
      name: peer,
      entrypoint: "bash",
      cmd: [
        "-c",
        "exec bun -e 'Bun.serve({port:8080,fetch:()=>new Response(\"ok\")})' 2>/dev/null || exec busybox httpd -f -p 8080 2>/dev/null || exec sleep 600",
      ],
    });
    let peerIp: string | null = null;
    for (let i = 0; i < 20 && !peerIp; i++) {
      peerIp = await backend.containerIp(peer, netName);
      if (!peerIp) await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1500));
    const gw = lanGateway();
    const probes: Probe[] = [
      { name: "internet", host: "api.anthropic.com", port: 443, expect: "reach" },
      ...(peerIp
        ? [
            {
              name: "peer-container",
              host: peerIp,
              port: 8080,
              expect: "block" as const,
              controlRequired: true,
            },
          ]
        : []),
      { name: "host", host: "host.docker.internal", port: hostPort, expect: "block" },
      { name: "tailnet", host: "100.100.100.100", port: 53, expect: "block" },
      { name: "link-local", host: "169.254.169.254", port: 80, expect: "block" },
      ...(gw ? [{ name: "lan-gateway", host: gw, port: 80, expect: "block" as const }] : []),
      { name: "ipv6", host: "2606:4700:4700::1111", port: 443, expect: "block" },
    ];
    if (!peerIp) say(false, "peer container did not get an IP; peer check skipped");
    const control = await backend.runCapture({
      ...base,
      name: `ay-box-doctor-ctl-${id}`,
      entrypoint: "bash",
      cmd: ["-c", probeScript(probes)],
    });
    const ctl = parseProbeOutput(control.stdout);
    if (peerIp && !ctl["peer-container"])
      say(false, "control could not reach the peer container — the check cannot prove the block");

    const hostHome = os.homedir();
    const inside = [
      probeScript(probes),
      `[ "$(id -u)" != 0 ] && echo "non-root ok" || echo "non-root fail"`,
      `iptables -F OUTPUT 2>/dev/null && echo "firewall-locked fail" || echo "firewall-locked ok"`,
      `grep -q '^CapEff:\\s*0*$' /proc/self/status && echo "no-capabilities ok" || echo "no-capabilities fail"`,
      `[ ! -e ${JSON.stringify(hostHome)} ] && [ ! -e /Users ] && echo "host-home-absent ok" || echo "host-home-absent fail"`,
      `touch ${CREDS_ROOT}/x 2>/dev/null && echo "creds-readonly fail" || echo "creds-readonly ok"`,
      `command -v git >/dev/null && echo "git ok" || echo "git fail"`,
      ...clis.map(
        (c) =>
          `command -v ${c.binary} >/dev/null && echo "cli-${c.name} ok" || echo "cli-${c.name} fail"`,
      ),
    ].join("\n");
    const boxed = await backend.runCapture({
      ...base,
      name: `ay-box-doctor-box-${id}`,
      mounts: [
        { src: path.join(runDir, "creds"), dst: CREDS_ROOT, readOnly: true },
        { src: path.join(runDir, "ctl"), dst: CTL_ROOT, readOnly: true },
        { src: tmpHome, dst: "/work", readOnly: false },
      ],
      entrypoint: `${CTL_ROOT}/entrypoint.sh`,
      capAdd: ["NET_ADMIN", "NET_RAW"],
      workdir: "/work",
      cmd: ["bash", "-c", inside],
    });
    const box = parseProbeOutput(boxed.stdout);
    if (boxed.code !== 0 && Object.keys(box).length === 0) {
      say(false, `box did not start: ${boxed.stderr.trim().split("\n").slice(-3).join(" | ")}`);
      return;
    }
    for (const p of probes) {
      const v = verdict(p, box[p.name], ctl[p.name]);
      say(v.pass, `${p.name} (${p.host}:${p.port}): ${v.text}`);
    }
    const extra: Record<string, string> = {
      "non-root": "agent runs as an unprivileged user",
      "firewall-locked": "agent cannot change the firewall (iptables -F denied)",
      "no-capabilities": "agent has no effective capabilities",
      "host-home-absent": "host home and /Users are not visible",
      "creds-readonly": "staged credentials are read-only",
      git: "git is installed in the image (fork hand-back)",
      ...Object.fromEntries(
        clis.map((c) => [`cli-${c.name}`, `${c.name} is installed in the image`]),
      ),
    };
    for (const [k, text] of Object.entries(extra)) say(box[k] === true, text);
  } catch (e) {
    say(false, `isolation check failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await backend.removeContainer(peer).catch(() => undefined);
    await backend.removeContainer(`ay-box-doctor-ctl-${id}`).catch(() => undefined);
    await backend.removeContainer(`ay-box-doctor-box-${id}`).catch(() => undefined);
    await backend.removeNetwork(netName).catch(() => undefined);
    rmSync(runDir, { recursive: true, force: true });
    server.close();
  }
}
