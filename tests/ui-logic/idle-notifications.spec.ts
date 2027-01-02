// Targeted unit tests for browser idle notifications in lab/ui/console-logic.js
// and their wiring in lab/ui/index.html. Synthetic data only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  sanitizeNotificationTitle,
  idleNotificationTitle,
  createIdleNotifier,
  idleNotificationPermissionState,
  toggleIdleNotificationPref,
  deliverIdleNotifications,
} from "../../lab/ui/console-logic.js";

const entry = (overrides: Record<string, unknown> = {}) => ({
  _key: "local#1111",
  _src: "local",
  pid: 1111,
  agent_id: "agent-alpha",
  started_at: 1_700_000_000_000,
  cli: "claude",
  cwd: "/ws/private-org/secret-repo/tree/stealth-branch",
  title: "Fix parser edge case",
  status: "active",
  ...overrides,
});

function makeMockNotification(
  initialPermission: "default" | "granted" | "denied",
  requestResult: "default" | "granted" | "denied" = initialPermission,
) {
  const created: Array<{
    title: string;
    options: Record<string, unknown>;
    closed: boolean;
    instance: any;
  }> = [];
  let requestCalls = 0;
  class MockNotification {
    static permission = initialPermission;
    static async requestPermission() {
      requestCalls++;
      MockNotification.permission = requestResult;
      return requestResult;
    }
    title: string;
    options: Record<string, unknown>;
    onclick: (() => void) | null = null;
    closed = false;
    constructor(title: string, options: Record<string, unknown> = {}) {
      this.title = title;
      this.options = options;
      created.push({ title, options, closed: false, instance: this });
    }
    close() {
      this.closed = true;
      const rec = created.find((c) => c.instance === this);
      if (rec) rec.closed = true;
    }
  }
  return {
    MockNotification,
    created,
    get requestCalls() {
      return requestCalls;
    },
  };
}

describe("sanitizeNotificationTitle & idleNotificationTitle", () => {
  it("uses the existing non-transient agent title rather than replacing it with an ID", () => {
    const e = entry({
      title: "Refactor auth middleware",
      prompt: "PRIVATE PROMPT BODY SHOULD NOT APPEAR",
      status_text: "PRIVATE FOOTER TEXT",
    });
    expect(idleNotificationTitle(e)).toBe("Refactor auth middleware");
  });

  it("uses remembered topic title or sanitized note when the live title is transient", () => {
    const transientDone = entry({
      title: "✻ Cogitated for 45s · done 9:15 AM",
      prompt: "PRIVATE PROMPT BODY",
    });
    expect(idleNotificationTitle(transientDone, "Build release artifacts")).toBe(
      "Build release artifacts",
    );

    const transientReply = entry({
      title: "✶ ● Here is the private assistant response text",
      note: "Release checklist",
      prompt: "PRIVATE PROMPT BODY",
    });
    expect(idleNotificationTitle(transientReply)).toBe("Release checklist");
    // Remembered topic title takes precedence over note when live title flickers.
    expect(idleNotificationTitle(transientReply, "Saved topic")).toBe("Saved topic");
  });

  it("rejects multiline dumps, assistant bullets, envelopes, secrets, and prompt/status/question echoes", () => {
    expect(sanitizeNotificationTitle("Line 1\nLine 2")).toBe("");
    expect(sanitizeNotificationTitle("⏺ Private assistant message")).toBe("");
    expect(sanitizeNotificationTitle("• Private bullet reply")).toBe("");
    expect(sanitizeNotificationTitle("<ay-msg from=1111>hello</ay-msg>")).toBe("");
    expect(sanitizeNotificationTitle("debug token=synthetic_secret_value")).toBe("");
    expect(sanitizeNotificationTitle("https://example.invalid/#k=synthetic123")).toBe("");
    expect(sanitizeNotificationTitle("https://example.invalid/?token=synthetic123")).toBe("");
    expect(sanitizeNotificationTitle("Bearer synthetic_bearer_value_12345")).toBe("");
    expect(sanitizeNotificationTitle("key sk-synthetic1234567890abcd")).toBe("");

    // Strips ANSI / control characters and caps overly long titles cleanly.
    expect(sanitizeNotificationTitle("\x1b[32mClean title\x1b[0m\x07")).toBe("Clean title");
    const longTitle = "A".repeat(120);
    const clipped = sanitizeNotificationTitle(longTitle);
    expect(clipped.length).toBe(80);
    expect(clipped.endsWith("…")).toBe(true);

    // Rejects a title that echoes prompt, status_text, or question text.
    const promptEcho = entry({
      title: "Top-secret task prompt body",
      prompt: "Top-secret task prompt body",
    });
    expect(sanitizeNotificationTitle(promptEcho.title as string, promptEcho)).toBe("");

    const statusEcho = entry({
      title: "Working on confidential step",
      status_text: "Working on confidential step",
    });
    expect(sanitizeNotificationTitle(statusEcho.title as string, statusEcho)).toBe("");

    const questionEcho = entry({
      title: "Approve private deploy?",
      question: { text: "Approve private deploy?" },
    });
    expect(sanitizeNotificationTitle(questionEcho.title as string, questionEcho)).toBe("");
  });

  it("never falls back to prompt, session body, or private repo/branch paths when untitled", () => {
    const untitled = entry({
      title: "● Private assistant message line",
      note: "secret=do_not_expose",
      prompt: "Top-secret task prompt body",
      status_text: "Private status output",
      question: { text: "Private question body" },
      pid: 2222,
    });
    // Must not expose secret-repo/stealth-branch from cwd, note, or prompt.
    const fallback = idleNotificationTitle(untitled);
    expect(fallback).toBe("PID 2222");
    expect(fallback).not.toContain("secret-repo");
    expect(fallback).not.toContain("stealth-branch");
    expect(fallback).not.toContain("Top-secret");

    expect(
      idleNotificationTitle({
        agent_id: "agent-beta",
        cwd: "/ws/private-org/secret-repo/tree/stealth-branch",
        prompt: "Top-secret task prompt body",
      }),
    ).toBe("agent-beta");

    expect(
      idleNotificationTitle({
        cwd: "/ws/private-org/secret-repo/tree/stealth-branch",
        prompt: "Top-secret task prompt body",
        status_text: "Private status output",
      }),
    ).toBe("Agent");
  });
});

