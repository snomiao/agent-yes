// Unit tests for the agent-yes console's pure logic (lab/ui/console-logic.js).
// These cover the behaviour the left panel relies on: default-CLI omission,
// repo/branch identity (incl. the 3-char compact cap), key:value + bare-token
// filtering, age formatting, and the Alt+PageUp/PageDown selection clamp.
import { describe, it, expect } from "vitest";
import {
  agentDir,
  cliLabel,
  repoBranch,
  ident,
  tagsFor,
  gitLabel,
  cpuPct,
  memPct,
  resLabel,
  roomFailHint,
  compareVersions,
  hostVersionMark,
  roomVersionMark,
  age,
  matches,
  nextIndex,
  deviceParts,
  identFields,
  identContext,
  compactIdent,
  fullIdent,
  hasIdent,
  deviceCount,
  forestOrder,
  layeredRows,
  foldSummaries,
  sortEntries,
  SORT_MODES,
  taskLabel,
  badgesFor,
  advanceStdinFlashes,
  focusSummary,
  hashHue,
  selFromBottom,
  parseSel,
  selSegments,
  fitTransform,
  fitFontSize,
  centerOffset,
  docTitle,
  statusGlyph,
  omniScore,
  createInputSender,
  createFrameScheduler,
  createSettledFrameScheduler,
  createAtlasGuard,
  isTransientTitle,
  promptGist,
  rowTitle,
} from "../../lab/ui/console-logic.js";

describe("createAtlasGuard", () => {
  it("tolerates occasional new glyph pages but trips on a burst", () => {
    const calm = createAtlasGuard(4, 1000);
    for (let t = 0; t < 10_000; t += 400) expect(calm(t)).toBe(false);
    const burst = createAtlasGuard(4, 1000);
    expect([0, 10, 20, 30].map(burst)).toEqual([false, false, false, true]);
  });
});

describe("createFrameScheduler", () => {
  it("coalesces a resize storm into at most one callback per frame", () => {
    const frames = new Map<number, () => void>();
    let next = 1;
    let runs = 0;
    const scheduler = createFrameScheduler(
      () => runs++,
      (cb: () => void) => {
        const id = next++;
        frames.set(id, cb);
        return id;
      },
      (id: number) => frames.delete(id),
    );
    for (let i = 0; i < 100; i++) scheduler.schedule();
    expect(frames.size).toBe(1);
    frames.values().next().value!();
    expect(runs).toBe(1);
    scheduler.schedule();
    expect(frames.size).toBe(2); // fired frame remains in this deliberately tiny fake
    [...frames.values()].at(-1)!();
    expect(runs).toBe(2);
  });

  it("cancels pending work on dispose", () => {
    const frames = new Map<number, () => void>();
    let runs = 0;
    const scheduler = createFrameScheduler(
      () => runs++,
      (cb: () => void) => (frames.set(7, cb), 7),
      (id: number) => frames.delete(id),
    );
    scheduler.schedule();
    scheduler.dispose();
    expect(frames.size).toBe(0);
    scheduler.schedule();
    expect(runs).toBe(0);
  });
});

describe("createSettledFrameScheduler", () => {
  it("runs cheap work once per frame and expensive work once after quiet", () => {
    const frames = new Map<number, () => void>();
    const timers = new Map<number, () => void>();
    let nextFrame = 1;
    let nextTimer = 100;
    let cheap = 0;
    let expensive = 0;
    const scheduler = createSettledFrameScheduler(
      () => cheap++,
      () => expensive++,
      120,
      (cb: () => void) => (frames.set(nextFrame, cb), nextFrame++),
      (id: number) => frames.delete(id),
      (cb: () => void) => (timers.set(nextTimer, cb), nextTimer++),
      (id: number) => timers.delete(id),
    );
    for (let i = 0; i < 100; i++) scheduler.schedule();
    expect(frames.size).toBe(1);
    expect(timers.size).toBe(1);
    frames.values().next().value!();
    expect(cheap).toBe(1);
    expect(expensive).toBe(0);
    timers.values().next().value!();
    expect(expensive).toBe(1);
  });

  it("cancels both phases on dispose", () => {
    const frames = new Map<number, () => void>();
    const timers = new Map<number, () => void>();
    const scheduler = createSettledFrameScheduler(
      () => {},
      () => {},
      120,
      (cb: () => void) => (frames.set(1, cb), 1),
      (id: number) => frames.delete(id),
      (cb: () => void) => (timers.set(2, cb), 2),
      (id: number) => timers.delete(id),
    );
    scheduler.schedule();
    scheduler.dispose();
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(0);
  });
});

const agent = (over = {}) => ({
  cli: "claude",
  cwd: "/home/u/ws/snomiao/agent-yes/tree/main",
  title: "",
  prompt: "",
  status: "active",
  pid: 1,
  ...over,
});

describe("cliLabel", () => {
  it("shows the Cloud terminal and its login alias", () => {
    expect(cliLabel(agent({ cli: "codex-cloud", codex_profile: "work" }))).toBe("codex-cloud@work");
  });
  it("omits the default claude CLI", () => {
    expect(cliLabel(agent({ cli: "claude" }))).toBe("");
  });
  it("shows non-default CLIs", () => {
    expect(cliLabel(agent({ cli: "codex" }))).toBe("codex");
    expect(cliLabel(agent({ cli: "grok" }))).toBe("grok");
  });
  it("treats a missing cli as empty", () => {
    expect(cliLabel(agent({ cli: undefined }))).toBe("");
  });
});

describe("repoBranch", () => {
  it("parses owner/repo/branch from a .../tree/<branch> cwd", () => {
    expect(repoBranch(agent())).toEqual({
      owner: "snomiao",
      repo: "agent-yes",
      branch: "main",
      sub: "",
    });
  });
  it("follows the dir the agent works in (workdir) over its spawn cwd", () => {
    const moved = agent({ cwd: "/home/alice", workdir: "/x/acme/widget/tree/feat-a" });
    expect(agentDir(moved)).toBe("/x/acme/widget/tree/feat-a");
    expect(repoBranch(moved)).toEqual({ owner: "acme", repo: "widget", branch: "feat-a", sub: "" });
    expect(agentDir(agent({ cwd: "/home/alice" }))).toBe("/home/alice");
    expect(agentDir(null)).toBe("");
  });
  it("returns null when the cwd doesn't match the layout", () => {
    expect(repoBranch(agent({ cwd: "/tmp/scratch" }))).toBeNull();
    expect(repoBranch(agent({ cwd: "" }))).toBeNull();
  });
  it("surfaces a submodule leaf below the worktree as `sub`", () => {
    // cwd inside a submodule keeps the superproject's owner/repo/branch (git
    // resolves it that way) but exposes the submodule dir so it's distinguishable.
    expect(repoBranch(agent({ cwd: "/x/acme/acme/tree/share/lib/bot" }))).toEqual({
      owner: "acme",
      repo: "acme",
      branch: "share",
      sub: "bot",
    });
  });
  it("parses a Windows backslash cwd (the daemon reports C:\\…\\tree\\branch)", () => {
    // Without normalization the regex never matches a Windows host's cwd, so its
    // agents render as a bare "user@host://" with no repo/branch identity.
    expect(
      repoBranch(agent({ cwd: "C:\\Users\\alice\\ws\\snomiao\\agent-yes\\tree\\main" })),
    ).toEqual({ owner: "snomiao", repo: "agent-yes", branch: "main", sub: "" });
  });
});

describe("ident", () => {
  it("renders repo/branch in full when uncapped", () => {
    expect(ident(agent())).toBe("agent-yes/main");
  });
  it("caps repo and branch to 3 chars in compact mode", () => {
    expect(ident(agent(), true)).toBe("age/mai");
  });
  it("does not pad short names when capping", () => {
    expect(ident(agent({ cwd: "/x/me/ab/tree/cd" }), true)).toBe("ab/cd");
  });
  it("is empty when there's no repo/branch", () => {
    expect(ident(agent({ cwd: "/tmp" }), true)).toBe("");
  });
});

describe("deviceParts", () => {
  it("splits user@host", () => {
    expect(deviceParts("alice@laptop")).toEqual({ user: "alice", host: "laptop" });
  });
  it("treats a bare label as host-only", () => {
    expect(deviceParts("laptop")).toEqual({ user: "", host: "laptop" });
  });
  it("is empty for missing/empty device", () => {
    expect(deviceParts("")).toEqual({ user: "", host: "" });
    expect(deviceParts(undefined)).toEqual({ user: "", host: "" });
  });
});

