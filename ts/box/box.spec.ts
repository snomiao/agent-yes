import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dockerPathFix, dockerRunArgs, type RunSpec } from "./backend.ts";
import {
  BOX_CLIS,
  boxCliSpec,
  boxedArgs,
  hostUser,
  jwtExpiryMs,
  stripClaudeCredential,
  stripCodexCredential,
} from "./clis.ts";
import { atomicWrite, shouldRefresh, stageCredential } from "./credentials.ts";
import { parseProbeOutput, probeScript, verdict } from "./probes.ts";
import { entrypointScript } from "./entrypoint.ts";
import { BLOCKED_V4, firewallScript, parseAllowHost } from "./firewall.ts";
import { boxDockerfile, boxImageTag, boxUserFromImageUser } from "./image.ts";
import { classifyBoxArgs, ensureShim, shimScript } from "./launch.ts";
import {
  defaultPrefs,
  loadPrefs,
  normalizePrefs,
  parseMount,
  savePrefs,
  setPrefKey,
} from "./prefs.ts";
import {
  planRun,
  repoCacheVolumeName,
  shouldRestartForAuth,
  stateVolumeName,
  stripShimFromPath,
} from "./plan.ts";

const claude = BOX_CLIS.claude!;
const codex = BOX_CLIS.codex!;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "ay-box-spec-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// Synthetic JWT with a known exp; never a real token.
const fakeJwt = (exp: number) =>
  `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;

describe.skipIf(process.platform === "win32")("prefs", () => {
  it("defaults when the file is missing", () => {
    const r = loadPrefs(path.join(tmp, "box.yaml"));
    expect(r.exists).toBe(false);
    expect(r.prefs).toEqual(defaultPrefs());
  });

  it("round-trips through YAML with 0600 perms and no credential values", () => {
    const file = path.join(tmp, "box.yaml");
    const p = normalizePrefs({
      image: "example/img:1",
      clis: {
        claude: {
          enabled: true,
          credential: { kind: "file", path: "/home/alice/.claude/.credentials.json" },
        },
      },
      allowHosts: ["10.1.2.3:5432", "registry.internal"],
      mounts: ["/data/ref:/ref"],
      cacheVolumes: ["npm"],
      limits: { cpus: 2, memory: "4g" },
      mode: "ro",
      pruneOnExit: true,
    });
    savePrefs(p, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const back = loadPrefs(file);
    expect(back.exists).toBe(true);
    expect(back.prefs).toEqual(p);
    expect(back.prefs.limits.cpus).toBe("2");
    expect(back.prefs.clis.codex?.enabled).toBe(true); // default kept
    expect(back.prefs.mode).toBe("ro");
    expect(back.prefs.pruneOnExit).toBe(true);
  });

  it("migrates the old sameFolder key to the fork default", () => {
    const file = path.join(tmp, "box.yaml");
    writeFileSync(file, "sameFolder: worktree\nimage: example/img:1\n");
    const r = loadPrefs(file);
    expect(r.legacy).toEqual(["sameFolder"]);
    expect(r.prefs.mode).toBe("fork");
    expect(r.prefs.image).toBe("example/img:1");
    expect("sameFolder" in r.prefs).toBe(false);
    savePrefs(r.prefs, file);
    expect(readFileSync(file, "utf8")).not.toContain("sameFolder");
    expect(loadPrefs(file).legacy).toEqual([]);
  });

  it("rejects bad values with a readable error", () => {
    expect(() => normalizePrefs({ engine: "lxc" })).toThrow(/engine/);
    expect(() => normalizePrefs({ allowHosts: ["1.2.3.4; rm -rf /"] })).toThrow(/allowHosts/);
    expect(() => normalizePrefs({ cacheVolumes: ["maven"] })).toThrow(/cacheVolumes/);
    expect(() => normalizePrefs({ limits: { memory: "lots" } })).toThrow(/memory/);
    expect(() => normalizePrefs({ mode: "copy" })).toThrow(/mode/);
    expect(() => normalizePrefs({ pruneOnExit: "yes" })).toThrow(/pruneOnExit/);
    expect(() => normalizePrefs({ copyLimitMb: 0 })).toThrow(/copyLimitMb/);
    expect(() => normalizePrefs({ clis: { claude: { credential: { kind: "env" } } } })).toThrow(
      /credential/,
    );
    const file = path.join(tmp, "box.yaml");
    writeFileSync(file, "limits: { pids: -1 }\n");
    expect(() => loadPrefs(file)).toThrow(new RegExp(`${file}.*pids`));
  });

  it("parses mounts and refuses box-reserved targets", () => {
    expect(parseMount("/a/b")).toEqual({ src: "/a/b", dst: "/a/b" });
    expect(parseMount("/a/b:/ref")).toEqual({ src: "/a/b", dst: "/ref" });
    expect(() => parseMount("rel/path")).toThrow();
    expect(() => parseMount("/a:/work")).toThrow(/reserved/);
    expect(() => parseMount("/a:/run/ay-box/creds")).toThrow(/reserved/);
  });

  it("sets dotted keys, splitting list keys on commas", () => {
    let p = setPrefKey(defaultPrefs(), "limits.memory", "8g");
    p = setPrefKey(p, "allowHosts", "10.0.0.5:443, db.internal");
    p = setPrefKey(p, "clis.codex.enabled", "false");
    expect(p.limits.memory).toBe("8g");
    expect(p.allowHosts).toEqual(["10.0.0.5:443", "db.internal"]);
    expect(p.clis.codex?.enabled).toBe(false);
    expect(setPrefKey(p, "mode", "rw").mode).toBe("rw");
    expect(setPrefKey(p, "pruneOnExit", "true").pruneOnExit).toBe(true);
    expect(setPrefKey(p, "copyLimitMb", "512").copyLimitMb).toBe(512);
  });
});

describe.skipIf(process.platform === "win32")("credential stripping", () => {
  it("claude: keeps only the access-token fields of the Claude login", () => {
    const raw = JSON.stringify({
      claudeAiOauth: {
        accessToken: "at-synthetic",
        refreshToken: "rt-synthetic",
        expiresAt: 1_900_000_000_000,
        scopes: ["user:inference"],
        subscriptionType: "pro",
      },
      mcpOAuth: { server: { accessToken: "m", refreshToken: "mrt" } },
    });
    const out = JSON.parse(stripClaudeCredential(raw));
    expect(out).toEqual({
      claudeAiOauth: {
        accessToken: "at-synthetic",
        expiresAt: 1_900_000_000_000,
        scopes: ["user:inference"],
        subscriptionType: "pro",
      },
    });
    expect(JSON.stringify(out)).not.toMatch(/rt-synthetic|mrt|refresh/i);
    expect(claude.expiresAt(raw)).toBe(1_900_000_000_000);
  });

  it("claude: a long-lived token without expiry passes, a missing token throws", () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: "a", scopes: ["user:inference"] } });
    expect(JSON.parse(stripClaudeCredential(raw)).claudeAiOauth.accessToken).toBe("a");
    expect(claude.expiresAt(raw)).toBeUndefined();
    expect(() => stripClaudeCredential("{}")).toThrow(/accessToken/);
    expect(() => stripClaudeCredential("not json")).toThrow(/JSON/);
  });

  it("codex: blanks the refresh token, keeps the rest, pins last_refresh", () => {
    const exp = 1_900_000_000;
    const raw = JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: "i",
        access_token: fakeJwt(exp),
        refresh_token: "rt-synthetic",
        account_id: "acct-1",
      },
      last_refresh: "2020-01-01T00:00:00Z",
    });
    const now = new Date("2026-01-02T03:04:05.000Z");
    const out = JSON.parse(stripCodexCredential(raw, now));
    expect(out.tokens.refresh_token).toBe("");
    expect(out.tokens.access_token).toBe(fakeJwt(exp));
    expect(out.tokens.account_id).toBe("acct-1");
    expect(out.last_refresh).toBe(now.toISOString());
    expect(JSON.stringify(out)).not.toContain("rt-synthetic");
    expect(codex.expiresAt(raw)).toBe(exp * 1000);
  });

  it("codex: API-key logins pass through, empty logins throw", () => {
    const raw = JSON.stringify({ OPENAI_API_KEY: "sk-synthetic", tokens: null });
    expect(JSON.parse(stripCodexCredential(raw)).OPENAI_API_KEY).toBe("sk-synthetic");
    expect(() => stripCodexCredential(JSON.stringify({ tokens: null }))).toThrow(/access_token/);
  });

  it("jwtExpiryMs tolerates junk", () => {
    expect(jwtExpiryMs("nope")).toBeUndefined();
    expect(jwtExpiryMs(42)).toBeUndefined();
    expect(jwtExpiryMs(fakeJwt(10))).toBe(10_000);
  });

  it("stages the stripped copy in a 0700 dir and re-stages atomically", async () => {
    const src = path.join(tmp, "host.json");
    writeFileSync(
      src,
      JSON.stringify({ claudeAiOauth: { accessToken: "a1", refreshToken: "r1" } }),
    );
    const creds = path.join(tmp, "creds");
    await stageCredential(claude, { kind: "file", path: src }, creds);
    const staged = path.join(creds, "claude", ".credentials.json");
    expect(statSync(path.join(creds, "claude")).mode & 0o777).toBe(0o700);
    expect(statSync(staged).mode & 0o777).toBe(0o600);
    expect(readFileSync(staged, "utf8")).not.toContain("r1");
    const before = readFileSync(src, "utf8");
    writeFileSync(
      src,
      JSON.stringify({ claudeAiOauth: { accessToken: "a2", refreshToken: "r2" } }),
    );
    await stageCredential(claude, { kind: "file", path: src }, creds);
    expect(JSON.parse(readFileSync(staged, "utf8")).claudeAiOauth.accessToken).toBe("a2");
    expect(before).toContain("r1"); // host file is only read
  });

  it("atomicWrite leaves no temp files behind", () => {
    atomicWrite(tmp, "f", "x");
    atomicWrite(tmp, "f", "y");
    expect(readFileSync(path.join(tmp, "f"), "utf8")).toBe("y");
    expect(readdirSync(tmp)).toEqual(["f"]);
  });

  it("refreshes on the host only near expiry and not too often", () => {
    const now = 1_000_000;
    expect(shouldRefresh(undefined, now, 600_000, 0, 300_000)).toBe(false);
    expect(shouldRefresh(now + 3_600_000, now, 600_000, 0, 300_000)).toBe(false);
    expect(shouldRefresh(now + 60_000, now, 600_000, 0, 300_000)).toBe(true);
    expect(shouldRefresh(now + 60_000, now, 600_000, now - 1000, 300_000)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("host credential locations", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("claude: Keychain first on macOS, the file elsewhere; honours CLAUDE_CONFIG_DIR", () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    expect(claude.hostCredentialCandidates("darwin", "/home/alice", "alice")).toEqual([
      { kind: "keychain", service: "Claude Code-credentials", account: "alice" },
      { kind: "file", path: "/home/alice/.claude/.credentials.json" },
    ]);
    expect(claude.hostCredentialCandidates("linux", "/home/alice", "alice")).toEqual([
      { kind: "file", path: "/home/alice/.claude/.credentials.json" },
    ]);
    process.env.CLAUDE_CONFIG_DIR = "/cfg/claude";
    expect(claude.hostCredentialCandidates("linux", "/home/alice", "alice")).toEqual([
      { kind: "file", path: "/cfg/claude/.credentials.json" },
    ]);
  });

  it("codex: auth.json under CODEX_HOME or ~/.codex", () => {
    delete process.env.CODEX_HOME;
    expect(codex.hostCredentialCandidates("linux", "/home/alice", "alice")).toEqual([
      { kind: "file", path: "/home/alice/.codex/auth.json" },
    ]);
    process.env.CODEX_HOME = "/cfg/codex";
    expect(codex.hostCredentialCandidates("darwin", "/home/alice", "alice")[0]).toEqual({
      kind: "file",
      path: "/cfg/codex/auth.json",
    });
  });

  it("knows only supported CLIs; hostUser is non-empty", () => {
    expect(boxCliSpec("claude")).toBe(claude);
    expect(boxCliSpec("toString")).toBeUndefined();
    expect(boxCliSpec("gemini")).toBeUndefined();
    expect(hostUser().length).toBeGreaterThan(0);
    expect(claude.expiresAt("junk")).toBeUndefined();
    expect(codex.expiresAt("junk")).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("firewall", () => {
  it("parses allow entries and rejects injection", () => {
    expect(parseAllowHost("10.0.0.5")).toEqual({ host: "10.0.0.5" });
    expect(parseAllowHost("10.0.0.0/24:5432")).toEqual({ host: "10.0.0.0/24", port: 5432 });
    expect(parseAllowHost("db.internal:443")).toEqual({ host: "db.internal", port: 443 });
    for (const bad of ["$(id)", "a b", "1.2.3.4/33", "::1", "host:0", "host:70000", "x;y", ""])
      expect(() => parseAllowHost(bad), bad).toThrow();
  });

  it("orders rules: lo, established, DNS, allow, then every private block; v6 dropped", () => {
    const s = firewallScript([{ host: "10.9.9.9", port: 5432 }, { host: "db.internal" }]);
    const idx = (needle: string) => {
      const i = s.indexOf(needle);
      expect(i, needle).toBeGreaterThanOrEqual(0);
      return i;
    };
    const lo = idx("-o lo -j ACCEPT");
    const est = idx("ESTABLISHED,RELATED -j ACCEPT");
    const dns = idx("--dport 53 -j ACCEPT");
    const allowIp = idx("-d 10.9.9.9 -p tcp --dport 5432 -j ACCEPT");
    const allowName = idx("getent ahostsv4 db.internal");
    const firstBlock = idx(`-d ${BLOCKED_V4[0]} -j REJECT`);
    expect(lo).toBeLessThan(est);
    expect(est).toBeLessThan(dns);
    expect(dns).toBeLessThan(allowIp);
    expect(allowIp).toBeLessThan(allowName);
    expect(allowName).toBeLessThan(firstBlock);
    for (const net of [
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "169.254.0.0/16",
      "0.0.0.0/8",
      "224.0.0.0/4",
    ])
      idx(`-d ${net} -j REJECT`);
    expect(s).toMatch(/ip6tables -w 5 -P OUTPUT DROP/);
    expect(s).toMatch(/cannot resolve db.internal/);
  });

  it("without exceptions has no ACCEPT besides lo/established/DNS", () => {
    const accepts = firewallScript()
      .split("\n")
      .filter((l) => l.includes("-j ACCEPT"));
    expect(accepts.every((l) => /-o lo|ESTABLISHED|--dport 53/.test(l))).toBe(true);
  });

  it("entrypoint installs the firewall before dropping privileges, with no caps left", () => {
    const s = entrypointScript({ allow: [], clis: [claude] });
    expect(s.startsWith("#!/bin/bash\n")).toBe(true);
    expect(s).toContain("set -euo pipefail");
    expect(s.indexOf("ipt -A OUTPUT")).toBeLessThan(s.indexOf("exec setpriv"));
    expect(s).toMatch(/--inh-caps=-all --bounding-set=-all --no-new-privs/);
    expect(s).toContain(
      "ln -s /run/ay-box/creds/claude/.credentials.json /var/lib/ay-box/state/claude/.credentials.json",
    );
  });
});

describe.skipIf(process.platform === "win32")("arg passthrough", () => {
  it("adds the full-permission flag once and keeps every other arg in order", () => {
    expect(boxedArgs(claude, ["-p", "fix it", "--model", "x"])).toEqual([
      "--dangerously-skip-permissions",
      "-p",
      "fix it",
      "--model",
      "x",
    ]);
    expect(boxedArgs(claude, ["--dangerously-skip-permissions", "--continue"])).toEqual([
      "--dangerously-skip-permissions",
      "--continue",
    ]);
    expect(boxedArgs(codex, ["--yolo", "exec", "hi"])).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
      "exec",
      "hi",
    ]);
  });

  it("leaves prompt text after -- alone, even if it looks like the flag", () => {
    expect(boxedArgs(claude, ["--", "--dangerously-skip-permissions"])).toEqual([
      "--dangerously-skip-permissions",
      "--",
      "--dangerously-skip-permissions",
    ]);
  });

  it("classifies ay box argv", () => {
    expect(classifyBoxArgs([])).toEqual({ kind: "manage" });
    expect(classifyBoxArgs(["doctor"])).toEqual({ kind: "manage" });
    expect(classifyBoxArgs(["--help"])).toEqual({ kind: "manage" });
    expect(classifyBoxArgs(["claude", "-p", "x"])).toEqual({
      kind: "launch",
      cli: "claude",
      ayFlags: [],
      args: ["-p", "x"],
    });
    expect(classifyBoxArgs(["--timeout", "5m", "codex", "exec"])).toEqual({
      kind: "launch",
      cli: "codex",
      ayFlags: ["--timeout", "5m"],
      args: ["exec"],
    });
    // A CLI name inside the prompt after -- does not launch it.
    expect(classifyBoxArgs(["--", "claude"]).kind).toBe("manage");
    expect(classifyBoxArgs(["gemini"]).kind).toBe("error");
  });

  it("writes an executable shim that runs the box exec entry with quoted paths", () => {
    expect(shimScript("/opt/my bun/bun", "/x/it's/box-exec.js", "claude")).toContain(
      `exec '/opt/my bun/bun' '/x/it'\\''s/box-exec.js' run 'claude' "$@"`,
    );
    // An older version takes the first word for the CLI, and must not know it.
    expect(boxCliSpec("run")).toBeUndefined();
    const dir = ensureShim("/usr/bin/bun", "/x/cli.js", "claude", tmp);
    const st = statSync(path.join(dir, "claude"));
    expect(st.mode & 0o111).not.toBe(0);
    expect(stripShimFromPath(`${dir}:/usr/bin:/bin`, dir)).toBe("/usr/bin:/bin");
  });
});

