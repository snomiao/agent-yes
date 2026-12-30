#!/usr/bin/env bun test
import { describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "./parseCliArgs";

describe("CLI argument parsing", () => {
  it("should parse cli name from first positional argument", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "claude"]);

    expect(result.cli).toBe("claude");
  });

  it("should parse prompt from --prompt flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--prompt", "hello world", "claude"]);

    expect(result.prompt).toBe("hello world");
  });

  it("should parse prompt from -- separator", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "claude", "--", "hello", "world"]);

    expect(result.prompt).toBe("hello world");
  });

  it("should parse prompt from only -- separator with -yes cli", () => {
    const result = parseCliArgs(["node", "/path/to/claude-yes", "--", "hello", "world"]);

    expect(result.prompt).toBe("hello world");
  });

  it("should combine --prompt and -- prompt", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "--prompt",
      "part1",
      "claude",
      "--",
      "part2",
    ]);

    expect(result.prompt).toBe("part1 part2");
  });

  it("should parse --idle flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--idle", "30s", "claude"]);

    expect(result.exitOnIdle).toBe(30000);
  });

  it("should parse --exit-on-idle flag (deprecated)", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--exit-on-idle", "1m", "claude"]);

    expect(result.exitOnIdle).toBe(60000);
  });

  it("should parse --robust flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--robust", "claude"]);

    expect(result.robust).toBe(true);
  });

  it("should parse --no-robust flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--no-robust", "claude"]);

    expect(result.robust).toBe(false);
  });

  it("should parse --queue flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--queue", "claude"]);

    expect(result.queue).toBe(true);
  });

  it("should parse --no-queue flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--no-queue", "claude"]);

    expect(result.queue).toBe(false);
  });

  it("should parse --logFile flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--logFile", "./output.log", "claude"]);

    expect(result.logFile).toBe("./output.log");
  });

  it("should parse --verbose flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--verbose", "claude"]);

    expect(result.verbose).toBe(true);
  });

  it("should pass through unknown CLI args to cliArgs", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "claude", "--unknown-flag", "value"]);

    expect(result.cliArgs).toContain("--unknown-flag");
    expect(result.cliArgs).toContain("value");
  });

  it("should separate agent-yes args from cli args before --", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "--robust",
      "claude",
      "--claude-arg",
      "--",
      "prompt",
    ]);

    expect(result.cli).toBe("claude");
    expect(result.robust).toBe(true);
    expect(result.cliArgs).toContain("--claude-arg");
    expect(result.prompt).toBe("prompt");
  });

  it("should detect cli name from script name (claude-yes)", () => {
    const result = parseCliArgs(["/usr/bin/node", "/usr/local/bin/claude-yes", "--prompt", "test"]);

    expect(result.cli).toBe("claude");
  });

  it("should detect cli name from script name (codex-yes)", () => {
    const result = parseCliArgs(["/usr/bin/node", "/usr/local/bin/codex-yes", "--prompt", "test"]);

    expect(result.cli).toBe("codex");
  });

  it("should prefer script name over explicit cli argument", () => {
    const result = parseCliArgs([
      "/usr/bin/node",
      "/usr/local/bin/claude-yes",
      "--prompt",
      "test",
      "codex",
    ]);

    // cliName (from script) takes precedence over positional arg
    expect(result.cli).toBe("claude");
  });

  it("should handle empty cliArgs when no positional cli is provided", () => {
    const result = parseCliArgs([
      "/usr/bin/node",
      "/usr/local/bin/claude-yes",
      "--prompt",
      "prompt",
    ]);

    expect(result.cliArgs).toEqual([]);
    expect(result.prompt).toBe("prompt");
  });

  it("should include all args when no -- separator is present", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "claude",
      "--some-flag",
      "--another-flag",
    ]);

    expect(result.cliArgs).toContain("--some-flag");
    expect(result.cliArgs).toContain("--another-flag");
  });

  it("should parse bunx agent-yes command with verbose and dash prompt", () => {
    const result = parseCliArgs([
      "/tmp/bunx-0-agent-yes@beta/node_modules/bun/bin/bun.exe",
      "/tmp/bunx-0-agent-yes@beta/node_modules/agent-yes/dist/cli.js",
      "--verbose",
      "claude",
      "--",
      "lets",
      "fix",
      "signin",
      "page,",
      "setup",
      "shadcn",
    ]);

    expect(result.cli).toBe("claude");
    expect(result.verbose).toBe(true);
    expect(result.cliArgs).toEqual([]);
    expect(result.prompt).toBe("lets fix signin page, setup shadcn");
  });

  it("should parse bunx agent-yes command with verbose and dash prompt", () => {
    const result = parseCliArgs([
      "/tmp/bunx-0-agent-yes@beta/node_modules/bun/bin/bun.exe",
      "/tmp/bunx-0-agent-yes@beta/node_modules/agent-yes/dist/claude-yes.js",
      "--",
      "lets",
      "fix",
      "signin",
      "page,",
      "setup",
      "shadcn",
    ]);

    expect(result.cli).toBe("claude");
    expect(result.verbose).toBe(false);
    expect(result.cliArgs).toEqual([]);
    expect(result.prompt).toBe("lets fix signin page, setup shadcn");
  });

  it("should pass -h flag to claude CLI args", () => {
    const result = parseCliArgs([
      "/root/.nvm/versions/node/v24.5.0/bin/node",
      "/root/.bun/bin/claude-yes",
      "-h",
    ]);

    expect(result.cli).toBe("claude");
    expect(result.cliArgs).toEqual(["-h"]);
  });

  it("should parse --use-skills flag", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "--use-skills",
      "codex",
      "--",
      "Implement feature",
    ]);

    expect(result.useSkills).toBe(true);
    expect(result.cli).toBe("codex");
    expect(result.prompt).toBe("Implement feature");
  });

  it("should parse ay -- hello command (ay is wrapper, so CLI is undefined)", () => {
    const result = parseCliArgs(["node", "/path/to/ay", "--", "hello"]);

    // "ay" is a wrapper script like "agent-yes", so cliName is stripped to undefined
    // cli.ts will default this to "claude" at runtime
    expect(result.cli).toBeUndefined();
    expect(result.cliArgs).toEqual([]);
    expect(result.prompt).toBe("hello");
    expect(result.verbose).toBe(false);
    expect(result.robust).toBe(true);
  });

  it("should parse --timeout flag", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--timeout", "45s", "claude"]);

    expect(result.exitOnIdle).toBe(45000);
  });

  it("should prioritize --timeout over --exit-on-idle", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "--timeout",
      "30s",
      "--exit-on-idle",
      "1m",
      "claude",
    ]);

    expect(result.exitOnIdle).toBe(30000);
  });

  it("should prioritize --timeout over --idle", () => {
    const result = parseCliArgs([
      "node",
      "/path/to/cli",
      "--timeout",
      "15s",
      "--idle",
      "1m",
      "claude",
    ]);

    expect(result.exitOnIdle).toBe(15000);
  });

  it("should show deprecation warning for --exit-on-idle", () => {
    const warnSpy = vi.spyOn(console, "warn");

    parseCliArgs(["node", "/path/to/cli", "--exit-on-idle", "1m", "claude"]);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("--exit-on-idle and -e are deprecated"),
    );

    warnSpy.mockRestore();
  });

  it("should show deprecation warning for -e flag", () => {
    const warnSpy = vi.spyOn(console, "warn");

    parseCliArgs(["node", "/path/to/cli", "-e", "1m", "claude"]);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("--exit-on-idle and -e are deprecated"),
    );

    warnSpy.mockRestore();
  });

  it("should not show deprecation warning when using --timeout", () => {
    const warnSpy = vi.spyOn(console, "warn");

    parseCliArgs(["node", "/path/to/cli", "--timeout", "30s", "claude"]);

    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("should have autoYes enabled by default", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "claude"]);

    expect(result.autoYes).toBe(true);
  });

  it("should parse --auto=no to disable autoYes", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--auto=no", "claude"]);

    expect(result.autoYes).toBe(false);
  });

  it("should parse --auto=yes to keep autoYes enabled", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "--auto=yes", "claude"]);

    expect(result.autoYes).toBe(true);
  });

  it("should have autoYes enabled for -yes suffix", () => {
    const result = parseCliArgs(["node", "/usr/local/bin/claude-yes", "--prompt", "test"]);

    expect(result.cli).toBe("claude");
    expect(result.autoYes).toBe(true);
  });

  it("should parse bare positional words as prompt (cy arg1 arg2)", () => {
    const result = parseCliArgs(["node", "/usr/local/bin/cy", "arg1", "arg2"]);

    expect(result.cli).toBe("claude");
    expect(result.prompt).toBe("arg1 arg2");
    expect(result.cliArgs).toEqual([]);
  });

  it("should parse bare positional words as prompt with explicit CLI name", () => {
    const result = parseCliArgs(["node", "/path/to/cli", "claude", "fix", "this", "bug"]);

    expect(result.cli).toBe("claude");
    expect(result.prompt).toBe("fix this bug");
    expect(result.cliArgs).toEqual([]);
  });

  it("should parse bare words as prompt with claude-yes script name", () => {
    const result = parseCliArgs(["node", "/usr/local/bin/claude-yes", "solve", "all", "todos"]);

    expect(result.cli).toBe("claude");
    expect(result.prompt).toBe("solve all todos");
    expect(result.cliArgs).toEqual([]);
  });

  it("should separate CLI flags from bare words as prompt", () => {
    const result = parseCliArgs([
      "node",
      "/usr/local/bin/claude-yes",
      "--some-flag",
      "value",
      "fix",
      "the",
      "bug",
    ]);

    expect(result.cli).toBe("claude");
    expect(result.prompt).toBe("fix the bug");
    expect(result.cliArgs).toContain("--some-flag");
    expect(result.cliArgs).toContain("value");
  });

  it("should combine --prompt flag with bare positional words", () => {
    const result = parseCliArgs([
      "node",
      "/usr/local/bin/claude-yes",
      "--prompt",
      "prefix:",
      "solve",
      "this",
    ]);

    expect(result.prompt).toBe("prefix: solve this");
  });

  it("should combine bare positional words with dash prompt", () => {
    const result = parseCliArgs([
      "node",
      "/usr/local/bin/claude-yes",
      "solve",
      "--",
      "this",
      "too",
    ]);

    expect(result.prompt).toBe("solve this too");
  });

  it("should not pass --no-rust to the target CLI", () => {
    const result = parseCliArgs(["node", "/path/to/cy", "--no-rust"]);

    expect(result.useRust).toBe(false);
    expect(result.cliArgs).not.toContain("--no-rust");
  });

  it("should not pass --no-robust to the target CLI", () => {
    const result = parseCliArgs(["node", "/path/to/cy", "--no-robust"]);

    expect(result.robust).toBe(false);
    expect(result.cliArgs).not.toContain("--no-robust");
  });

  it("should not pass --no-queue to the target CLI", () => {
    const result = parseCliArgs(["node", "/path/to/cy", "--no-queue"]);

    expect(result.queue).toBe(false);
    expect(result.cliArgs).not.toContain("--no-queue");
  });

  it("enables stdpush IPC by default", () => {
    // --stdpush defaults to true so `ay send` works out of the box.
    // Without this, fifo_file ends up null in pids.jsonl and `ay send` returns 409.
    const result = parseCliArgs(["node", "/path/to/ay", "claude"]);

    expect(result.useStdinAppend).toBe(true);
  });

  it("respects --no-stdpush opt-out only when placed before the CLI positional", () => {
    // By design, everything after the CLI name belongs to the wrapped CLI:
    // `ay [agent-yes args] <cli> [agent-cli args]`.
    const beforeCli = parseCliArgs(["node", "/path/to/ay", "--no-stdpush", "claude"]);
    const afterCli = parseCliArgs(["node", "/path/to/ay", "claude", "--no-stdpush"]);

    expect(beforeCli.useStdinAppend).toBe(false);
    expect(afterCli.useStdinAppend).toBe(true);
    expect(afterCli.cliArgs).toContain("--no-stdpush");
  });

  it("warns when an agent-yes flag is placed after the CLI name, still forwarding it (#349)", () => {
    // `ay claude --timeout=30s` — the timeout belongs before the CLI name; the
    // flag is forwarded to claude by design, but silently losing the timeout is
    // the #349 footgun, so a stderr warning points at the fix.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = parseCliArgs(["node", "/path/to/ay", "claude", "--timeout=30s"]);
      expect(result.exitOnIdle).toBe(0); // NOT applied — child territory
      expect(result.cliArgs).toContain("--timeout=30s"); // forwarded unchanged
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("--timeout"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("BEFORE the CLI name"));

      warn.mockClear();
      // A flag agent-yes doesn't define stays silent.
      const clean = parseCliArgs(["node", "/path/to/ay", "claude", "--model", "opus"]);
      expect(clean.cliArgs).toEqual(["--model", "opus"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("consumes --attach as an agent-yes flag before the CLI positional", () => {
    const result = parseCliArgs(["node", "/path/to/ay", "--attach", "claude", "--", "task"]);
    expect(result.attach).toBe(true);
  });

  it("defaults attach to false so fork-by-default stays enabled", () => {
    const result = parseCliArgs(["node", "/path/to/ay", "claude"]);
    expect(result.attach).toBe(false);
  });

  it("does NOT treat --attach after -- as an agent-yes flag (passthrough safety)", () => {
    // Everything after `--` is prompt / CLI passthrough, never an agent-yes flag —
    // so `ay claude -- --attach` sends --attach to the CLI and still forks.
    const result = parseCliArgs(["node", "/path/to/ay", "claude", "--", "--attach"]);
    expect(result.attach).toBe(false);
    expect(result.prompt).toContain("--attach");
  });
});

describe("stream transport", () => {
  it("consumes --stream before the CLI and retains its prompt", () => {
    const config = parseCliArgs(["bun", "agent-yes", "--stream", "claude", "hello"]);
    expect(config.stream).toBe(true);
    expect(config.cli).toBe("claude");
    expect(config.prompt).toBe("hello");
    expect(config.cliArgs).not.toContain("--stream");
  });

  it("keeps codex exec / exec resume native but treats `-- resume work` as prompt text", () => {
    const exec = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "exec",
      "--json",
      "--model",
      "m",
    ]);
    expect(exec.cliArgs).toEqual(["exec", "--json", "--model", "m"]);
    const both = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "exec",
      "resume",
      "--last",
      "--json",
    ]);
    expect(both.cliArgs).toEqual(["exec", "resume", "--last", "--json"]);
    const literal = parseCliArgs(["node", "agent-yes", "--cli=codex", "--", "resume", "work"]);
    expect(literal.cliArgs).toEqual([]);
    expect(literal.prompt).toBe("resume work");
  });

  it("keeps an explicit resume session id native (resume <id>, exec resume <id>, --last)", () => {
    const id = "01941234-5678-7abc-def0-123456789abc";
    const resume = parseCliArgs(["node", "agent-yes", "--cli=codex", "resume", id]);
    expect(resume.cliArgs).toEqual(["resume", id]);
    expect(resume.prompt).toBeUndefined();
    const execResume = parseCliArgs(["node", "agent-yes", "--cli=codex", "exec", "resume", id]);
    expect(execResume.cliArgs).toEqual(["exec", "resume", id]);
    expect(execResume.prompt).toBeUndefined();
    const last = parseCliArgs(["node", "agent-yes", "--cli=codex", "resume", "--last"]);
    expect(last.cliArgs).toEqual(["resume", "--last"]);
    // A literal `resume <word>` after `--` is still prompt text.
    const literal = parseCliArgs(["node", "agent-yes", "--cli=codex", "--", "resume", id]);
    expect(literal.cliArgs).toEqual([]);
    expect(literal.prompt).toBe(`resume ${id}`);
  });

  it("locates the positional past an option value that equals it (--prompt exec exec --json)", () => {
    const config = parseCliArgs(
      ["node", "agent-yes", "--cli=codex", "--prompt", "exec", "exec", "--json"],
      undefined,
      { quiet: true },
    );
    expect(config.cli).toBe("codex");
    expect(config.explicitPrompt).toBe("exec");
    // The second `exec` is Codex's own subcommand, so `--json` follows it natively.
    expect(config.cliArgs).toEqual(["exec", "--json"]);
  });

  it("does not mistake an explicit boolean value for the CLI name (--robust false claude)", () => {
    const config = parseCliArgs(
      ["node", "agent-yes", "--robust", "false", "claude", "--model", "m"],
      undefined,
      { quiet: true },
    );
    expect(config.cli).toBe("claude");
    expect(config.cliArgs).toEqual(["--model", "m"]);
  });

  it("keeps Codex -p/-c after a subcommand native, out of the wrapper's --prompt", () => {
    const r = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "resume",
      "--last",
      "-p",
      "profile-a",
    ]);
    expect(r.prompt ?? "").toBe("");
    expect(r.cliArgs).toEqual(["resume", "--last", "-p", "profile-a"]);
    const e = parseCliArgs(["node", "agent-yes", "--cli=codex", "exec", "--json", "-c", "model=x"]);
    expect(e.prompt ?? "").toBe("");
    expect(e.cliArgs).toEqual(["exec", "--json", "-c", "model=x"]);
    // A wrapper flag BEFORE the subcommand is still the wrapper's.
    const w = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "--timeout",
      "5m",
      "resume",
      "--last",
    ]);
    expect(w.cliArgs).toEqual(["resume", "--last"]);
  });

  it("does not let a Codex boolean flag swallow the prompt after exec", () => {
    const r = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "exec",
      "--json",
      "fix",
      "the",
      "bug",
    ]);
    expect(r.cliArgs).toEqual(["exec", "--json"]);
    expect(r.prompt).toBe("fix the bug");
    const s2 = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "exec",
      "--full-auto",
      "--search",
      "do it",
    ]);
    expect(s2.cliArgs).toEqual(["exec", "--full-auto", "--search"]);
    expect(s2.prompt).toBe("do it");
  });

  it("keeps Codex subcommands native behind a positional `ay codex` selector", () => {
    const exec = parseCliArgs(["node", "agent-yes", "codex", "exec", "--json", "fix it"]);
    expect(exec.cli).toBe("codex");
    expect(exec.cliArgs).toEqual(["exec", "--json"]);
    expect(exec.prompt).toBe("fix it");

    const resume = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "resume",
      "abc-123",
      "-p",
      "profile-a",
    ]);
    expect(resume.cliArgs).toEqual(["resume", "abc-123", "-p", "profile-a"]);
    expect(resume.prompt ?? "").toBe("");

    const nested = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "exec",
      "resume",
      "abc-123",
      "-c",
      "k=v",
    ]);
    expect(nested.cliArgs).toEqual(["exec", "resume", "abc-123", "-c", "k=v"]);
    expect(nested.prompt ?? "").toBe("");

    const server = parseCliArgs(["node", "agent-yes", "codex", "app-server"]);
    expect(server.cliArgs).toEqual(["app-server"]);

    // A wrapper flag before the selector still applies; a plain prompt is still a prompt.
    const plain = parseCliArgs(["node", "agent-yes", "--timeout", "5m", "codex", "fix", "it"]);
    expect(plain.cliArgs).toEqual([]);
    expect(plain.prompt).toBe("fix it");
    // `ay codex --json hello`: the Codex boolean never swallows the prompt word.
    const bool = parseCliArgs(["node", "agent-yes", "codex", "--json", "hello"]);
    expect(bool.cliArgs).toEqual(["--json"]);
    expect(bool.prompt).toBe("hello");
  });

  it("keeps `exec review` native (both selector forms) but `exec -- review` is prompt text", () => {
    for (const head of [["codex"], ["--cli=codex"]]) {
      const r = parseCliArgs(["node", "agent-yes", ...head, "exec", "review", "--uncommitted"]);
      expect(r.cliArgs.slice(0, 2)).toEqual(["exec", "review"]);
      expect(r.cliArgs).toContain("--uncommitted");
      expect(r.prompt ?? "").toBe("");
    }
    const literal = parseCliArgs(["node", "agent-yes", "codex", "exec", "--", "review"]);
    expect(literal.cliArgs).toEqual(["exec"]);
    expect(literal.prompt).toBe("review");
  });

  it("passes `--help` after a Codex subcommand to Codex instead of exiting on the wrapper's help", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("wrapper help exited");
    }) as never);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const argv of [
        ["node", "agent-yes", "codex", "exec", "--help"],
        ["node", "agent-yes", "--cli=codex", "exec", "--help"],
      ]) {
        const r = parseCliArgs(argv);
        expect(r.cliArgs).toEqual(["exec", "--help"]);
      }
      expect(exit).not.toHaveBeenCalled();
      // The wrapper's own `--help` (before any subcommand) still exits.
      expect(() => parseCliArgs(["node", "agent-yes", "--help"])).toThrow("wrapper help exited");
    } finally {
      exit.mockRestore();
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("keeps a Codex subcommand native behind global options (positional and --cli forms)", () => {
    for (const head of [["codex"], ["--cli=codex"], ["--timeout", "5m", "--cli", "codex"]]) {
      const r = parseCliArgs([
        "node",
        "agent-yes",
        ...head,
        "--model",
        "m",
        "exec",
        "--json",
        "do work",
      ]);
      expect(r.cliArgs, head.join(" ")).toEqual(["--model", "m", "exec", "--json"]);
      expect(r.prompt, head.join(" ")).toBe("do work");
    }
    const nested = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "--json",
      "exec",
      "resume",
      "abc-123",
      "-c",
      "k=v",
    ]);
    expect(nested.cliArgs).toEqual(["--json", "exec", "resume", "abc-123", "-c", "k=v"]);
    const review = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "-m",
      "x",
      "exec",
      "review",
      "--uncommitted",
    ]);
    expect(review.cliArgs.slice(0, 4)).toEqual(["-m", "x", "exec", "review"]);
    expect(review.prompt ?? "").toBe("");
    // `exec` as a flag value, or after `--`, is not a subcommand.
    const val = parseCliArgs(["node", "agent-yes", "codex", "--model", "exec", "go"]);
    expect(val.cliArgs).toEqual(["--model", "exec"]);
    expect(val.prompt).toBe("go");
    const esc = parseCliArgs(["node", "agent-yes", "codex", "--model", "m", "--", "exec", "go"]);
    expect(esc.cliArgs).toEqual(["--model", "m"]);
    expect(esc.prompt).toBe("exec go");
  });

  it("keeps a nested resume/review native behind exec's own options", () => {
    for (const head of [["codex"], ["--cli=codex"]]) {
      const r = parseCliArgs([
        "node",
        "agent-yes",
        ...head,
        "exec",
        "--json",
        "resume",
        "--last",
        "go",
      ]);
      expect(r.cliArgs, head.join(" ")).toEqual(["exec", "--json", "resume", "--last"]);
      expect(r.prompt, head.join(" ")).toBe("go");
    }
    const sandbox = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "exec",
      "--sandbox",
      "workspace-write",
      "--json",
      "resume",
      "abc-123",
    ]);
    expect(sandbox.cliArgs).toEqual([
      "exec",
      "--sandbox",
      "workspace-write",
      "--json",
      "resume",
      "abc-123",
    ]);
    expect(sandbox.prompt ?? "").toBe("");
    const review = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "exec",
      "--json",
      "review",
      "--uncommitted",
    ]);
    expect(review.cliArgs.slice(0, 3)).toEqual(["exec", "--json", "review"]);
    // A flag value, a prompt word or an escaped `--` is not the nested subcommand.
    const val = parseCliArgs(["node", "agent-yes", "codex", "exec", "--model", "resume", "go"]);
    expect(val.cliArgs).toEqual(["exec", "--model", "resume"]);
    expect(val.prompt).toBe("go");
    const esc = parseCliArgs(["node", "agent-yes", "codex", "exec", "--json", "--", "resume"]);
    expect(esc.cliArgs).toEqual(["exec", "--json"]);
    expect(esc.prompt).toBe("resume");
  });

  it("finds a Codex subcommand when the binary itself names the CLI (codex-yes)", () => {
    const exec = parseCliArgs(["node", "/x/codex-yes", "exec", "--json", "do work"]);
    expect(exec.cli).toBe("codex");
    expect(exec.cliArgs).toEqual(["exec", "--json"]);
    expect(exec.prompt).toBe("do work");
    const globals = parseCliArgs(["node", "/x/codex-yes", "--model", "m", "exec", "--json", "go"]);
    expect(globals.cliArgs).toEqual(["--model", "m", "exec", "--json"]);
    expect(globals.prompt).toBe("go");
    const resume = parseCliArgs(["node", "/x/codex-yes", "resume", "--last"]);
    expect(resume.cliArgs).toEqual(["resume", "--last"]);
    expect(resume.prompt ?? "").toBe("");
    const nested = parseCliArgs(["node", "/x/codex-yes", "exec", "--json", "resume", "abc-123"]);
    expect(nested.cliArgs).toEqual(["exec", "--json", "resume", "abc-123"]);
    // A plain prompt, or a prompt after `--`, is still a prompt.
    const plain = parseCliArgs(["node", "/x/codex-yes", "fix", "it"]);
    expect(plain.cliArgs).toEqual([]);
    expect(plain.prompt).toBe("fix it");
    const esc = parseCliArgs(["node", "/x/codex-yes", "--", "exec", "go"]);
    expect(esc.cliArgs).toEqual([]);
    expect(esc.prompt).toBe("exec go");
  });

  it("keeps Codex's -p / -c after a positional selector out of the wrapper's --prompt / --continue", () => {
    const profile = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "-p",
      "profile-a",
      "exec",
      "--json",
      "task",
    ]);
    expect(profile.cliArgs).toEqual(["-p", "profile-a", "exec", "--json"]);
    expect(profile.prompt).toBe("task");
    expect(profile.continue).not.toBe(true);
    const config = parseCliArgs(["node", "agent-yes", "codex", "-c", "k=v", "resume", "--last"]);
    expect(config.cliArgs).toEqual(["-c", "k=v", "resume", "--last"]);
    expect(config.prompt ?? "").toBe("");
    expect(config.continue).not.toBe(true);
    // Wrapper options BEFORE the selector still apply.
    const wrapped = parseCliArgs([
      "node",
      "agent-yes",
      "--timeout",
      "5m",
      "codex",
      "-p",
      "p",
      "exec",
      "go",
    ]);
    expect(wrapped.cliArgs).toEqual(["-p", "p", "exec"]);
    expect(wrapped.prompt).toBe("go");
    expect(wrapped.exitOnIdle).toBeGreaterThan(0);
  });

  it("keeps the resume session id native past resume's own options, unless --last is set", () => {
    const withModel = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "resume",
      "--model",
      "m",
      "abc-123",
      "continue",
    ]);
    expect(withModel.cliArgs).toEqual(["resume", "--model", "m", "abc-123"]);
    expect(withModel.prompt).toBe("continue");
    const nested = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "exec",
      "resume",
      "--json",
      "abc-123",
      "go",
    ]);
    expect(nested.cliArgs).toEqual(["exec", "resume", "--json", "abc-123"]);
    expect(nested.prompt).toBe("go");
    // `--last` means there is no id: the next bare word is the prompt.
    const last = parseCliArgs([
      "node",
      "agent-yes",
      "codex",
      "resume",
      "--last",
      "--model",
      "m",
      "go",
    ]);
    expect(last.cliArgs).toEqual(["resume", "--last", "--model", "m"]);
    expect(last.prompt).toBe("go");
    // No id at all, or an escaped `--`, leaves the words to the prompt.
    const none = parseCliArgs(["node", "agent-yes", "codex", "resume", "--model", "m"]);
    expect(none.cliArgs).toEqual(["resume", "--model", "m"]);
    expect(none.prompt ?? "").toBe("");
    const esc = parseCliArgs(["node", "agent-yes", "codex", "resume", "--model", "m", "--", "abc"]);
    expect(esc.cliArgs).toEqual(["resume", "--model", "m"]);
    expect(esc.prompt).toBe("abc");
  });

  it("drops wrapper options written with `=` (value or boolean) from Codex's prefix args", () => {
    const r = parseCliArgs([
      "node",
      "agent-yes",
      "--cli=codex",
      "--yes=false",
      "--timeout=5m",
      "--model",
      "m",
      "exec",
      "--json",
      "go",
    ]);
    expect(r.cliArgs).toEqual(["--model", "m", "exec", "--json"]);
    expect(r.prompt).toBe("go");
  });
});

it("only uses -c before a positional Codex selector for resume", () => {
  for (const prefix of [[], ["-c"]]) {
    for (const tail of [["-c"], ["-c", "model=example"], ["-c=model=example"]]) {
      const parsed = parseCliArgs(["node", "/path/to/ay", ...prefix, "codex", ...tail]);
      expect(Boolean(parsed.resume)).toBe(prefix.length > 0);
      expect(parsed.cliArgs).toEqual(tail);
      expect(parsed.prompt).toBeFalsy();
    }
  }
});
