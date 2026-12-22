import { describe, expect, it } from "vitest";
import { scopedGate, scopedStatusBody } from "./serve.ts";

const scope = (caps: string[]) =>
  ({ pid: "1111", caps, exp: Math.floor(Date.now() / 1000) + 60 }) as never;
const bound = async (kw: string) => kw === "1111" || kw === "bound0000001";

describe("scopedGate: interactive tokens may inspect only their bound agent", () => {
  it("allows status for the bound agent and the version probe, never /api/ls", async () => {
    const send = scope(["tail", "size", "send", "resize"]);
    expect(await scopedGate(send, "GET", "/api/status/bound0000001", bound)).toBeNull();
    expect(await scopedGate(send, "GET", "/api/status/1111", bound)).toBeNull();
    expect(await scopedGate(send, "GET", "/api/version", bound)).toBeNull();
    // Another agent: 403. The fleet listing stays forbidden.
    expect((await scopedGate(send, "GET", "/api/status/other0000002", bound))?.status).toBe(403);
    expect((await scopedGate(send, "GET", "/api/ls", bound))?.status).toBe(403);
    expect((await scopedGate(send, "GET", "/api/ls/subscribe", bound))?.status).toBe(403);
  });

  it("keeps a view-only token out of status and version", async () => {
    const view = scope(["tail", "size"]);
    expect((await scopedGate(view, "GET", "/api/status/bound0000001", bound))?.status).toBe(403);
    expect((await scopedGate(view, "GET", "/api/version", bound))?.status).toBe(403);
    // Existing grants are unchanged.
    expect(await scopedGate(view, "GET", "/api/tail/1111", bound)).toBeNull();
  });
});

describe("scopedStatusBody: the status handler rechecks the bound pid", () => {
  const scope = { pid: "1111", canSend: true, caps: ["send"] } as never;
  it("marks a bound record's status as scoped", () => {
    expect(scopedStatusBody(scope, { pid: 1111 }, { pid: 1111, state: "idle" })).toEqual({
      pid: 1111,
      state: "idle",
      alive: true,
      scoped: true,
    });
  });
  it("refuses a record that is not the bound pid (keyword re-resolved to another agent)", () => {
    expect(scopedStatusBody(scope, { pid: 2222 }, { pid: 2222 })).toBeNull();
  });
  it("omits note, log paths and questions from a scoped answer (allowlist)", () => {
    const snap = {
      pid: 1111,
      agent_id: "bound0000001",
      cli: "codex",
      cwd: "/repo/alpha",
      started_at: 1700000000000,
      state: "idle",
      note: "private note",
      log_file: "/x/alpha.log",
      logPath: "/x/alpha.log",
      question: "Proceed?",
      pendingQuestion: "Proceed?",
      activity: "editing",
    };
    const body = scopedStatusBody(scope, { pid: 1111 }, snap)!;
    expect(body).toEqual({
      pid: 1111,
      agent_id: "bound0000001",
      cli: "codex",
      cwd: "/repo/alpha",
      started_at: 1700000000000,
      state: "idle",
      alive: true,
      scoped: true,
    });
    for (const k of ["note", "logPath", "log_file", "question", "pendingQuestion", "activity"])
      expect(body).not.toHaveProperty(k);
  });
  it("leaves master-token status untouched (no scoped field)", () => {
    expect(scopedStatusBody(undefined, { pid: 2222 }, { pid: 2222 })).toEqual({ pid: 2222 });
  });
});