describe("createIdleNotifier", () => {
  it("suppresses the initial snapshot even when agents start idle", () => {
    const notifier = createIdleNotifier();
    expect(
      notifier.ingestSource("local", [
        entry({ pid: 1001, _key: "local#1001", status: "idle", title: "Already idle" }),
        entry({ pid: 1002, _key: "local#1002", status: "active", title: "Working task" }),
      ]),
    ).toEqual([]);
  });

  it("notifies once on reliable non-idle -> idle with existing title and no session body", () => {
    const notifier = createIdleNotifier();
    const active = entry({
      title: "Implement widget tests",
      prompt: "DO NOT LEAK THIS PROMPT",
      status_text: "DO NOT LEAK THIS FOOTER",
      status: "active",
      last_active_at: 1000,
    });
    expect(notifier.ingestSource("local", [active])).toEqual([]);

    const idle = entry({
      title: "Implement widget tests",
      prompt: "DO NOT LEAK THIS PROMPT",
      status_text: "DO NOT LEAK THIS FOOTER",
      status: "idle",
      last_active_at: 1000,
    });
    const first = notifier.ingestSource("local", [idle]);
    expect(first).toEqual([
      {
        key: "local#1111",
        sourceId: "local",
        pid: 1111,
        title: "Implement widget tests",
        body: "Idle",
        tag: "ay-idle:local#1111",
      },
    ]);
    expect(JSON.stringify(first)).not.toContain("DO NOT LEAK");

    // Repeated idle polls/deltas must not re-notify.
    expect(notifier.ingestSource("local", [idle])).toEqual([]);
    expect(notifier.ingestSource("local", [idle])).toEqual([]);

    // A genuinely new active turn (newer activity timestamp) followed by idle notifies once.
    expect(notifier.ingestSource("local", [{ ...active, last_active_at: 2000 }])).toEqual([]);
    expect(notifier.ingestSource("local", [{ ...idle, last_active_at: 2000 }])).toHaveLength(1);
  });

  it("prevents duplicate notifications when a reconnect or jitter replays an already-notified idle turn", () => {
    const notifier = createIdleNotifier();
    notifier.ingestSource("local", [entry({ status: "active", last_active_at: 1000 })]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 1000 })]),
    ).toHaveLength(1);

    // Disconnect + reconnect that replays active(1000) -> idle(1000) for the same turn.
    notifier.invalidateSource("local");
    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 1000 })]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 1000 })]),
    ).toEqual([]);

    // Full-snapshot rebaseline replay with same or older timestamp also suppresses duplicates.
    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 900 })], {
        rebaseline: true,
      }),
    ).toEqual([]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 1000 })]),
    ).toEqual([]);

    // Once new activity occurs after reconnect (last_active_at: 2500), notifying resumes.
    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 2500 })]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 2500 })]),
    ).toHaveLength(1);
  });

  it("supports running, needs_input, and stuck -> idle transitions, but ignores exited/stopped/unknown", () => {
    const notifier = createIdleNotifier();
    notifier.ingestSource("local", [
      entry({ pid: 1, _key: "local#1", agent_id: "a1", status: "running", title: "Runner" }),
      entry({ pid: 2, _key: "local#2", agent_id: "a2", status: "needs_input", title: "Waiting" }),
      entry({ pid: 3, _key: "local#3", agent_id: "a3", status: "stuck", title: "Recovering" }),
      entry({ pid: 4, _key: "local#4", agent_id: "a4", status: "exited", title: "Exited" }),
      entry({ pid: 5, _key: "local#5", agent_id: "a5", status: "stopped", title: "Stopped" }),
      entry({ pid: 6, _key: "local#6", agent_id: "a6", status: "unknown", title: "Unknown" }),
      entry({ pid: 7, _key: "local#7", agent_id: "a7", status: "", title: "Blank" }),
    ]);

    const events = notifier.ingestSource("local", [
      entry({ pid: 1, _key: "local#1", agent_id: "a1", status: "idle", title: "Runner" }),
      entry({ pid: 2, _key: "local#2", agent_id: "a2", status: "idle", title: "Waiting" }),
      entry({ pid: 3, _key: "local#3", agent_id: "a3", status: "idle", title: "Recovering" }),
      entry({ pid: 4, _key: "local#4", agent_id: "a4", status: "idle", title: "Exited" }),
      entry({ pid: 5, _key: "local#5", agent_id: "a5", status: "idle", title: "Stopped" }),
      entry({ pid: 6, _key: "local#6", agent_id: "a6", status: "idle", title: "Unknown" }),
      entry({ pid: 7, _key: "local#7", agent_id: "a7", status: "idle", title: "Blank" }),
    ]);

    expect(events.map((e) => e.title)).toEqual(["Runner", "Waiting", "Recovering"]);
  });

  it("remembers the prior non-transient title and ignores unsafe OSC renames", () => {
    const notifier = createIdleNotifier();
    notifier.ingestSource("local", [
      entry({ status: "active", title: "Audit console layout", last_active_at: 1000 }),
    ]);
    // Secret-like OSC title must not overwrite the remembered safe title.
    notifier.rememberTitle("local#1111", "token=synthetic_secret_value", "local");
    const events = notifier.ingestSource("local", [
      entry({
        status: "idle",
        title: "● Confidential assistant answer body",
        prompt: "Confidential prompt body",
        last_active_at: 1000,
      }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].title).toBe("Audit console layout");

    // Live safe OSC rename via rememberTitle is preserved.
    notifier.ingestSource("local", [entry({ status: "active", title: "", last_active_at: 2000 })]);
    notifier.rememberTitle("local#1111", "Live OSC topic", "local");
    const second = notifier.ingestSource("local", [
      entry({
        status: "idle",
        title: "✻ Baked for 12s · done 10:01 AM",
        last_active_at: 2000,
      }),
    ]);
    expect(second).toHaveLength(1);
    expect(second[0].title).toBe("Live OSC topic");
  });

  it("suppresses cached, unreliable, and malformed non-array snapshots and re-baselines after them", () => {
    const notifier = createIdleNotifier();
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "active" })], {
        cached: true,
      }),
    ).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "idle" })]),
    ).toEqual([]);

    // Non-array payload (e.g. error JSON) invalidates baseline cleanly.
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "active" })]),
    ).toEqual([]);
    expect(notifier.ingestSource("room-a", { error: "unauthorized" } as any)).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "idle" })]),
    ).toEqual([]);

    // Entry-level status_reliable: false breaks the transition chain.
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "active" })]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [
        entry({ _key: "room-a#1111", status: "active", status_reliable: false }),
      ]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [entry({ _key: "room-a#1111", status: "idle" })]),
    ).toEqual([]);
  });

  it("suppresses false positives across disconnect/reconnect and full-snapshot resyncs", () => {
    const notifier = createIdleNotifier();
    notifier.ingestSource("local", [entry({ status: "active", last_active_at: 1000 })]);

    notifier.invalidateSource("local");
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 1000 })]),
    ).toEqual([]);

    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 2000 })]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 2000 })]),
    ).toHaveLength(1);

    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 3000 })]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 3000 })], {
        rebaseline: true,
      }),
    ).toEqual([]);

    expect(
      notifier.ingestSource("local", [entry({ status: "active", last_active_at: 4000 })]),
    ).toEqual([]);
    notifier.invalidateAll();
    expect(
      notifier.ingestSource("local", [entry({ status: "idle", last_active_at: 4000 })]),
    ).toEqual([]);
  });

  it("isolates sources and guards against newly appeared idle agents and PID reuse", () => {
    const notifier = createIdleNotifier();
    notifier.ingestSource("room-a", [
      entry({ _key: "room-a#10", pid: 10, agent_id: "a10", status: "active", title: "Room A" }),
    ]);
    notifier.ingestSource("room-b", [
      entry({ _key: "room-b#20", pid: 20, agent_id: "b20", status: "active", title: "Room B" }),
    ]);

    notifier.invalidateSource("room-b");
    expect(
      notifier.ingestSource("room-b", [
        entry({ _key: "room-b#20", pid: 20, agent_id: "b20", status: "idle", title: "Room B" }),
      ]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [
        entry({ _key: "room-a#10", pid: 10, agent_id: "a10", status: "idle", title: "Room A" }),
      ]),
    ).toHaveLength(1);

    expect(
      notifier.ingestSource("room-a", [
        entry({ _key: "room-a#10", pid: 10, agent_id: "a10", status: "idle", title: "Room A" }),
        entry({ _key: "room-a#11", pid: 11, agent_id: "a11", status: "idle", title: "New Idle" }),
      ]),
    ).toEqual([]);

    // PID reuse resets prior state and watermark cleanly.
    notifier.ingestSource("room-a", [
      entry({
        _key: "room-a#30",
        pid: 30,
        agent_id: "old-id",
        status: "active",
        title: "Old Job",
        last_active_at: 5000,
      }),
    ]);
    expect(
      notifier.ingestSource("room-a", [
        entry({
          _key: "room-a#30",
          pid: 30,
          agent_id: "new-id",
          status: "idle",
          title: "",
          last_active_at: 5000,
        }),
      ]),
    ).toEqual([]);
    // The new agent instance can still notify when it runs and finishes later.
    expect(
      notifier.ingestSource("room-a", [
        entry({
          _key: "room-a#30",
          pid: 30,
          agent_id: "new-id",
          status: "active",
          title: "New Job",
          last_active_at: 5000,
        }),
      ]),
    ).toEqual([]);
    expect(
      notifier.ingestSource("room-a", [
        entry({
          _key: "room-a#30",
          pid: 30,
          agent_id: "new-id",
          status: "idle",
          title: "New Job",
          last_active_at: 5000,
        }),
      ]),
    ).toHaveLength(1);
  });
});

