import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchRuntime, parsedLaunchRuntime } from "./launchRuntime.ts";
import { parseCliArgs } from "./parseCliArgs.ts";

// `ay --version` ends by saying what runs the agents. That is a statement
// about the launch this command line would be, so it has to come out of the
// launch's own parsing, not out of a search for words in the arguments.

const ay = (...args: string[]) => launchRuntime(["bun", "/pkg/dist/agent-yes.js", ...args]);
const cy = (...args: string[]) => launchRuntime(["bun", "/pkg/dist/cy.js", ...args]);

describe("launchRuntime", () => {
  it("is the Rust runner unless told otherwise", () => {
    expect(ay("--version")).toBe("rust");
    expect(ay("-v")).toBe("rust");
    expect(ay("claude", "--version")).toBe("rust");
    expect(ay("--version", "codex", "--", "fix", "it")).toBe("rust");
    expect(cy("--version")).toBe("rust");
  });

  it("is the TypeScript loop with --no-rust before the CLI word", () => {
    expect(ay("--no-rust", "--version")).toBe("ts");
    expect(ay("--rust=false", "--version")).toBe("ts");
    expect(ay("--no-rust", "claude", "--version")).toBe("ts");
    expect(cy("--no-rust", "--version")).toBe("ts");
  });

  // The three command lines the review of #651 reproduced. Searching the
  // arguments for `--no-rust` and never looking at `--stream` got each wrong.
  describe("what a search of the arguments got wrong", () => {
    it("--no-rust --rust: the last one counts, as the parser has it", () => {
      expect(ay("--no-rust", "--rust", "--version")).toBe("rust");
      expect(ay("--rust", "--no-rust", "--version")).toBe("ts");
      expect(ay("--rust=false", "--rust=true", "--version")).toBe("rust");
    });

    it("--stream: the TypeScript stream runner, not Rust", () => {
      expect(ay("--stream", "--version", "claude")).toBe("stream");
      expect(ay("--stream", "claude", "--version")).toBe("stream");
      expect(cy("--stream", "--version")).toBe("stream");
      // It wins over --no-rust and --rust alike: cli.ts starts a stream launch
      // before it asks which loop to use.
      expect(ay("--no-rust", "--stream", "--version", "claude")).toBe("stream");
    });

    it("a flag after the CLI word is the wrapped CLI's, not the wrapper's", () => {
      expect(ay("--version", "claude", "--no-rust")).toBe("rust");
      expect(ay("claude", "--no-rust", "--version")).toBe("rust");
      expect(ay("claude", "--stream", "--version")).toBe("rust");
      expect(ay("--version", "claude", "--", "--no-rust")).toBe("rust");
    });
  });

  it("is the stream runner for claude asked for stream-json, in either spelling", () => {
    expect(ay("--version", "claude", "--output-format", "stream-json")).toBe("stream");
    expect(ay("--version", "claude", "--output-format=stream-json")).toBe("stream");
    expect(cy("--version", "--output-format", "stream-json")).toBe("stream");
    // The first `--` is the wrapper's: what follows it is still claude's.
    expect(ay("--version", "claude", "--", "--output-format", "stream-json")).toBe("stream");
    // Not for another format, not for another CLI, and not behind claude's own `--`.
    expect(ay("--version", "claude", "--output-format", "json")).toBe("rust");
    expect(ay("--version", "codex", "--output-format", "stream-json")).toBe("rust");
    expect(ay("--version", "claude", "--", "--", "--output-format", "stream-json")).toBe("rust");
  });

  it("agrees with the parser the launch uses, flag for flag", () => {
    const lines = [
      ["--version"],
      ["--no-rust", "--version"],
      ["--no-rust", "--rust", "--version"],
      ["--rust", "--no-rust", "--version"],
      ["--version", "claude", "--no-rust"],
      ["--timeout", "5m", "--no-rust", "codex", "--version"],
      ["-y", "claude", "--version", "--", "--no-rust"],
    ];
    for (const args of lines) {
      const argv = ["bun", "/pkg/dist/agent-yes.js", ...args];
      const parsed = parseCliArgs(argv, undefined, { quiet: true });
      expect([args, launchRuntime(argv)]).toEqual([args, parsed.useRust ? "rust" : "ts"]);
    }
  });

  // A plain `ay --version` does not build the parser: with no flag but the
  // version one, nothing could change the answer. The shortcut must never
  // answer differently from the parser, and it names no option, so that one
  // added later cannot be missed.
  describe("the shortcut past the parser", () => {
    it("is not taken for odd spellings of the deciding flags", () => {
      // Odd spellings the parser still acts on. A dotted key makes `stream` an
      // object, which a launch takes for yes.
      expect(ay("--stream.x=1", "--version", "claude")).toBe("stream");
      expect(ay("--no-rust=true", "--version")).toBe(
        parsedLaunchRuntime(["bun", "/pkg/dist/agent-yes.js", "--no-rust=true", "--version"]),
      );
      expect(ay("--rust", "false", "--version")).toBe("ts");
      expect(ay("--no-stream", "--version", "claude")).toBe("rust");
    });

    it("is taken only where no flag but the version one stands, whatever the flag", () => {
      // Seen from outside: quiet or not, the parser is what warns about -e.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const args of [
        ["--version"],
        ["-v"],
        ["claude", "--version"],
        ["--version", "fix", "the", "bug"],
      ]) {
        expect(ay(...args)).toBe("rust");
      }
      // Every option the parser has, and one it does not have, in the three
      // spellings: each is answered as the parser answers it.
      const flags = [
        "stream",
        "robust",
        "attach",
        "foreground",
        "detach",
        "logFile",
        "prompt",
        "verbose",
        "use-skills",
        "swarm-hint",
        "timeout",
        "idle-timeout",
        "exit-on-idle",
        "idle",
        "idle-action",
        "queue",
        "install",
        "continue",
        "append-prompt",
        "stdpush",
        "ipc",
        "fifo",
        "auto",
        "yes",
        "tray",
        "rust",
        "swarm",
        "experimental-swarm",
        "swarm-topic",
        "swarm-listen",
        "swarm-bootstrap",
        "help",
        "an-option-of-next-year",
      ];
      for (const flag of flags) {
        for (const spelled of [`--${flag}`, `--no-${flag}`, `--${flag}=false`]) {
          const argv = ["bun", "/pkg/dist/agent-yes.js", spelled, "--version", "claude"];
          expect([spelled, launchRuntime(argv)]).toEqual([spelled, parsedLaunchRuntime(argv)]);
        }
      }
      warn.mockRestore();
    });

    it("answers as the parser does for 300 command lines put together at random", () => {
      const words = [
        "--version",
        "-v",
        "claude",
        "codex",
        "bash",
        "--",
        "fix",
        "it",
        "--no-rust",
        "--rust",
        "--rust=false",
        "--rust=true",
        "--stream",
        "--no-stream",
        "--stream=false",
        "--stream.x=1",
        "--output-format",
        "stream-json",
        "--output-format=stream-json",
        "--output-format=json",
        "json",
        "--rusty",
        "--streams",
        "--output",
        "-rust",
        "rust",
        "stream",
        "--no-rusty",
        "--norust",
        "--timeout",
        "5m",
        "-y",
        "--yes",
        "-p",
        "say hi",
        "--prompt=x",
        "--verbose",
        "--auto",
        "no",
        "--help",
        "-e",
        "3s",
        "--cli",
        "--swarm",
        "topic",
        "false",
        "true",
        "-c",
        "--model",
        "opus",
      ];
      // A fixed sequence, so that a failure can be run again.
      let seed = 20261205;
      const next = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const taken: Record<string, number> = { rust: 0, ts: 0, stream: 0 };
      let shortcuts = 0;
      for (let i = 0; i < 300; i++) {
        const args = Array.from({ length: 1 + next(6) }, () => words[next(words.length)]!);
        for (const entry of ["/pkg/dist/agent-yes.js", "/pkg/dist/cy.js"]) {
          const argv = ["bun", entry, ...args];
          const parsed = parsedLaunchRuntime(argv);
          expect([argv.slice(1), launchRuntime(argv)]).toEqual([argv.slice(1), parsed]);
          taken[parsed]!++;
          if (args.every((a) => a === "--version" || a === "-v" || !a.startsWith("-"))) shortcuts++;
        }
      }
      // The sample reaches every answer, and both ways of getting one.
      expect(Object.values(taken).every((n) => n > 20)).toBe(true);
      expect(shortcuts).toBeGreaterThan(20);
      expect(shortcuts).toBeLessThan(500);
    });
  });

  describe("leaves no trace", () => {
    afterEach(() => vi.restoreAllMocks());

    // Each of these makes a real launch speak or stop: the misplaced-flag
    // warning, the deprecation warning, the help page, a rejected value.
    const loud: [string, string[], string][] = [
      ["an agent-yes flag after the CLI word", ["claude", "--timeout=30s", "--version"], "rust"],
      ["the deprecated -e", ["-e", "5s", "--version"], "rust"],
      ["--help beside --version", ["--help", "--version"], "rust"],
      ["a value yargs rejects", ["--auto=maybe", "--no-rust", "--version"], "ts"],
    ];

    it.each(loud)("%s: prints nothing and does not exit", (_name, args, runtime) => {
      const spies = [
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "error").mockImplementation(() => {}),
        vi.spyOn(process.stdout, "write").mockImplementation(() => true),
        vi.spyOn(process.stderr, "write").mockImplementation(() => true),
        vi.spyOn(process, "exit").mockImplementation((() => {
          throw new Error("process.exit was called");
        }) as never),
      ];
      const got = ay(...args);
      const calls = spies.map((s) => s.mock.calls.length);
      vi.restoreAllMocks();
      expect(calls).toEqual([0, 0, 0, 0, 0, 0]);
      expect(got).toBe(runtime);
    });

    it("the same command lines do make a launch warn, so the test above tests something", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      parseCliArgs(["bun", "/pkg/dist/agent-yes.js", "claude", "--timeout=30s"]);
      parseCliArgs(["bun", "/pkg/dist/agent-yes.js", "-e", "5s"]);
      const said = warn.mock.calls.map((c) => String(c[0]));
      expect(said).toHaveLength(2);
      expect(said[0]).toContain("--timeout=30s: agent-yes flags must come BEFORE the CLI name");
      expect(said[1]).toContain("--exit-on-idle and -e are deprecated");
    });
  });
});