describe("identFields", () => {
  it("combines device (user/host) and path (owner/repo/branch)", () => {
    expect(identFields(agent({ _host: "alice@laptop" }))).toEqual({
      user: "alice",
      host: "laptop",
      owner: "snomiao",
      repo: "agent-yes",
      branch: "main",
      sub: "",
    });
  });
  it("leaves device empty for a local agent and path empty off-layout", () => {
    expect(identFields(agent({ cwd: "/tmp" }))).toEqual({
      user: "",
      host: "",
      owner: "",
      repo: "",
      branch: "",
      sub: "",
    });
  });
});

describe("compactIdent (omit-if-uniform, separators kept)", () => {
  it("local-only list: path-only (owner/repo/branch), no device prefix", () => {
    const list = [agent(), agent({ cwd: "/x/me/widgets/tree/dev" })];
    const ctx = identContext(list);
    expect(ctx.anyDevice).toBe(false);
    expect(compactIdent(list[0], ctx)).toBe("snomiao/agent-yes/main");
    expect(compactIdent(list[1], ctx)).toBe("me/widgets/dev");
  });
  it("all on one device: device blanked but @ : kept", () => {
    const list = [
      agent({ _host: "alice@laptop" }),
      agent({ _host: "alice@laptop", cwd: "/x/me/widgets/tree/dev" }),
    ];
    const ctx = identContext(list);
    expect(compactIdent(list[0], ctx)).toBe("@:snomiao/agent-yes/main");
    expect(compactIdent(list[1], ctx)).toBe("@:me/widgets/dev");
  });
  it("mixed devices: device shown and capped; uniform user blanked", () => {
    const list = [
      agent({ _host: "alice@laptop" }),
      agent({ _host: "alice@desktop", cwd: "/x/me/widgets/tree/dev" }),
    ];
    const ctx = identContext(list);
    // user "alice" is uniform → blanked; host differs → shown.
    expect(compactIdent(list[0], ctx)).toBe("@laptop:snomiao/agent-yes/main");
    expect(compactIdent(list[1], ctx)).toBe("@desktop:me/widgets/dev");
  });
  it("uniform owner blanked in a local list (separators kept)", () => {
    const list = [agent(), agent({ cwd: "/home/u/ws/snomiao/widgets/tree/dev" })];
    const ctx = identContext(list);
    // same owner snomiao → blanked; repo/branch differ.
    expect(compactIdent(list[0], ctx)).toBe("/agent-yes/main");
    expect(compactIdent(list[1], ctx)).toBe("/widgets/dev");
  });
  it("uniform repo blanked while branch differs (separators preserved)", () => {
    const list = [
      agent({ _host: "a@h1", cwd: "/x/me/repo/tree/main" }),
      agent({ _host: "b@h2", cwd: "/x/me/repo/tree/dev" }),
    ];
    const ctx = identContext(list);
    // owner+repo uniform → blanked; user+host+branch differ.
    expect(compactIdent(list[0], ctx)).toBe("a@h1://main");
    expect(compactIdent(list[1], ctx)).toBe("b@h2://dev");
  });
  it("clips a field longer than the cap, so a long branch name cannot crowd the title", () => {
    const list = [
      agent({ cwd: "/x/me/repo/tree/feature-very-long-branch-name" }),
      agent({ cwd: "/x/me/repo/tree/main" }),
    ];
    const ctx = identContext(list);
    expect(compactIdent(list[0], ctx)).toBe("//feature-very");
    expect(compactIdent(list[1], ctx)).toBe("//main");
    // The legacy 3-char stub is still reachable for callers that ask for it.
    expect(compactIdent(list[0], ctx, 3)).toBe("//fea");
  });
  it("appends a submodule leaf with → when the cwd is nested", () => {
    const list = [
      agent({ cwd: "/x/acme/acme/tree/share/lib/bot" }),
      agent({ cwd: "/x/acme/acme/tree/share/lib/api" }),
    ];
    const ctx = identContext(list);
    // owner/repo/branch uniform → blanked; only the submodule leaf differs.
    expect(compactIdent(list[0], ctx)).toBe("//→bot");
    expect(compactIdent(list[1], ctx)).toBe("//→api");
  });
});

describe("compactIdent (parent-relative omission in a tree)", () => {
  it("omits fields a subagent shares with its tree parent, keeping the submodule delta", () => {
    const parent = agent({ cwd: "/x/acme/acme/tree/share" });
    const list = [
      parent,
      agent({ cwd: "/x/acme/acme/tree/share/lib/bot" }),
      agent({ cwd: "/x/acme/acme/tree/syn" }),
    ];
    const ctx = identContext(list);
    // Same owner/repo/branch as the parent → blanked; only →bot remains.
    expect(compactIdent(list[1], ctx, 3, parent)).toBe("//→bot");
    // owner/repo are uniform across the whole list (so blanked anyway), but the
    // branch differs from the parent → kept, proving the parent rule is per-field.
    expect(compactIdent(list[2], ctx, 3, parent)).toBe("//syn");
  });
  it("hides the identity entirely for a subagent in the very same checkout", () => {
    const parent = agent({ cwd: "/x/acme/acme/tree/share" });
    const child = agent({ cwd: "/x/acme/acme/tree/share" });
    const ctx = identContext([parent, child, agent()]);
    const id = compactIdent(child, ctx, 3, parent);
    expect(id).toBe("//");
    expect(hasIdent(id)).toBe(false);
  });
});

describe("layeredRows parentEntry", () => {
  it("links a subagent row to its superagent's entry, null for roots/headers", () => {
    const root = agent({ pid: 1, wrapper_pid: 1, cwd: "/x/acme/acme/tree/share" });
    const child = agent({
      pid: 2,
      wrapper_pid: 2,
      parent_pid: 1,
      cwd: "/x/acme/acme/tree/share/lib/bot",
    });
    const rows = layeredRows([root, child]);
    const rootRow = rows.find((r) => r.entry?.pid === 1);
    const childRow = rows.find((r) => r.entry?.pid === 2);
    expect(rootRow?.parentEntry).toBeNull();
    expect(childRow?.parentEntry).toBe(root);
  });
});

// Two machines that report the SAME device label — cloned images, container
// fleets, or several daemons on one box. Reproduced live: two codehost peers in
// one room both reported this machine's hostname, their agents merged into one
// PID forest, the layer looked single-membered and was hidden, and the console
// showed two unlabelled sibling rows with nothing saying which box was which.
// Identity is the source; the label is only for reading.
describe("layeredRows peer grouping with duplicate device labels", () => {
  const onEach = () => [
    {
      ...agent({ pid: 100, wrapper_pid: 100 }),
      _room: "r1",
      _src: "r1/peerAAA111",
      _host: "u@box",
    },
    {
      ...agent({ pid: 200, wrapper_pid: 200 }),
      _room: "r1",
      _src: "r1/peerBBB222",
      _host: "u@box",
    },
  ];

  it("keeps two same-labelled machines as separate peer groups", () => {
    const peers = layeredRows(onEach()).filter((r) => r.kind === "peer");
    expect(peers).toHaveLength(2);
    expect(new Set(peers.map((p) => p.src)).size).toBe(2);
  });

  it("disambiguates the shared label so the rows can be told apart", () => {
    const peers = layeredRows(onEach()).filter((r) => r.kind === "peer");
    const labels = peers.map((p) => p.label);
    expect(new Set(labels).size).toBe(2);
    for (const l of labels) expect(l).toContain("u@box");
  });

  it("does not parent one machine's agent under the other's", () => {
    const rows = layeredRows(onEach());
    for (const pid of [100, 200])
      expect(rows.find((r) => r.entry?.pid === pid)?.parentEntry).toBeNull();
  });

  it("leaves a single machine unsuffixed and its peer layer hidden", () => {
    const rows = layeredRows([onEach()[0]]);
    expect(rows.filter((r) => r.kind === "peer")).toHaveLength(0);
    expect(rows.filter((r) => r.kind === "agent")).toHaveLength(1);
  });

  it("still labels two machines that report DIFFERENT hosts, unsuffixed", () => {
    const [a, b] = onEach();
    const peers = layeredRows([a, { ...b, _host: "u@other" }]).filter((r) => r.kind === "peer");
    expect(peers.map((p) => p.label).sort()).toEqual(["u@box", "u@other"]);
  });
});

