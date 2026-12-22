import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexRestart, RestartKeys, resumeArgs, resumeFooter } from "./codexRestart.ts";

const id = "01912345-6789-7abc-8def-0123456789ab";

describe("local Codex restart", () => {
  it("consumes an exact command across reads and ignores focus reports", () => {
    for (let split = 0; split <= 8; split++) {
      const keys = new RestartKeys();
      expect(keys.feed("\x1b[I")).toBe("\x1b[I");
      expect(keys.feed("/restart".slice(0, split))).toBe("");
      expect(keys.feed("/restart".slice(split))).toBe("");
      expect(keys.feed("\r")).toBeNull();
    }
    expect(new RestartKeys().feed("/rest\x7ftart\r\n")).toBeNull();
  });
  it("passes through text, arguments and pasted commands", () => {
    for (const text of [
      "text /restart\r",
      "/restart now\r",
      "/restart\rmore\r",
      "text\n/restart\n",
      "\x1b[A/restart\r",
      "\x1b[200~text\r/restart\r\x1b[201~\r",
      "\x1b[200~/restart\x1b[201~\r",
    ]) {
      expect(new RestartKeys().feed(text)).toBe(text);
      if (!text.startsWith("\x1b")) continue;
      const keys = new RestartKeys();
      expect([...text].map((ch) => keys.feed(ch)).join("")).toBe(text);
      expect(keys.feed("/restart\r")).toBeNull();
    }
  });
  it("requires the final continuation line with a UUID", () => {
    const line = "To continue this session, run codex resume " + id;
    expect(resumeFooter("ignore\n\x1b[32m" + line + "\x1b[0m\r\n")).toBe(id);
    expect(
      resumeFooter(
        "prior content\x1b[2KDisconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume " +
          id +
          "\r\n",
      ),
    ).toBe(id);
    for (const invalid of [
      "  codex resume " + id,
      "To reconnect, run:\n  codex resume " + id,
      id,
      "echo " + line,
      line + "\nother",
      line.replace(id, "00000000-0000-0000-0000-000000000000"),
    ]) {
      expect(resumeFooter(invalid)).toBeUndefined();
    }
  });
  it("preserves options but drops a previous target and any task", () => {
    expect(
      resumeArgs(
        [
          "--search",
          "--profile",
          "resume",
          "-c",
          "model_provider=example",
          "resume",
          "old",
          "--last",
          "private",
          "--",
          "more",
        ],
        id,
      ),
    ).toEqual(["--search", "--profile", "resume", "-c", "model_provider=example", "resume", id]);
  });
});

describe("private restart journal", () => {
  for (const outcome of ["ready", "failed", "missing"]) {
    it("persists the request before quitting and records " + outcome, () => {
      const root = mkdtempSync(join(tmpdir(), "restart-journal-"));
      try {
        const restart = new CodexRestart(root, root);
        expect(restart.start()).toBe(true);
        expect(restart.start()).toBe(false);
        const dir = join(root, "restart", "codex");
        const files = readdirSync(dir);
        expect(files).toHaveLength(1);
        const file = join(dir, files[0]!);
        if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
        const rows = () =>
          readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        expect(rows()).toEqual([
          { at: expect.any(Number), pid: process.pid, state: "requested", thread: null },
        ]);
        restart.observe("private text and an unrelated UUID " + id + "\n");
        if (outcome !== "missing") {
          restart.observe("To continue this session, run codex res");
          restart.observe("ume " + id + "\r\n");
          expect(restart.prepare(["--model", "example", "original task"])).toEqual([
            "--model",
            "example",
            "resume",
            id,
          ]);
        } else {
          expect(restart.prepare([])).toBeUndefined();
        }
        if (outcome === "ready") {
          restart.observe("re", [/ready/]);
          expect(restart.ready).toBe(false);
          restart.observe("ady", [/ready/]);
          expect(restart.ready).toBe(true);
        } else restart.failed();
        const states =
          outcome === "missing" ? ["requested", "failed"] : ["requested", "resuming", outcome];
        expect(rows()).toEqual(
          states.map((state) => ({
            at: expect.any(Number),
            pid: process.pid,
            state,
            thread: state === "requested" || outcome === "missing" ? null : id,
          })),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