describe("browser Notification permission handling", () => {
  const sampleEvent = [
    {
      key: "local#1111",
      sourceId: "local",
      pid: 1111,
      title: "Fix parser edge case",
      body: "Idle",
      tag: "ay-idle:local#1111",
    },
  ];

  it("handles unsupported browsers without throwing", async () => {
    expect(idleNotificationPermissionState({ NotificationCtor: null })).toEqual({
      supported: false,
      permission: "unsupported",
      active: false,
    });
    expect(deliverIdleNotifications(sampleEvent, { NotificationCtor: null })).toBe(0);
    expect(await toggleIdleNotificationPref({ NotificationCtor: null })).toEqual({
      supported: false,
      permission: "unsupported",
      pref: false,
      active: false,
    });
  });

  it("respects default and denied permissions without auto-prompting", async () => {
    const def = makeMockNotification("default", "granted");
    expect(
      deliverIdleNotifications(sampleEvent, { NotificationCtor: def.MockNotification, pref: true }),
    ).toBe(0);
    expect(def.requestCalls).toBe(0);
    expect(def.created).toHaveLength(0);

    const denied = makeMockNotification("denied", "granted");
    expect(
      deliverIdleNotifications(sampleEvent, {
        NotificationCtor: denied.MockNotification,
        pref: true,
      }),
    ).toBe(0);
    const res = await toggleIdleNotificationPref({
      NotificationCtor: denied.MockNotification,
      pref: null,
    });
    expect(res).toEqual({ supported: true, permission: "denied", pref: false, active: false });
    expect(denied.requestCalls).toBe(0);
  });

  it("requests permission only on explicit toggle and delivers when granted unless opted out", async () => {
    const mock = makeMockNotification("default", "granted");
    const toggled = await toggleIdleNotificationPref({
      NotificationCtor: mock.MockNotification,
      pref: null,
    });
    expect(mock.requestCalls).toBe(1);
    expect(toggled).toEqual({ supported: true, permission: "granted", pref: true, active: true });

    const selected: string[] = [];
    const sent = deliverIdleNotifications(sampleEvent, {
      NotificationCtor: mock.MockNotification,
      pref: toggled.pref,
      onSelect: (k) => selected.push(k),
    });
    expect(sent).toBe(1);
    expect(mock.created).toHaveLength(1);
    expect(mock.created[0].title).toBe("Fix parser edge case");
    expect(mock.created[0].options).toEqual({ body: "Idle", tag: "ay-idle:local#1111" });

    mock.created[0].instance.onclick?.();
    expect(selected).toEqual(["local#1111"]);
    expect(mock.created[0].closed).toBe(true);

    const muted = await toggleIdleNotificationPref({
      NotificationCtor: mock.MockNotification,
      pref: true,
    });
    expect(muted).toEqual({ supported: true, permission: "granted", pref: false, active: false });
    expect(mock.requestCalls).toBe(1);
    expect(
      deliverIdleNotifications(sampleEvent, {
        NotificationCtor: mock.MockNotification,
        pref: muted.pref,
      }),
    ).toBe(0);
  });

  it("swallows constructor errors safely on restricted browsers", () => {
    class ThrowingNotification {
      static permission = "granted";
      constructor() {
        throw new TypeError("Illegal constructor");
      }
    }
    expect(
      deliverIdleNotifications(sampleEvent, { NotificationCtor: ThrowingNotification, pref: true }),
    ).toBe(0);
  });
});

