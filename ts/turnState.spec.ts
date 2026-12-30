import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import {
  idleStretchSince,
  parseTurnState,
  readTurnState,
  TURN_SETTLE_MS,
  turnSaysIdle,
  turnStateFile,
} from "./turnState.ts";

describe("parseTurnState", () => {
  it("reads what the wrapper writes", () => {
    expect(
      parseTurnState(
        '{"agent_id":"a1","state":"working","since":2000,"idle_start":1000,"idle_end":2000}',
      ),
    ).toEqual({ agentId: "a1", idle: false, since: 2000, idleStart: 1000, idleEnd: 2000 });
    expect(
      parseTurnState(
        '{"agent_id":null,"state":"idle","since":5,"idle_start":null,"idle_end":null}',
      ),
    ).toEqual({ agentId: null, idle: true, since: 5, idleStart: null, idleEnd: null });
  });

  it("rejects anything else", () => {
    for (const raw of [
      "",
      "{",
      "null",
      "7",
      '{"state":"idle"}',
      '{"state":"busy","since":1}',
      '{"state":"idle","since":-1}',
      '{"state":"idle","since":"1"}',
    ]) {
      expect(parseTurnState(raw)).toBeNull();
    }
  });
});

describe("turnSaysIdle", () => {
  const now = 100_000;
  const idle = {
    agentId: null,
    idle: true,
    since: now - TURN_SETTLE_MS,
    idleStart: null,
    idleEnd: null,
  };

  it("needs a settled end of turn and a quiet log", () => {
    expect(turnSaysIdle(idle, now - TURN_SETTLE_MS, now)).toBe(true);
    expect(turnSaysIdle(idle, null, now)).toBe(true);
    expect(turnSaysIdle(idle, now - 10, now)).toBe(false);
    expect(turnSaysIdle({ ...idle, since: now - 10 }, now - 5_000, now)).toBe(false);
    expect(turnSaysIdle({ ...idle, idle: false }, now - 5_000, now)).toBe(false);
    expect(turnSaysIdle(null, now - 5_000, now)).toBe(false);
  });
});

describe("idleStretchSince", () => {
  const t = { agentId: null, idle: false, since: 0, idleStart: 1_000, idleEnd: 3_000 };

  it("counts a finished idle stretch that began after the wait", () => {
    expect(idleStretchSince(t, 1_000)).toBe(true);
    expect(idleStretchSince(t, 1_001)).toBe(false);
    expect(idleStretchSince({ ...t, idleEnd: 1_100 }, 0)).toBe(false);
    expect(idleStretchSince({ ...t, idleStart: null }, 0)).toBe(false);
    expect(idleStretchSince(null, 0)).toBe(false);
  });
});

describe("readTurnState", () => {
  let home: string;
  const prev = process.env.AGENT_YES_HOME;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "ay-turn-test-"));
    process.env.AGENT_YES_HOME = home;
  });

  afterEach(async () => {
    if (prev === undefined) delete process.env.AGENT_YES_HOME;
    else process.env.AGENT_YES_HOME = prev;
    await rm(home, { recursive: true, force: true });
  });

  async function put(body: string): Promise<void> {
    const file = turnStateFile(1111);
    expect(file).toBe(path.join(home, "activity", "1111.turn"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }

  it("returns null without a marker or with a broken one", async () => {
    expect(await readTurnState({ pid: 1111, started_at: 0 })).toBeNull();
    await put("{");
    expect(await readTurnState({ pid: 1111, started_at: 0 })).toBeNull();
  });

  it("keeps only this agent's marker", async () => {
    await put('{"agent_id":"a1","state":"idle","since":500}');
    expect(await readTurnState({ pid: 1111, agent_id: "a1", started_at: 900 })).not.toBeNull();
    expect(await readTurnState({ pid: 1111, agent_id: "b2", started_at: 0 })).toBeNull();
    // No id on the record: the marker must not predate it.
    expect(await readTurnState({ pid: 1111, started_at: 400 })).not.toBeNull();
    expect(await readTurnState({ pid: 1111, started_at: 600 })).toBeNull();
  });
});