describe("foldSummaries (collapsed subagent roll-up)", () => {
  // A root with two direct subagents and one grandchild, all in one worktree so
  // parent_pid wiring drives the tree (see forestOrder tests above).
  const tree = () => [
    agent({ pid: 1, wrapper_pid: 1, cwd: "/x/o/r/tree/w", status: "active" }),
    agent({
      pid: 2,
      wrapper_pid: 2,
      parent_pid: 1,
      cwd: "/x/o/r/tree/w/a",
      status: "active",
      last_active_at: 1000,
    }),
    agent({
      pid: 3,
      wrapper_pid: 3,
      parent_pid: 1,
      cwd: "/x/o/r/tree/w/b",
      status: "idle",
      last_active_at: 5000,
    }),
    agent({
      pid: 4,
      wrapper_pid: 4,
      parent_pid: 2,
      cwd: "/x/o/r/tree/w/a/c",
      status: "active",
      last_active_at: 3000,
    }),
  ];

  it("rolls a root's whole subtree into working/total + newest last-active", () => {
    const rows = layeredRows(tree());
    const sum = foldSummaries(rows);
    const root = rows.find((r) => r.entry?.pid === 1).entry;
    expect(sum.get(root)).toEqual({ total: 3, working: 2, lastActive: 5000 });
  });

  it("excludes exited descendants from total, working and last-active", () => {
    const list = tree();
    list[2].status = "exited"; // pid 3 (had the newest last_active_at)
    const rows = layeredRows(list);
    const sum = foldSummaries(rows);
    const root = rows.find((r) => r.entry?.pid === 1).entry;
    expect(sum.get(root)).toEqual({ total: 2, working: 2, lastActive: 3000 });
  });

  it("omits roots with no (alive) subagents", () => {
    const rows = layeredRows([agent({ pid: 1, wrapper_pid: 1 })]);
    expect(foldSummaries(rows).size).toBe(0);
  });
});

describe("fullIdent / hasIdent / deviceCount", () => {
  it("fullIdent is uncapped with device prefix only when present", () => {
    expect(fullIdent(agent({ _host: "alice@laptop" }))).toBe("alice@laptop:snomiao/agent-yes/main");
    expect(fullIdent(agent())).toBe("snomiao/agent-yes/main");
  });
  it("hasIdent is false for separator-only strings", () => {
    expect(hasIdent("@://")).toBe(false);
    expect(hasIdent("@:age/mai")).toBe(true);
    expect(hasIdent("")).toBe(false);
  });
  it("deviceCount counts distinct devices, ignoring local", () => {
    expect(deviceCount([agent(), agent()])).toBe(0);
    expect(
      deviceCount([agent({ _host: "a@h" }), agent({ _host: "a@h" }), agent({ _host: "b@h" })]),
    ).toBe(2);
  });
});

describe("tagsFor", () => {
  it("derives repo + wt tags, and omits the cli tag for default claude", () => {
    const tags = tagsFor(agent());
    expect(tags).toContainEqual(["repo", "snomiao/agent-yes"]);
    expect(tags).toContainEqual(["wt", "main"]);
    expect(tags.find(([k]) => k === "cli")).toBeUndefined();
  });
  it("adds a cli tag only for non-default CLIs, and a host tag for rooms", () => {
    const tags = tagsFor(agent({ cli: "codex", _host: "laptop" }));
    expect(tags).toContainEqual(["cli", "codex"]);
    expect(tags).toContainEqual(["host", "laptop"]);
  });
});

describe("gitLabel", () => {
  it("is empty without git info or for a clean, in-sync repo", () => {
    expect(gitLabel(agent())).toBe("");
    expect(gitLabel(agent({ git: { dirty: false, changed: 0, ahead: 0, behind: 0 } }))).toBe("");
  });
  it("shows ±changed, ↑ahead, ↓behind, omitting the zero parts", () => {
    expect(gitLabel(agent({ git: { dirty: true, changed: 3, ahead: 0, behind: 0 } }))).toBe("±3");
    expect(gitLabel(agent({ git: { dirty: true, changed: 2, ahead: 1, behind: 4 } }))).toBe(
      "±2 ↑1 ↓4",
    );
    expect(gitLabel(agent({ git: { dirty: false, changed: 0, ahead: 5, behind: 0 } }))).toBe("↑5");
  });
  it("splits submodule pin-bumps (⑂) and internal dirt (⊙) out of ±", () => {
    // pin-drift only: no ± (real files) — drift can't masquerade as file changes
    expect(
      gitLabel(
        agent({ git: { dirty: false, changed: 0, pins: 3, subDirty: 0, ahead: 0, behind: 0 } }),
      ),
    ).toBe("⑂3");
    // real files + pins + sub-dirt, in order
    expect(
      gitLabel(
        agent({ git: { dirty: true, changed: 2, pins: 1, subDirty: 4, ahead: 0, behind: 0 } }),
      ),
    ).toBe("±2 ⑂1 ⊙4");
    // zero pins/subDirty (or absent) add nothing
    expect(gitLabel(agent({ git: { dirty: true, changed: 1, pins: 0, subDirty: 0 } }))).toBe("±1");
  });
});

// The row label must say what the agent is ABOUT. The transient status line
// ("Cogitated for 1m 15s · done 9:15 PM") used to win over the spawn prompt for
// every agent without a terminal title, so the list was full of footers.
describe("rowTitle", () => {
  it("prefers title, then note, then the prompt gist, then the status line", () => {
    const base = {
      title: "",
      note: "",
      prompt: "install the antigravity for me in cli",
      status_text: "Cogitated for 1m 15s · done 9:15 PM",
    };
    expect(rowTitle(agent({ ...base, title: "Agy install" }))).toBe("Agy install");
    expect(rowTitle(agent({ ...base, note: "left lane" }))).toBe("left lane");
    expect(rowTitle(agent(base))).toBe("install the antigravity for me in cli");
    expect(rowTitle(agent({ ...base, prompt: "" }))).toBe("Cogitated for 1m 15s · done 9:15 PM");
    expect(rowTitle(agent({ ...base, prompt: "", status_text: "  " }))).toBe("");
  });
  it("demotes a title that is really Claude's status line, keeping it as last resort", () => {
    // Claude Code writes its own spinner / completion stamp / last message into
    // the terminal title; those must not outrank the prompt.
    for (const t of [
      "✻ Cogitated for 1m 15s · done 9:15 PM",
      "✽ Fiddle-faddling… (6m 50s · ↓ 11.8k token )",
      "● Remote Control not started here · another Claude Code on this machine",
    ]) {
      expect(isTransientTitle(t)).toBe(true);
      expect(rowTitle(agent({ title: t, prompt: "do the supervised swap now" }))).toBe(
        "do the supervised swap now",
      );
      expect(rowTitle(agent({ title: t, prompt: "", status_text: "" }))).toBe(t);
      // The topic the page saw a moment ago beats both the prompt and the status.
      expect(rowTitle(agent({ title: t, prompt: "do the swap" }), "✳ Agy install")).toBe(
        "✳ Agy install",
      );
    }
    for (const t of ["✳ Agy install", "Webcode service", "fix the done handler · v2"]) {
      expect(isTransientTitle(t)).toBe(false);
      expect(rowTitle(agent({ title: t, prompt: "ignored" }))).toBe(t);
    }
  });
});

describe("promptGist", () => {
  it("drops the ay-msg envelope a spawned agent's prompt carries", () => {
    const p =
      '<ay-msg 0a1b2c3d from claude alice@box:~/repo/alpha:main#1111 — reply: ay send ab12 "...">\n' +
      "build the thing\n" +
      "</ay-msg 0a1b2c3d>";
    expect(promptGist(p)).toBe("build the thing");
  });
  it("takes the first non-blank line and clips long ones", () => {
    expect(promptGist("\n\n  second para first line\nmore")).toBe("second para first line");
    expect(promptGist("x".repeat(200), 20)).toBe("x".repeat(19) + "…");
    expect(promptGist(null)).toBe("");
  });
});

describe("age", () => {
  const now = 1_000_000_000_000;
  it("returns empty without a start time", () => {
    expect(age(agent({ started_at: 0 }), now)).toBe("");
  });
  it("formats seconds, minutes, and hours", () => {
    expect(age(agent({ started_at: now - 5_000 }), now)).toBe("5s");
    expect(age(agent({ started_at: now - 5 * 60_000 }), now)).toBe("5m");
    expect(age(agent({ started_at: now - 3 * 3_600_000 }), now)).toBe("3h");
  });
  it("switches to days after 48h and weeks after 14d instead of piling up hours", () => {
    expect(age(agent({ started_at: now - 47 * 3_600_000 }), now)).toBe("47h");
    expect(age(agent({ started_at: now - 48 * 3_600_000 }), now)).toBe("2d");
    expect(age(agent({ started_at: now - 13 * 86_400_000 }), now)).toBe("13d");
    expect(age(agent({ started_at: now - 14 * 86_400_000 }), now)).toBe("2w");
    expect(age(agent({ started_at: now - 2196 * 3_600_000 }), now)).toBe("13w"); // was "2196h"
  });
  it("clamps a future start time to 0s instead of going negative", () => {
    expect(age(agent({ started_at: now + 10_000 }), now)).toBe("0s");
  });
  it("prefers last_active_at (last stdout) over started_at when present", () => {
    expect(age(agent({ started_at: now - 3 * 3_600_000, last_active_at: now - 5_000 }), now)).toBe(
      "5s",
    );
  });
  it("falls back to started_at when last_active_at is absent", () => {
    expect(age(agent({ started_at: now - 5 * 60_000, last_active_at: undefined }), now)).toBe("5m");
  });
});