// The real entry, started the way the command starts it. What it finds for
// the Rust runner depends on the machine (a dev build, the platform package,
// a download yet to come, or no build at all for the platform), so only the
// part the command line decides is pinned.
const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
const entry = path.resolve(import.meta.dirname, "cli.ts");
const run = (...args: string[]) => {
  const r = spawnSync("bun", [entry, ...args], { encoding: "utf8", timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const RUST =
  /^agent-yes v\S+ \(.+\) ts; agents run in (rust \((release|debug|release, downloaded on first run)\)|ts \(no rust build for \S+\))\n$/;

describe.skipIf(bun.status !== 0)("ay --version, through ts/cli.ts", () => {
  it("--no-rust --rust --version says Rust", () => {
    const { code, out, err } = run("--no-rust", "--rust", "--version");
    expect([code, err]).toEqual([0, ""]);
    expect(out).toMatch(RUST);
  });

  it("--version claude --no-rust says Rust", () => {
    const { code, out, err } = run("--version", "claude", "--no-rust");
    expect([code, err]).toEqual([0, ""]);
    expect(out).toMatch(RUST);
  });

  it("--stream --version claude says the stream runner", () => {
    const { code, out, err } = run("--stream", "--version", "claude");
    expect([code, err]).toEqual([0, ""]);
    expect(out).toMatch(/^agent-yes v\S+ \(.+\) ts; agents run in ts \(stream\)\n$/);
  });

  it("--no-rust --version says the TypeScript loop", () => {
    const { code, out, err } = run("--no-rust", "--version");
    expect([code, err]).toEqual([0, ""]);
    expect(out).toMatch(/^agent-yes v\S+ \(.+\) ts; agents run in ts\n$/);
  });

  it("stays one line with nothing on stderr for command lines that make a launch speak", () => {
    for (const args of [
      ["claude", "--timeout=30s", "--version"],
      ["-e", "5s", "--version"],
      ["--help", "--version"],
      ["--auto=maybe", "--version"],
    ]) {
      const { code, out, err } = run(...args);
      expect([args, code, err, out.split("\n").length]).toEqual([args, 0, "", 2]);
      expect(out).toMatch(RUST);
    }
  });
});
