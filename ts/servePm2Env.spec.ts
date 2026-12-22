import { describe, expect, it, vi } from "vitest";

// `pm2 start` gives the new daemon the env of the command that runs it, so a
// reinstall from a shell without the daemon's settings (`ay share edit`, `ay
// share rm`) used to drop them: a member's AY_NAME, its env room, its ICE and
// TURN settings. pm2StartEnv carries the old entry's over. Synthetic values only.

async function load() {
  if (!globalThis.Bun) vi.stubGlobal("Bun", { which: () => null });
  return import("./serve.ts");
}

const prior = {
  AY_NAME: "beta",
  AGENT_YES_ICE_PUBLIC_IPS: "192.0.2.10",
  CF_TURN_KEY_ID: "turn-key",
  AY_ROOM_URL: "webrtc://r000000000000:e1.x@s.example.com",
  AY_JOIN_SECRET: "j1.synthetic",
  AY_ROOM: "room-link",
  HOME: "/home/old", // not ay's: never carried
  AGENT_YES_PID: "1111", // one agent's, never the daemon's
};

describe("pm2StartEnv", () => {
  it("carries the old entry's ay settings over a shell that lacks them", async () => {
    const { pm2StartEnv } = await load();
    const env = pm2StartEnv({ PATH: "/bin", HOME: "/home/new" }, prior, [
      "--webrtc",
      "--port",
      "7432",
    ]);
    expect(env).toMatchObject({
      PATH: "/bin",
      HOME: "/home/new",
      AY_NAME: "beta",
      AGENT_YES_ICE_PUBLIC_IPS: "192.0.2.10",
      CF_TURN_KEY_ID: "turn-key",
    });
    // room credentials belong to one env-room join, not to every daemon
    expect(env.AY_JOIN_SECRET).toBeUndefined();
    expect(env.AY_ROOM).toBeUndefined();
    expect(env.AY_ROOM_URL).toBeUndefined();
    expect(env.AGENT_YES_PID).toBeUndefined();
  });

  it("a member reading its room from its env keeps AY_ROOM / AY_ROOM_URL / AY_JOIN_SECRET", async () => {
    const { pm2StartEnv } = await load();
    const env = pm2StartEnv({}, prior, ["--webrtc", "--join"]);
    expect(env).toMatchObject({
      AY_JOIN_SECRET: "j1.synthetic",
      AY_ROOM: "room-link",
      AY_ROOM_URL: prior.AY_ROOM_URL,
    });
    // a member with its link on the args needs none of them
    const linked = pm2StartEnv({}, prior, [
      "--webrtc",
      "https://agent-yes.com/w/#r:e1.x:j1.y",
      "--join",
    ]);
    expect(linked.AY_JOIN_SECRET).toBeUndefined();
    expect(linked.AY_ROOM_URL).toBeUndefined();
  });

  it("this shell's values win, and an empty one removes the setting", async () => {
    const { pm2StartEnv } = await load();
    const env = pm2StartEnv({ AY_NAME: "gamma", AGENT_YES_ICE_PUBLIC_IPS: "" }, prior, [
      "--webrtc",
    ]);
    expect(env.AY_NAME).toBe("gamma");
    expect("AGENT_YES_ICE_PUBLIC_IPS" in env).toBe(false);
  });

  it("leaves out ay's per-agent and per-command names from this shell", async () => {
    const { pm2StartEnv } = await load();
    const live = {
      PATH: "/bin",
      AGENT_YES_PID: "1111",
      AY_TERM_TOKEN: "term-token",
      AY_JOIN_SECRET: "j1.shell",
      AY_NAME: "beta",
    };
    const env = pm2StartEnv(live, {}, ["--webrtc", "--port", "7432"]);
    expect(env).toEqual({ PATH: "/bin", AY_NAME: "beta" });
    // an env-room member needs its join secret, still not AGENT_YES_PID
    const member = pm2StartEnv(live, {}, ["--webrtc", "--join"]);
    expect(member.AY_JOIN_SECRET).toBe("j1.shell");
    expect(member.AGENT_YES_PID).toBeUndefined();
  });
});