describe("matches", () => {
  it("matches a bare token as a case-insensitive substring", () => {
    expect(matches(agent({ title: "Fix the parser" }), ["parser"])).toBe(true);
    expect(matches(agent({ title: "Fix the parser" }), ["PARSER"])).toBe(true);
    expect(matches(agent(), ["nope"])).toBe(false);
  });
  it("ANDs every token", () => {
    const a = agent({ title: "fix parser bug" });
    expect(matches(a, ["fix", "bug"])).toBe(true);
    expect(matches(a, ["fix", "missing"])).toBe(false);
  });
  it("matches key:value tokens against the mnemonic tags", () => {
    expect(matches(agent(), ["repo:agent-yes"])).toBe(true);
    expect(matches(agent(), ["wt:main"])).toBe(true);
    expect(matches(agent({ cli: "codex" }), ["cli:codex"])).toBe(true);
    expect(matches(agent(), ["repo:nope"])).toBe(false);
    // default claude has no cli tag, so a cli: filter must not match it
    expect(matches(agent({ cli: "claude" }), ["cli:claude"])).toBe(false);
  });
  it("matches a bare token against the device label (user@host) and room", () => {
    const a = agent({ _host: "alice@laptop", _room: "office" });
    expect(matches(a, ["laptop"])).toBe(true);
    expect(matches(a, ["alice"])).toBe(true);
    expect(matches(a, ["office"])).toBe(true);
    expect(matches(agent(), ["laptop"])).toBe(false);
  });
  it("user: matches only the username half of the device label", () => {
    const a = agent({ _host: "alice@laptop" });
    expect(matches(a, ["user:alice"])).toBe(true);
    expect(matches(a, ["user:laptop"])).toBe(false);
    // host-only label ("laptop", no @) has no user part
    expect(matches(agent({ _host: "laptop" }), ["user:laptop"])).toBe(false);
    expect(matches(agent(), ["user:alice"])).toBe(false);
  });
  it("host: still matches the whole device label", () => {
    const a = agent({ _host: "alice@laptop" });
    expect(matches(a, ["host:laptop"])).toBe(true);
    expect(matches(a, ["host:alice"])).toBe(true);
  });
});

describe("nextIndex", () => {
  it("returns -1 for an empty list", () => {
    expect(nextIndex(0, -1, 1)).toBe(-1);
  });
  it("lands on the first row going down / last going up when nothing is selected", () => {
    expect(nextIndex(5, -1, 1)).toBe(0);
    expect(nextIndex(5, -1, -1)).toBe(4);
  });
  it("steps and clamps at both ends", () => {
    expect(nextIndex(5, 2, 1)).toBe(3);
    expect(nextIndex(5, 2, -1)).toBe(1);
    expect(nextIndex(5, 4, 1)).toBe(4); // clamp at bottom, no wrap
    expect(nextIndex(5, 0, -1)).toBe(0); // clamp at top, no wrap
  });
});

describe("forestOrder (agent>subagent tree)", () => {
  const a = (pid: number, over = {}) => ({
    pid,
    wrapper_pid: pid,
    parent_pid: null,
    _host: "h1",
    ...over,
  });

  it("leaves a flat fleet untouched (every row a root, empty branch)", () => {
    const out = forestOrder([a(1), a(2), a(3)]);
    expect(out.map((e) => e.pid)).toEqual([1, 2, 3]);
    expect(out.every((e) => e._branch === "" && e._depth === 0)).toBe(true);
  });

  it("nests children under their parent in DFS order with branch glyphs", () => {
    // root 1 → children 2,3 ; 2 → grandchild 4
    const out = forestOrder([
      a(1),
      a(2, { parent_pid: 1 }),
      a(3, { parent_pid: 1 }),
      a(4, { parent_pid: 2 }),
    ]);
    expect(out.map((e) => e.pid)).toEqual([1, 2, 4, 3]); // DFS: 2's subtree before 3
    const branch = Object.fromEntries(out.map((e) => [e.pid, e._branch]));
    expect(branch[1]).toBe("");
    expect(branch[2]).toBe("├ ");
    expect(branch[4]).toBe("│  └ ");
    expect(branch[3]).toBe("└ ");
  });

  it("scopes linking per host so identical pids on two machines don't cross-link", () => {
    const out = forestOrder([
      a(1, { _host: "h1" }),
      a(2, { _host: "h1", parent_pid: 1 }),
      a(1, { _host: "h2" }), // same pid, different machine
    ]);
    // h2's pid-1 has parent_pid null → its own root, not a child of h1's pid 1.
    const h2root = out.find((e) => e._host === "h2");
    expect(h2root?._depth).toBe(0);
    expect(out.filter((e) => e._depth === 0).length).toBe(2);
  });

  it("does not loop on a parent_pid cycle", () => {
    const out = forestOrder([a(1, { parent_pid: 2 }), a(2, { parent_pid: 1 })]);
    expect(out.length).toBe(2);
  });

  it("snaps a submodule-cwd agent under its superproject agent (no parent_pid)", () => {
    const out = forestOrder([
      a(1, { cwd: "/x/me/repo/tree/main" }),
      a(2, { cwd: "/x/me/repo/tree/main/lib/bot" }),
    ]);
    expect(out.map((e) => e.pid)).toEqual([1, 2]);
    const depth = Object.fromEntries(out.map((e) => [e.pid, e._depth]));
    expect(depth[1]).toBe(0);
    expect(depth[2]).toBe(1);
  });

  it("nests under the closest containing cwd (deepest ancestor wins)", () => {
    const out = forestOrder([
      a(1, { cwd: "/x/me/repo/tree/main" }),
      a(2, { cwd: "/x/me/repo/tree/main/lib" }),
      a(3, { cwd: "/x/me/repo/tree/main/lib/bot" }),
    ]);
    const depth = Object.fromEntries(out.map((e) => [e.pid, e._depth]));
    expect(depth[1]).toBe(0);
    expect(depth[2]).toBe(1);
    expect(depth[3]).toBe(2); // 3 under 2, not directly under 1
  });

  it("does not snap across an unrelated shared prefix (non-worktree)", () => {
    const out = forestOrder([
      a(1, { cwd: "/x/me" }), // not a .../tree/<branch> worktree → repoBranch null
      a(2, { cwd: "/x/me/repo/tree/main" }),
    ]);
    expect(out.filter((e) => e._depth === 0).length).toBe(2);
  });

  it("does not snap a different worktree of the same repo", () => {
    const out = forestOrder([
      a(1, { cwd: "/x/me/repo/tree/main" }),
      a(2, { cwd: "/x/me/repo/tree/main-2/lib/bot" }), // different branch dir, not contained
    ]);
    expect(out.filter((e) => e._depth === 0).length).toBe(2);
  });

  it("lets an explicit parent_pid override the cwd-containment fallback", () => {
    const out = forestOrder([
      a(1, { cwd: "/x/me/repo/tree/main" }),
      a(2, { cwd: "/x/me/repo/tree/main/lib" }),
      a(3, { cwd: "/x/me/repo/tree/main/lib/bot", parent_pid: 1 }), // closest cwd is 2, but spawn parent is 1
    ]);
    const byPid = Object.fromEntries(out.map((e) => [e.pid, e]));
    // 3 sits at depth 1 (directly under 1), not depth 2 (under 2)
    expect(byPid[3]._depth).toBe(1);
  });
});

describe("taskLabel (progress badge)", () => {
  it("formats done/total", () => {
    expect(taskLabel({ tasks: { done: 2, total: 5 } })).toBe("2/5");
    expect(taskLabel({ tasks: { done: 5, total: 5 } })).toBe("5/5");
  });
  it("omits the badge when there is no todo block (never 0/0)", () => {
    expect(taskLabel({})).toBe("");
    expect(taskLabel({ tasks: null })).toBe("");
    expect(taskLabel({ tasks: { done: 0, total: 0 } })).toBe("");
  });
});