describe("console index.html notification wiring", () => {
  it("wires pure helpers, no-store GETs, pollSeq dedup, disconnect invalidations, and title update ordering", () => {
    const html = readFileSync(resolve(import.meta.dirname, "../../lab/ui/index.html"), "utf8");
    expect(html).toContain('id="notifybtn"');
    expect(html).toContain('cache: "no-store"');
    expect(html).toContain("s.pollSeq");
    expect(html).toContain("createIdleNotifier");
    expect(html).toContain("deliverIdleNotifications");
    expect(html).toContain("toggleIdleNotificationPref");
    expect(html).toContain("idleNotificationPermissionState");
    expect(html).toContain("_cached: true");
    expect(html).toContain("rebaseline: true");
    expect(html).toContain("idleNotifier.invalidateSource");
    expect(html).toContain("idleNotifier.invalidateAll");
    expect(html).toContain("idleNotifier.removeSource");
    expect(html).not.toMatch(/Notification\.requestPermission\s*\(/);

    // term.onTitleChange must update topicTitles & ent.title BEFORE refreshDocTitle().
    const oscStart = html.indexOf("term.onTitleChange((t) => {");
    expect(oscStart).toBeGreaterThan(-1);
    const oscBlock = html.slice(oscStart, oscStart + 1200);
    const entUpdateIdx = oscBlock.indexOf("ent.title = title;");
    const topicUpdateIdx = oscBlock.indexOf("topicTitles.set(e._key, safe)");
    const refreshIdx = oscBlock.indexOf("refreshDocTitle();");
    expect(topicUpdateIdx).toBeGreaterThan(-1);
    expect(entUpdateIdx).toBeGreaterThan(-1);
    expect(refreshIdx).toBeGreaterThan(topicUpdateIdx);
    expect(refreshIdx).toBeGreaterThan(entUpdateIdx);
  });
});