describe.skipIf(process.platform === "win32")("run plan", () => {
  const base = {
    prefs: {
      ...defaultPrefs(),
      mounts: ["/data/ref:/ref"],
      cacheVolumes: ["npm"],
      limits: { memory: "4g" },
    },
    spec: claude,
    args: ["-p", "hi"],
    cwd: "/repo/alpha",
    runId: "abc123",
    image: "agent-yes-box:0000",
    runDir: "/state/box/runs/abc123",
    tty: true,
    hostPid: 1111,
  };

  it("mounts only the folder (rw), staging (ro) and declared extras (ro)", () => {
    const s = planRun({ ...base, platform: "darwin" });
    expect(s.mounts).toEqual([
      { src: "/repo/alpha", dst: "/work", readOnly: false },
      { src: "/state/box/runs/abc123/creds", dst: "/run/ay-box/creds", readOnly: true },
      { src: "/state/box/runs/abc123/ctl", dst: "/run/ay-box/ctl", readOnly: true },
      { src: "/data/ref", dst: "/ref", readOnly: true },
    ]);
    expect(s.network).toBe("ay-box-abc123");
    expect(s.cmd).toEqual(["claude", "--dangerously-skip-permissions", "-p", "hi"]);
    expect(s.env.npm_config_cache).toBe("/var/cache/ay-box/npm");
    expect(s.env.AY_BOX_UID).toBeUndefined(); // macOS engines map ownership themselves
    expect(s.volumes[0]!.name).toBe(stateVolumeName("/repo/alpha"));
    expect(s.workdir).toBe("/work");
  });

  it("fork: mounts the clone at /work, borrowed objects read-only, starts in /work/<rel>", () => {
    const s = planRun({
      ...base,
      platform: "darwin",
      workMounts: [
        { src: "/x/ws/acme/widget/tree/ay-box-20261218-a1b2", dst: "/work", readOnly: false },
        {
          src: "/x/ws/acme/widget/tree/main/.git/objects",
          dst: "/x/ws/acme/widget/tree/main/.git/objects",
          readOnly: true,
        },
      ],
      workdir: "/work/src/sub",
      stateKey: "/x/ws/acme/widget/tree/main/.git",
    });
    expect(s.mounts.slice(0, 2)).toEqual([
      { src: "/x/ws/acme/widget/tree/ay-box-20261218-a1b2", dst: "/work", readOnly: false },
      {
        src: "/x/ws/acme/widget/tree/main/.git/objects",
        dst: "/x/ws/acme/widget/tree/main/.git/objects",
        readOnly: true,
      },
    ]);
    expect(s.mounts.some((m) => m.src.endsWith("/main") || m.src.endsWith("/.git"))).toBe(false);
    expect(s.workdir).toBe("/work/src/sub");
    expect(s.volumes[0]!.name).toBe(stateVolumeName("/x/ws/acme/widget/tree/main/.git"));
  });

  it("ro: the folder is mounted read-only", () => {
    const s = planRun({
      ...base,
      platform: "darwin",
      workMounts: [{ src: "/repo/alpha", dst: "/work", readOnly: true }],
    });
    expect(dockerRunArgs(s, "attached").join(" ")).toContain(
      "type=bind,src=/repo/alpha,dst=/work,readonly",
    );
  });

  it("per-repo package cache, unless a shared cache covers that tool", () => {
    const s = planRun({ ...base, platform: "darwin", stateKey: "/repo/alpha/.git" });
    expect(s.volumes.map((v) => v.name)).toContain(repoCacheVolumeName("/repo/alpha/.git"));
    expect(s.env.npm_config_cache).toBe("/var/cache/ay-box/npm"); // shared npm cache opted in
    expect(s.env.BUN_INSTALL_CACHE_DIR).toBe("/var/cache/ay-box/repo/bun");
    const off = planRun({
      ...base,
      prefs: { ...base.prefs, repoCache: false },
      platform: "darwin",
    });
    expect(off.volumes.map((v) => v.name).some((n) => n.startsWith("ay-box-pkg-"))).toBe(false);
  });

  it("aligns the uid on Linux hosts", () => {
    const s = planRun({ ...base, platform: "linux", uid: 1234, gid: 99 });
    expect(s.env.AY_BOX_UID).toBe("1234");
    expect(s.env.AY_BOX_GID).toBe("99");
  });

  it("docker run args: no privileged flags, caps only NET_ADMIN/NET_RAW, read-only binds", () => {
    const a = dockerRunArgs(planRun({ ...base, platform: "darwin" }) as RunSpec, "attached");
    const joined = a.join(" ");
    expect(joined).not.toMatch(/--privileged|--network host|--pid host|docker\.sock/);
    expect(a.filter((x, i) => a[i - 1] === "--cap-add")).toEqual(["NET_ADMIN", "NET_RAW"]);
    expect(joined).toContain(
      "type=bind,src=/state/box/runs/abc123/creds,dst=/run/ay-box/creds,readonly",
    );
    expect(joined).toContain("type=bind,src=/repo/alpha,dst=/work ");
    expect(joined).toContain("--security-opt no-new-privileges");
    expect(a.slice(-5)).toEqual([
      "agent-yes-box:0000",
      "claude",
      "--dangerously-skip-permissions",
      "-p",
      "hi",
    ]);
    expect(dockerRunArgs(planRun({ ...base, platform: "darwin" }), "detached")).toContain("-d");
  });

  it("restarts once only for start-only CLIs that failed after a host login change", () => {
    expect(shouldRestartForAuth(false, 1, true, 0)).toBe(true);
    expect(shouldRestartForAuth(true, 1, true, 0)).toBe(false); // claude re-reads
    expect(shouldRestartForAuth(false, 0, true, 0)).toBe(false);
    expect(shouldRestartForAuth(false, 1, false, 0)).toBe(false);
    expect(shouldRestartForAuth(false, 143, true, 0)).toBe(false); // signal
    expect(shouldRestartForAuth(false, 1, true, 1)).toBe(false); // once
    expect(codex.rereadsCredential).toBe(false);
  });

  it("state volumes are per repo key, named after the repo", () => {
    expect(stateVolumeName("/repo/alpha")).not.toBe(stateVolumeName("/repo/beta"));
    expect(stateVolumeName("/repo/alpha")).toMatch(/^ay-box-state-alpha-[0-9a-f]{12}$/);
    // A git common dir is named after its repo, not ".git".
    expect(stateVolumeName("/x/acme/widget/.git")).toMatch(/^ay-box-state-widget-[0-9a-f]{12}$/);
  });
});