describe("badgesFor (status flag chips)", () => {
  it("returns [] when e.badges is missing or empty", () => {
    expect(badgesFor({})).toEqual([]);
    expect(badgesFor({ badges: [] })).toEqual([]);
  });

  it("resolves a known id to its label + title", () => {
    expect(badgesFor({ badges: ["goal-active"] })).toEqual([
      { id: "goal-active", label: "goal", title: "A /goal Stop-hook loop is active on this agent" },
    ]);
  });

  it("resolves session-limit to its label + title", () => {
    expect(badgesFor({ badges: ["session-limit"] })).toEqual([
      {
        id: "session-limit",
        label: "limit",
        title: "Usage session limit hit — waiting for the reset time shown on screen",
      },
    ]);
  });

  it("falls back to the raw id for an unknown badge (never silently dropped)", () => {
    expect(badgesFor({ badges: ["some-future-flag"] })).toEqual([
      { id: "some-future-flag", label: "some-future-flag", title: "some-future-flag" },
    ]);
  });

  it("preserves order and handles multiple badges", () => {
    expect(badgesFor({ badges: ["goal-active", "some-future-flag"] }).map((b) => b.id)).toEqual([
      "goal-active",
      "some-future-flag",
    ]);
  });

  it("renders a dynamic footer counter with the captured text as the label", () => {
    const [chip] = badgesFor({ badges: ["shells:4 shells"] });
    expect(chip.id).toBe("shells:4 shells");
    expect(chip.label).toBe("4 shells");
    expect(chip.title).toContain("4 shells");
  });

  it("keeps the CLI footer's singular wording", () => {
    expect(badgesFor({ badges: ["shells:1 shell"] })[0].label).toBe("1 shell");
    expect(badgesFor({ badges: ["monitors:1 monitor"] })[0].label).toBe("1 monitor");
  });

  it("renders the PR chip and the background-agents counter", () => {
    expect(badgesFor({ badges: ["pr:PR #310"] })[0].label).toBe("PR #310");
    expect(badgesFor({ badges: ["bg-agents:3 agents"] })[0].label).toBe("3 agents");
  });

  it("falls back to the raw value for an unknown dynamic id", () => {
    expect(badgesFor({ badges: ["future:stuff"] })[0]).toEqual({
      id: "future:stuff",
      label: "future:stuff",
      title: "future:stuff",
    });
  });
});

describe("advanceStdinFlashes (stdin pulse detection)", () => {
  it("never flashes an agent seen for the first time (no pulse on initial load)", () => {
    const seen = new Map();
    const fresh = advanceStdinFlashes(
      [
        { _key: "a", last_stdin_at: 1000 },
        { _key: "b", last_stdin_at: 2000 },
      ],
      seen,
    );
    expect(fresh).toEqual([]);
    expect(seen.get("a")).toBe(1000);
    expect(seen.get("b")).toBe(2000);
  });

  it("flashes only the agents whose last_stdin_at advanced since last seen", () => {
    const seen = new Map([
      ["a", 1000],
      ["b", 2000],
    ]);
    const fresh = advanceStdinFlashes(
      [
        { _key: "a", last_stdin_at: 1500 }, // bumped → flash
        { _key: "b", last_stdin_at: 2000 }, // unchanged → no flash
      ],
      seen,
    );
    expect(fresh).toEqual(["a"]);
    expect(seen.get("a")).toBe(1500);
  });

  it("ignores entries without a numeric last_stdin_at, and prunes gone keys", () => {
    const seen = new Map([["gone", 1000]]);
    const fresh = advanceStdinFlashes([{ _key: "x", last_stdin_at: null }, { _key: "y" }], seen);
    expect(fresh).toEqual([]);
    expect(seen.has("gone")).toBe(false); // pruned — not in the new entry list
    expect(seen.has("x")).toBe(false); // null stdin → not tracked
  });
});

describe("focusSummary (peers badge + per-row chips)", () => {
  it("counts distinct viewers and groups counts by agent key", () => {
    const { total, byKey } = focusSummary([
      { key: "room#1", viewer: "h1:aaa" },
      { key: "room#1", viewer: "h1:bbb" },
      { key: "room#2", viewer: "h1:ccc" },
    ]);
    expect(total).toBe(3);
    expect(byKey.get("room#1")).toBe(2);
    expect(byKey.get("room#2")).toBe(1);
  });

  it("dedupes a viewer that somehow appears twice, and skips malformed records", () => {
    const { total, byKey } = focusSummary([
      { key: "k", viewer: "v" },
      { key: "k", viewer: "v" }, // same viewer twice → still 1 distinct
      { viewer: "no-key" },
      { key: "no-viewer" },
      null,
    ]);
    expect(total).toBe(1);
    expect(byKey.get("k")).toBe(2); // per-key count still tallies both records
  });

  it("returns an empty summary for no records (solo case)", () => {
    const { total, byKey } = focusSummary([]);
    expect(total).toBe(0);
    expect(byKey.size).toBe(0);
  });
});

describe("layeredRows (rooms>peers>agents folding)", () => {
  const a = (pid: number, over = {}) => ({
    pid,
    wrapper_pid: pid,
    parent_pid: null,
    _room: "local",
    _host: "",
    _key: "local#" + pid,
    ...over,
  });
  const kinds = (rows: any[]) => rows.map((r) => r.kind);

  it("local fleet (1 room, unlabelled host): no headers, just agent rows", () => {
    const rows = layeredRows([a(1), a(2)]);
    expect(kinds(rows)).toEqual(["agent", "agent"]);
    expect(rows.every((r) => r.branch === "")).toBe(true);
  });

  it("hides the room layer when there is only one room", () => {
    const rows = layeredRows([a(1, { _host: "h1" }), a(2, { _host: "h1" })]);
    expect(rows.find((r) => r.kind === "room")).toBeUndefined();
  });

  it("single room, ≥2 peers: peer headers appear, no room header", () => {
    const rows = layeredRows([a(1, { _host: "alice@laptop" }), a(2, { _host: "alice@server" })]);
    expect(rows.filter((r) => r.kind === "room").length).toBe(0);
    expect(rows.filter((r) => r.kind === "peer").map((r) => r.label)).toEqual([
      "alice@laptop",
      "alice@server",
    ]);
    // Peer headers are top-level roots (no rail); the agent under each is railed.
    const peerRows = rows.filter((r) => r.kind === "peer");
    expect(peerRows.every((r) => r.branch === "")).toBe(true);
    expect(rows.find((r) => r.kind === "agent" && r.entry.pid === 1)!.branch).toBe("└ ");
  });

  it("≥2 rooms: room headers appear (top-level roots), agents railed beneath", () => {
    const rows = layeredRows([
      a(1, { _room: "roomA", _host: "" }),
      a(2, { _room: "roomB", _host: "" }),
    ]);
    const rooms = rows.filter((r) => r.kind === "room");
    expect(rooms.map((r) => r.label)).toEqual(["roomA", "roomB"]);
    expect(rooms.every((r) => r.branch === "")).toBe(true);
    // each room's single agent nests one rail deeper
    expect(rows.find((r) => r.kind === "agent" && r.entry.pid === 1)!.branch).toBe("└ ");
  });

  it("nests subagents under their parent within a peer, below the peer header", () => {
    // one room, two peers (so peer headers show); peer h1 has a subagent tree
    const rows = layeredRows([
      a(1, { _host: "h1" }),
      a(2, { _host: "h1", parent_pid: 1 }),
      a(9, { _host: "h2" }),
    ]);
    // h1 header, then agent 1, then its child 2 (deeper), then h2 header + agent 9
    const seq = rows.map((r) => (r.kind === "agent" ? "a" + r.entry.pid : r.kind));
    expect(seq).toEqual(["peer", "a1", "a2", "peer", "a9"]);
    const child = rows.find((r) => r.kind === "agent" && r.entry.pid === 2)!;
    // child is indented one rail deeper than its parent agent
    const parent = rows.find((r) => r.kind === "agent" && r.entry.pid === 1)!;
    expect(child.branch.length).toBeGreaterThan(parent.branch.length);
  });
});

// ---------------------------------------------------------------------------
// multi-viewer presence + shared-canvas geometry
// ---------------------------------------------------------------------------

describe("hashHue", () => {
  it("is stable and in [0,360)", () => {
    expect(hashHue("ab12")).toBe(hashHue("ab12"));
    const h = hashHue("ab12");
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(360);
  });
});

