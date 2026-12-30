import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hasTerminal } from "./senderTerminal.ts";

const refuse = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};
/** A command started by `ssh box '…'`, a script or a scheduler. */
const nobody = {
  platform: "linux",
  env: {},
  isTerminal: () => false,
  open: refuse("ENXIO") as (path: string) => number,
};

describe("hasTerminal", () => {
  it.each([0, 1, 2])("sees a terminal on stream %i", (stream) => {
    expect(hasTerminal({ ...nobody, isTerminal: (fd) => fd === stream })).toBe(true);
  });

  it("sees the person who piped the text in and captured the output", () => {
    const opened: [string, number][] = [];
    const open = (file: string) => {
      const fd = openSync(devNull, "r");
      opened.push([file, fd]);
      return fd;
    };
    expect(hasTerminal({ ...nobody, open })).toBe(true);
    expect(opened.map(([file]) => file)).toEqual(["/dev/tty"]);
    expect(() => closeSync(opened[0]![1])).toThrow(); // it is closed already
  });

  it.each([
    ["ENXIO", "no controlling terminal"],
    ["EPERM", "a sandbox that forbids the device"],
    ["ENOENT", "a container without the device"],
  ])("sees none on %s: %s", (code) => {
    expect(hasTerminal({ ...nobody, open: refuse(code) })).toBe(false);
  });

  it("on Windows takes only an ssh command for one without a terminal", () => {
    const windows = { ...nobody, platform: "win32" };
    expect(hasTerminal(windows)).toBe(true);
    expect(hasTerminal({ ...windows, env: { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" } })).toBe(
      false,
    );
  });

  it.skipIf(process.platform === "win32")("finds none behind a detached process", async () => {
    const file = path.join(import.meta.dirname, "senderTerminal.ts");
    const child = spawn(
      "bun",
      ["-e", `console.log((await import(${JSON.stringify(file)})).hasTerminal())`],
      { detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    await new Promise((resolve) => child.on("close", resolve));
    expect(out.trim()).toBe("false");
  });
});