describe.skipIf(process.platform === "win32")("image", () => {
  it("installs firewall tools and missing CLIs, records the box user", () => {
    const df = boxDockerfile("example/base:1", [codex, claude], "agent");
    expect(df.split("\n")[0]).toBe("FROM example/base:1");
    expect(df).toContain("iptables");
    expect(df.indexOf("command -v claude")).toBeLessThan(df.indexOf("command -v codex"));
    expect(df).toContain("ENV AY_BOX_USER=agent");
    expect(boxDockerfile("b", [], null)).toContain("useradd -m -s /bin/bash aybox");
  });

  it("tags change with the base image id and the Dockerfile", () => {
    const a = boxImageTag("sha256:1", "FROM x");
    expect(a).toMatch(/^agent-yes-box:[0-9a-f]{16}$/);
    expect(boxImageTag("sha256:2", "FROM x")).not.toBe(a);
    expect(boxImageTag("sha256:1", "FROM y")).not.toBe(a);
  });

  it("box user from image USER", () => {
    expect(boxUserFromImageUser("agent")).toBe("agent");
    expect(boxUserFromImageUser("agent:agent")).toBe("agent");
    expect(boxUserFromImageUser("")).toBeNull();
    expect(boxUserFromImageUser("root")).toBeNull();
    expect(boxUserFromImageUser("1000")).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("doctor helpers", () => {
  it("probe script and parser agree", () => {
    const s = probeScript([{ name: "peer", host: "172.20.0.2", port: 8080, expect: "block" }]);
    expect(s).toContain("/dev/tcp/172.20.0.2/8080");
    expect(parseProbeOutput("peer ok\nnoise\nnet fail\n")).toEqual({ peer: true, net: false });
  });

  it("a block counts only when proven by the control where required", () => {
    const peer = {
      name: "peer",
      host: "h",
      port: 1,
      expect: "block" as const,
      controlRequired: true,
    };
    expect(verdict(peer, false, true).pass).toBe(true);
    expect(verdict(peer, false, false).pass).toBe(false);
    expect(verdict(peer, true, true).pass).toBe(false);
    const net = { name: "internet", host: "h", port: 1, expect: "reach" as const };
    expect(verdict(net, true, true).pass).toBe(true);
    expect(verdict(net, false, true).pass).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("docker PATH fix", () => {
  it("appends the dir of a credential helper that is missing from PATH", () => {
    const home = tmp;
    const cfg = path.join(home, ".docker");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ credsStore: "fakestore" }));
    const bin = path.join(home, ".orbstack", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "docker-credential-fakestore"), "", { mode: 0o755 });
    const r = dockerPathFix({ PATH: "/usr/bin" }, home);
    expect(r.path).toBe(`/usr/bin:${bin}`);
    expect(r.note).toMatch(/docker-credential-fakestore/);
    expect(dockerPathFix({ PATH: `/usr/bin:${bin}` }, home).note).toBeUndefined();
  });
});