describe("selFromBottom", () => {
  it("encodes a selection as lines-from-bottom (length-1 - y)", () => {
    // buffer length 60 (last line index 59); selection rows 5..7
    const s = { start: { x: 2, y: 5 }, end: { x: 10, y: 7 } };
    expect(selFromBottom(s, 60)).toBe("54,2-52,10");
  });
  it("returns null when there is no selection", () => {
    expect(selFromBottom(undefined, 60)).toBeNull();
    expect(selFromBottom(null, 60)).toBeNull();
    expect(selFromBottom({ start: { x: 0, y: 0 } } as any, 60)).toBeNull();
  });
});

describe("parseSel", () => {
  it("parses fromBottom endpoints", () => {
    expect(parseSel("54,2-52,10")).toEqual({ fa: 54, ca: 2, fb: 52, cb: 10 });
  });
  it("rejects malformed input", () => {
    expect(parseSel("undefined,x-y,z")).toBeNull();
    expect(parseSel("")).toBeNull();
    expect(parseSel(null as any)).toBeNull();
  });
});

describe("selSegments", () => {
  // round-trip: a selection at buffer rows 5..7 (cols 2..10) of a length-60 buffer
  const sel = parseSel(selFromBottom({ start: { x: 2, y: 5 }, end: { x: 10, y: 7 } }, 60)!)!;

  it("maps to the SAME viewport rows across different buffer lengths (the core fix)", () => {
    // viewer A: buffer 60, top of viewport at line 6
    const a = selSegments(sel, 59, 6, 54, 80, 80).map((s) => ({ vr: s.row - 6, a: s.a, b: s.b }));
    // viewer B: buffer 100, scrolled to bottom (viewportY 46)
    const b = selSegments(sel, 99, 46, 54, 80, 80).map((s) => ({ vr: s.row - 46, a: s.a, b: s.b }));
    expect(a).toEqual(b);
  });

  it("emits proper per-row spans when fully visible", () => {
    // unscrolled: rows 5,6,7 visible at viewport rows 5,6,7
    const segs = selSegments(sel, 59, 0, 54, 80, 80).map((s) => ({ row: s.row, a: s.a, b: s.b }));
    expect(segs).toEqual([
      { row: 5, a: 2, b: 80 }, // top: c0 → edge
      { row: 6, a: 0, b: 80 }, // middle: full width
      { row: 7, a: 0, b: 10 }, // bottom: 0 → c1
    ]);
  });

  it("clips rows scrolled out of the viewport", () => {
    // viewport [vy=10 .. 10+5) shows nothing of a selection at buffer rows 5..7
    expect(selSegments(sel, 59, 10, 5, 80, 80)).toEqual([]);
  });

  it("falls back to proportional columns when the peer width differs", () => {
    const s1 = parseSel("0,10-0,20")!; // single bottom line, cols 10..20 in an 80-wide peer
    const seg = selSegments(s1, 0, 0, 24, 80, 160)[0]; // we are 160 wide
    expect(seg).toEqual({ row: 0, a: 20, b: 40 }); // 10/80*160=20, 20/80*160=40
  });

  // The row-edge sentinel is OUR right edge (myCols), already in our coordinate
  // space — only the peer's own columns (cA/cB) go through the peer→us mapping.
  it("ends a multi-row selection at OUR right edge when the peer is NARROWER", () => {
    // peer 80 wide, we are 160. Two rows: top starts at peer col 70, bottom ends at 5.
    const s = parseSel("1,70-0,5")!; // myLast 10 → top row 9, bottom row 10
    expect(selSegments(s, 10, 0, 24, 80, 160)).toEqual([
      { row: 9, a: 140, b: 160 }, // top: 70/80*160=140 → our edge (160), NOT 320
      { row: 10, a: 0, b: 10 }, // bottom: 0 → 5/80*160=10
    ]);
  });

  it("keeps middle rows FULL width when the peer is WIDER", () => {
    // peer 160 wide, we are 80. Three rows: top from peer col 100, bottom to col 20.
    const s = parseSel("2,100-0,20")!; // myLast 10 → rows 8,9,10
    expect(selSegments(s, 10, 0, 24, 160, 80)).toEqual([
      { row: 8, a: 50, b: 80 }, // top: 100/160*80=50 → our edge (80)
      { row: 9, a: 0, b: 80 }, // middle: full width of OUR 80 cols, not 40
      { row: 10, a: 0, b: 10 }, // bottom: 0 → 20/160*80=10
    ]);
  });

  it("returns [] for null", () => {
    expect(selSegments(null, 59, 0, 54, 80, 80)).toEqual([]);
  });
});

describe("fitTransform", () => {
  it("is 'none' near 1 (driver / single viewer — absorbs fit rounding)", () => {
    expect(fitTransform(800, 480, 800, 480)).toBe("none");
    expect(fitTransform(800, 480, 810, 490)).toBe("none"); // slack within band
  });
  it("scales down a larger grid to fit (letterbox watcher)", () => {
    expect(fitTransform(1600, 480, 800, 480)).toBe("scale(0.5000)");
  });
  it("scales up a smaller grid", () => {
    expect(fitTransform(400, 240, 800, 480)).toBe("scale(2.0000)");
  });
  it("guards bad dimensions", () => {
    expect(fitTransform(0, 480, 800, 480)).toBe("none");
    expect(fitTransform(800, 480, 0, 480)).toBe("none");
  });
});

describe("fitFontSize (letterbox by font, not transform — keeps mouse mapping)", () => {
  it("returns null inside the dead band (crisp driver path, no churn)", () => {
    expect(fitFontSize(800, 480, 800, 480, 12)).toBeNull();
    expect(fitFontSize(800, 480, 810, 490, 12)).toBeNull(); // fit rounding slack
  });
  it("shrinks the font for a grid wider than the pane", () => {
    // s = 0.5 → 12px renders the same grid at half the px width
    expect(fitFontSize(1600, 480, 800, 480, 12)).toBe(6);
  });
  it("grows the font for a small grid in a big pane", () => {
    expect(fitFontSize(400, 240, 800, 480, 12)).toBe(24);
  });
  it("clamps to the min/max font bounds", () => {
    expect(fitFontSize(4000, 480, 800, 480, 12)).toBe(6); // s=0.2 → 2.4 → clamped
    expect(fitFontSize(100, 60, 800, 480, 12)).toBe(64); // s=8 → 96 → clamped
  });
  it("guards bad dimensions and fonts", () => {
    expect(fitFontSize(0, 480, 800, 480, 12)).toBeNull();
    expect(fitFontSize(800, 480, 0, 480, 12)).toBeNull();
    expect(fitFontSize(800, 480, 800, 480, 0)).toBeNull();
  });
});

describe("centerOffset (translate-only letterbox centering)", () => {
  it("centers the residual gap on both axes, whole px", () => {
    expect(centerOffset(790, 470, 800, 480)).toEqual({ dx: 5, dy: 5 });
  });
  it("never goes negative when the grid overflows", () => {
    expect(centerOffset(900, 500, 800, 480)).toEqual({ dx: 0, dy: 0 });
  });
});

describe("statusGlyph", () => {
  it("maps status → glyph", () => {
    expect(statusGlyph("needs_input")).toBe("⌨");
    expect(statusGlyph("stuck")).toBe("⚠");
    expect(statusGlyph("active")).toBe("●");
    expect(statusGlyph("idle")).toBe("○");
    expect(statusGlyph("exited")).toBe("✗");
  });
  it("is empty for unknown/missing status", () => {
    expect(statusGlyph(undefined as any)).toBe("");
    expect(statusGlyph("whatever" as any)).toBe("");
  });
});

describe("docTitle", () => {
  it("suffixes the selected agent's title (no status → no glyph)", () => {
    expect(docTitle("fix the bug")).toBe("fix the bug - agent-yes");
  });
  it("prefixes the status glyph when given", () => {
    expect(docTitle("fix the bug", "active")).toBe("● fix the bug - agent-yes");
    expect(docTitle("fix the bug", "idle")).toBe("○ fix the bug - agent-yes");
    expect(docTitle("fix the bug", "exited")).toBe("✗ fix the bug - agent-yes");
  });
  it("trims whitespace", () => {
    expect(docTitle("  build  ", "active")).toBe("● build - agent-yes");
  });
  it("falls back to the bare console title when empty (regardless of status)", () => {
    expect(docTitle("", "active")).toBe("agent-yes · console");
    expect(docTitle("   ")).toBe("agent-yes · console");
    expect(docTitle(null as any)).toBe("agent-yes · console");
    expect(docTitle(undefined as any)).toBe("agent-yes · console");
  });
});

describe("omniScore", () => {
  const e = (over: any) => ({ title: "", cwd: "", prompt: "", ...over });
  it("ranks title hits above cwd/prompt hits", () => {
    expect(omniScore(e({ title: "fix login" }), "fix")).toBeGreaterThan(
      omniScore(e({ cwd: "/x/fix" }), "fix"),
    );
    expect(omniScore(e({ cwd: "/x/fix" }), "fix")).toBeGreaterThan(
      omniScore(e({ prompt: "fix it" }), "fix"),
    );
  });
  it("exact > startsWith > includes for titles", () => {
    expect(omniScore(e({ title: "deploy" }), "deploy")).toBe(100);
    expect(omniScore(e({ title: "deploy the app" }), "deploy")).toBe(80);
    expect(omniScore(e({ title: "please deploy" }), "deploy")).toBe(60);
  });
  it("is case-insensitive and trims the query", () => {
    expect(omniScore(e({ title: "Deploy" }), "  DEPLOY  ")).toBe(100);
  });
  it("returns 0 for no hit or empty query", () => {
    expect(omniScore(e({ title: "abc" }), "xyz")).toBe(0);
    expect(omniScore(e({ title: "abc" }), "")).toBe(0);
    expect(omniScore(e({ title: "abc" }), "   ")).toBe(0);
  });
});

describe("sortEntries", () => {
  const a = (over = {}) => agent({ started_at: 1000, ...over });
  const keys = (arr, k = "_k") => arr.map((e) => e[k]);

  it("SORT_MODES is the documented cycle", () => {
    expect(SORT_MODES).toEqual(["state", "active", "stdin", "created", "identity"]);
  });

  it("returns a new array and does not mutate the input", () => {
    const input = [a({ _k: "x" }), a({ _k: "y" })];
    const out = sortEntries(input, "created");
    expect(out).not.toBe(input);
    expect(keys(input)).toEqual(["x", "y"]); // original order untouched
  });

  it("state mode: attention-first state order (needs_input < stuck < active < idle < stopped)", () => {
    const list = [
      a({ _k: "idle", status: "idle" }),
      a({ _k: "stopped", status: "stopped" }),
      a({ _k: "needs", status: "needs_input" }),
      a({ _k: "active", status: "active" }),
      a({ _k: "stuck", status: "stuck" }),
    ];
    expect(keys(sortEntries(list, "state"))).toEqual([
      "needs",
      "stuck",
      "active",
      "idle",
      "stopped",
    ]);
  });

  it("state mode: within the same state, a busier git tree ranks higher", () => {
    const list = [
      a({ _k: "clean", status: "active", git: { changed: 0 } }),
      a({ _k: "dirty", status: "active", git: { changed: 3, dirty: true } }),
      a({ _k: "ahead", status: "active", git: { ahead: 1 } }),
    ];
    expect(keys(sortEntries(list, "state"))).toEqual(["dirty", "ahead", "clean"]);
  });

  it("state is the default mode", () => {
    const list = [a({ _k: "idle", status: "idle" }), a({ _k: "needs", status: "needs_input" })];
    expect(keys(sortEntries(list))).toEqual(["needs", "idle"]);
  });

  it("created mode: newest started_at first", () => {
    const list = [
      a({ _k: "old", started_at: 100 }),
      a({ _k: "new", started_at: 900 }),
      a({ _k: "mid", started_at: 500 }),
    ];
    expect(keys(sortEntries(list, "created"))).toEqual(["new", "mid", "old"]);
  });

  it("active mode: most recently active (last_active_at) first", () => {
    const list = [
      a({ _k: "old", started_at: 900, last_active_at: 100 }),
      a({ _k: "fresh", started_at: 100, last_active_at: 900 }),
      a({ _k: "mid", started_at: 500, last_active_at: 500 }),
    ];
    expect(keys(sortEntries(list, "active"))).toEqual(["fresh", "mid", "old"]);
  });

  it("active mode: falls back to started_at when last_active_at is absent", () => {
    const list = [a({ _k: "old", started_at: 100 }), a({ _k: "new", started_at: 900 })];
    expect(keys(sortEntries(list, "active"))).toEqual(["new", "old"]);
  });

  it("stdin mode: most recently fed (last_stdin_at) first, never-fed sort last", () => {
    const list = [
      a({ _k: "old", started_at: 900, last_stdin_at: 100 }),
      a({ _k: "never", started_at: 800 }), // no last_stdin_at → sorts last
      a({ _k: "fresh", started_at: 100, last_stdin_at: 900 }),
      a({ _k: "mid", started_at: 500, last_stdin_at: 500 }),
    ];
    expect(keys(sortEntries(list, "stdin"))).toEqual(["fresh", "mid", "old", "never"]);
  });

  it("stdin mode: ties (same/absent last_stdin_at) fall back to newest started_at", () => {
    const list = [
      a({ _k: "olderNoStdin", started_at: 100 }),
      a({ _k: "newerNoStdin", started_at: 900 }),
    ];
    expect(keys(sortEntries(list, "stdin"))).toEqual(["newerNoStdin", "olderNoStdin"]);
  });

  it("identity mode: alphabetical by full identity (user@host:owner/repo/branch)", () => {
    const list = [
      a({ _k: "zed", cwd: "/x/zoe/repo/tree/main" }),
      a({ _k: "amy", cwd: "/x/amy/repo/tree/main" }),
    ];
    expect(keys(sortEntries(list, "identity"))).toEqual(["amy", "zed"]);
  });
});

// Regression cover for the reported "typing fast transposes characters" bug on
// agent-yes.com: `which is also the r` arriving as ` which il sao sthe r`.
// Nothing was lost, only reordered — the signature of concurrent writes, not
// dropped input. The model below is the whole bug in miniature: a transport
// whose per-request latency varies, which is true of all three the console
// uses.
describe("createInputSender", () => {
  /**
   * A send() whose completion order does NOT match its call order. `delays`
   * supplies the latency of each successive call, so a later call can finish
   * first — exactly what a varying-latency request path does.
   */
  function jitterySend(delays: number[]) {
    const landed: string[] = [];
    let i = 0;
    const send = (msg: string) => {
      const wait = delays[i++] ?? 0;
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          landed.push(msg); // "landed" = reached the agent's FIFO
          resolve();
        }, wait),
      );
    };
    return { send, landed };
  }

  /**
   * Wait for an outcome, not for a duration. These tests deliberately give
   * send() real latency, and serialized latency ADDS UP — a fixed sleep long
   * enough on an idle laptop is a coin flip on a loaded CI runner, which is
   * how ordering tests turn into flaky tests.
   */
  async function waitFor(cond: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for: ${label}`);
  }

  it("delivers in order even when the first request is slower than the second", async () => {
    // Without serialization these two overlap and the fast one wins the race —
    // the transposition users actually saw.
    const { send, landed } = jitterySend([20, 0]);
    const input = createInputSender(send);
    input.push("a");
    input.push("b");
    await waitFor(() => landed.length === 2, "both keystrokes to land");
    expect(landed.join("")).toBe("ab");
  });

  it("preserves the exact character order of a fast burst", async () => {
    const typed = "which is also the r".split("");
    // Descending latencies: every request would overtake the one before it.
    const { send, landed } = jitterySend(typed.map((_, i) => typed.length - i));
    const input = createInputSender(send);
    for (const ch of typed) input.push(ch);
    // Coalescing means fewer sends than keystrokes, so wait on the CONTENT
    // having fully arrived rather than on a send count.
    await waitFor(() => landed.join("").length === typed.length, "the whole burst to land");
    expect(landed.join("")).toBe(typed.join(""));
  });

  it("coalesces the keystrokes that pile up behind an in-flight request into one payload", async () => {
    const sent: string[] = [];
    let release: (() => void) | null = null;
    const input = createInputSender((msg: string) => {
      sent.push(msg);
      // Hold the FIRST request open so the rest of the burst queues behind it.
      return sent.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
    });

    input.push("h");
    for (const ch of "ello") input.push(ch);
    expect(sent).toEqual(["h"]); // still only one request in flight
    expect(input.pending()).toBe(4);

    release!();
    await waitFor(() => input.pending() === 0, "the queued burst to flush");
    // Four keystrokes, one follow-up request — fewer round trips than the
    // per-keystroke version it replaces, not more.
    expect(sent).toEqual(["h", "ello"]);
    expect(input.pending()).toBe(0);
  });

  it("keeps a binary chunk as its own payload without losing its place in the order", async () => {
    const sent: unknown[] = [];
    const mouse = new Uint8Array([0x1b, 0x5b, 0x4d]);
    let release: (() => void) | null = null;
    const input = createInputSender((msg: unknown) => {
      sent.push(msg);
      return sent.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
    });

    input.push("open"); // holds the wire so everything below queues up
    input.push("a");
    input.push("b");
    input.push(mouse);
    input.push("c");
    release!();
    await waitFor(() => sent.length === 4, "every queued chunk to be sent");
    // "ab" coalesced into one payload; the binary chunk passed through
    // untouched rather than being concatenated into text; "c" still after it.
    expect(sent).toEqual(["open", "ab", mouse, "c"]);
  });

  it("a failed send does not wedge the queue — later keystrokes still go out", async () => {
    const sent: string[] = [];
    const input = createInputSender((msg: string) => {
      sent.push(msg);
      return sent.length === 1 ? Promise.reject(new Error("network")) : Promise.resolve();
    });
    input.push("a");
    await waitFor(() => sent.length === 1, "the failing send to be attempted");
    input.push("b");
    await waitFor(() => sent.length === 2, "the next keystroke to go out anyway");
    expect(sent).toEqual(["a", "b"]);
  });
});

describe("cpuPct / memPct / resLabel — the room row's resource chip", () => {
  const host = (o = {}) => ({
    cpus: 10,
    loadavg: [5, 5, 5],
    mem: { total: 1000, free: 500 },
    ...o,
  });

  it("reads loadavg as a share of cores, and does NOT clamp oversubscription", () => {
    expect(cpuPct(host({ loadavg: [5, 0, 0], cpus: 10 }))).toBe(50);
    expect(cpuPct(host({ loadavg: [10, 0, 0], cpus: 10 }))).toBe(100);
    // Load above core count is real oversubscription and is the useful signal.
    expect(cpuPct(host({ loadavg: [32, 0, 0], cpus: 10 }))).toBe(320);
  });

  it("returns null for cpu when the host reported too little to compute it", () => {
    expect(cpuPct(host({ cpus: 0 }))).toBe(null);
    expect(cpuPct(host({ loadavg: [] }))).toBe(null);
    expect(cpuPct(undefined)).toBe(null);
  });

  it("prefers mem.available over mem.free, which otherwise reads as ~99% used", () => {
    // The macOS case that motivated `available`: almost nothing is wholly FREE,
    // but most of it is reclaimable, so `free` alone would cry wolf.
    const macish = { cpus: 1, loadavg: [0, 0, 0], mem: { total: 1000, free: 5, available: 400 } };
    expect(memPct(macish)).toBe(60);
    // Older daemons send no `available` — fall back rather than render nothing.
    expect(memPct({ cpus: 1, loadavg: [0, 0, 0], mem: { total: 1000, free: 400 } })).toBe(60);
  });

  it("returns null for mem when the daemon stubs total to 0", () => {
    expect(memPct(host({ mem: { total: 0, free: 0 } }))).toBe(null);
  });

  it("renders whichever halves are available, and nothing at all when neither is", () => {
    expect(resLabel([host()]).label).toBe("cpu 50% · mem 50%");
    // A daemon with real loadavg but stubbed memory: cpu only, no stray dot.
    expect(resLabel([host({ mem: { total: 0, free: 0 } })]).label).toBe("cpu 50%");
    // Nothing computable at all must render NO chip, not an empty one.
    expect(resLabel([{ cpus: 0, mem: { total: 0 } }]).label).toBe("");
    expect(resLabel([]).label).toBe("");
    expect(resLabel(undefined).label).toBe("");
  });

  it("reports the WORST machine when a room holds several", () => {
    const calm = host({ loadavg: [1, 0, 0], mem: { total: 1000, available: 900 } });
    const busy = host({ loadavg: [9, 0, 0], mem: { total: 1000, available: 200 } });
    expect(resLabel([calm, busy]).label).toBe("cpu 90% · mem 80%");
    expect(resLabel([busy, calm]).label).toBe("cpu 90% · mem 80%"); // order-independent
  });

  it("warns only at real pressure — core saturation or near-exhausted memory", () => {
    expect(resLabel([host()]).warn).toBe(false);
    expect(resLabel([host({ loadavg: [10, 0, 0] })]).warn).toBe(true); // load == cores
    expect(resLabel([host({ mem: { total: 1000, available: 100 } })]).warn).toBe(true); // 90% used
    expect(resLabel([host({ mem: { total: 1000, available: 150 } })]).warn).toBe(false); // 85%
  });

  it("ignores hosts that have not reported yet instead of throwing", () => {
    expect(resLabel([null, undefined, host()]).label).toBe("cpu 50% · mem 50%");
  });
});

// A saved room that never connects must say why on its row, not retry behind
// a bare "offline" dot (a stale share link looked exactly like a slow host).
describe("roomFailHint", () => {
  it("names a stale link, a rotated room, an offline host, and a NAT problem", () => {
    expect(roomFailHint("room rejected: room not open")?.label).toBe("not hosted");
    expect(roomFailHint("room rejected: room not open")?.tip).toMatch(/ay serve status/);
    expect(roomFailHint("room rejected: forbidden")?.label).toBe("link rejected");
    expect(roomFailHint("no host in room")?.label).toBe("host offline");
    expect(roomFailHint("no network path to host (ice checking)")?.tip).toMatch(/--ice-public-ip/);
  });

  it("is null for nothing or an error it cannot explain", () => {
    expect(roomFailHint(null)).toBeNull();
    expect(roomFailHint("")).toBeNull();
    expect(roomFailHint("signaling closed")).toBeNull();
  });
});

// Each share-room machine shows its agent-yes version, and an old one is marked.
describe("host versions", () => {
  it("orders versions like semver and gives null for anything else", () => {
    expect(compareVersions("1.330.0", "1.330.0")).toBe(0);
    expect(compareVersions("1.9.0", "1.330.0")).toBe(-1);
    expect(compareVersions("1.330.0-beta.10", "1.330.0-beta.2")).toBe(1);
    expect(compareVersions("1.330.0-beta.2", "1.330.0")).toBe(-1);
    expect(compareVersions("1.330.0-1", "1.330.0-beta")).toBe(-1);
    expect(compareVersions("1.330.0-beta", "1.330.0-beta.1")).toBe(-1);
    expect(compareVersions("v1.330.1", "1.330.0+build.7")).toBe(1);
    expect(compareVersions("", "1.330.0")).toBeNull();
    expect(compareVersions(undefined, "1.330.0")).toBeNull();
    expect(compareVersions("1.330", "1.330.0")).toBeNull();
  });

  it("marks a host older than the newest in its room, or than this page's build", () => {
    const room = ["1.320.0", "1.330.0"];
    expect(hostVersionMark("1.330.0", room)).toEqual({
      label: "1.330.0",
      old: false,
      tip: "agent-yes 1.330.0",
    });
    const old = hostVersionMark("1.320.0", room)!;
    expect(old).toMatchObject({ label: "1.320.0", old: true });
    expect(old.tip).toMatch(/older than the newest host in this room \(1\.330\.0\)/);
    expect(old.tip).toMatch(/bun add -g agent-yes@latest/);
    const behindPage = hostVersionMark("1.330.0", room, "1.331.0")!;
    expect(behindPage.old).toBe(true);
    expect(behindPage.tip).toMatch(/this console's build \(1\.331\.0\)/);
    // A page that is not newer, or does not know its version, changes nothing.
    expect(hostVersionMark("1.330.0", room, "1.325.0")!.old).toBe(false);
    expect(hostVersionMark("1.330.0", room, "")!.old).toBe(false);
  });

  it("shows nothing for a host whose version is unknown", () => {
    expect(hostVersionMark("", ["1.330.0"])).toBeNull();
    expect(hostVersionMark(undefined)).toBeNull();
  });

  it("sums up a room: its version or range, marked when any machine is old", () => {
    expect(roomVersionMark([{ name: "alpha", ver: "1.330.0" }])).toEqual({
      label: "1.330.0",
      old: false,
      tip: "alpha: agent-yes 1.330.0",
    });
    const mixed = roomVersionMark([
      { name: "alpha", ver: "1.330.0" },
      { name: "beta", ver: "1.320.0" },
      { name: "gamma", ver: "" },
    ])!;
    expect(mixed.label).toBe("1.320.0–1.330.0");
    expect(mixed.old).toBe(true);
    expect(mixed.tip.split("\n")).toHaveLength(2);
    expect(mixed.tip).toMatch(/^alpha: agent-yes 1\.330\.0\nbeta: agent-yes 1\.320\.0 is older/);
    expect(roomVersionMark([{ name: "", ver: "1.330.0" }], "1.331.0")!.tip).toMatch(/^host: /);
    expect(roomVersionMark([{ name: "alpha", ver: "" }])).toBeNull();
    expect(roomVersionMark([])).toBeNull();
    expect(roomVersionMark(null)).toBeNull();
  });
});
