import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  anyMatchFresh,
  compileRegexSource,
  findSharedCliDefaultsPath,
  hasFullScreenTypingRespond,
  isRegexSource,
  loadSharedCliDefaults,
  RawTypingGuard,
  selectFullScreenSends,
  matchFullScreenTypingRespond,
  matchLineTypingRespond,
  matchesWorkingScreen,
  normalizeAgentYesConfig,
  normalizeCliConfig,
} from "./configShared.ts";

describe("configShared", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("compiles structured regex sources with flags", () => {
    const regex = compileRegexSource({ pattern: "^foo$", flags: "m" });
    expect(regex).toBeInstanceOf(RegExp);
    expect(regex.flags).toContain("m");
  });

  it("returns RegExp instances unchanged", () => {
    const regex = /foo/;
    expect(compileRegexSource(regex)).toBe(regex);
  });

  it("normalizes legacy exitCommand to exitCommands", () => {
    const config = normalizeCliConfig({ exitCommand: ["/quit"] });
    expect(config.exitCommands).toEqual(["/quit"]);
  });

  it("normalizes configDir, logsDir, and regex arrays", () => {
    const config = normalizeAgentYesConfig({
      configDir: "/cfg",
      logsDir: "/logs",
      clis: {
        claude: {
          ready: [{ pattern: "^ready$", flags: "m" }],
          typingRespond: {
            "1\n": ["^confirm$"],
          },
        },
      },
    });

    expect(config.configDir).toBe("/cfg");
    expect(config.logsDir).toBe("/logs");
    expect(config.clis?.claude.ready?.[0]).toBeInstanceOf(RegExp);
    expect(config.clis?.claude.typingRespond?.["1\n"]?.[0]).toBeInstanceOf(RegExp);
  });

  it("loads shared YAML defaults for codex", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    expect(clis.codex).toBeDefined();
    expect(clis.codex.restoreArgs).toEqual(["resume", "--last"]);
    expect(clis.codex.ready?.some((regex) => regex.test("› "))).toBe(true);
    expect(clis.codex.ready?.some((regex) => regex.test("⏎ send"))).toBe(true);
  });

  it("recognizes manual Claude question menus even when an answer starts with Yes", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    const option = "❯ 1. Yes, proceed";
    const permission = option + "\n  2. No";
    for (const cli of [clis.claude, clis.glm]) {
      expect(cli?.enter?.some((pattern) => pattern.test(option))).toBe(true);
      const excluded = (screen: string) =>
        cli?.enterExclude?.some((pattern) => pattern.test(screen));
      expect(excluded(permission)).toBe(false);
      expect(excluded(permission + "\n  4. Chat about this")).toBe(true);
      expect(excluded(permission + "\n❯ 5. Chat about this together")).toBe(true);
    }
  });

  it("auto-confirms opencode's Always-allow permission dialog", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    expect(clis.opencode).toBeDefined();
    expect(clis.opencode.promptArg).toBe("--prompt");
    expect(clis.opencode.restoreArgs).toEqual(["--continue"]);
    // Real screen excerpt from OpenCode 1.18.15 (focus defaults to Confirm,
    // footer advertises "enter confirm" — a bare Enter accepts).
    const dialog =
      "△ Always allow\n\nThis will allow the following patterns until OpenCode is restarted\n\n- /Users/sno/*\n\n Confirm   Cancel                                  ⇆ select  enter confirm";
    expect(clis.opencode.enter?.some((regex) => regex.test(dialog))).toBe(true);
    // Prose merely mentioning the buttons must not trigger an Enter.
    expect(
      clis.opencode.enter?.some((regex) =>
        regex.test("click Confirm or Cancel in the Always allow dialog"),
      ),
    ).toBe(false);
    expect(
      clis.opencode.needsInput?.some((regex) =>
        regex.test(" Confirm   Cancel        ⇆ select  enter confirm"),
      ),
    ).toBe(true);
  });

  it("declares bracketed paste only for CLIs measured to enable the mode", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    // Enabled where the agents' PTY logs actually carry ESC[?2004h.
    expect(clis.claude?.bracketedPaste).toBe(true);
    expect(clis.codex?.bracketedPaste).toBe(true);
    // A shell is not opted in: it never turns the mode on, so the markers would
    // land as literal text — and a multi-line body there is several commands,
    // which is what the sender meant.
    expect(clis.bash?.bracketedPaste).toBeFalsy();
  });

  // The DECIDE half of paste framing: BOTH send paths — cmdSend and serve.ts's
  // POST /api/send — compose the same config lookup, the body, and
  // isSlashCommand into shouldFramePaste. Each piece is tested on its own; this
  // pins the JOIN, which is the part that rots SILENTLY, and it speaks for both
  // sites because the composition is what it asserts, not one call site. A renamed
  // config key, a CLI added to default.config.yaml without the flag, or
  // isSlashCommand drifting would each leave `supported` false — nothing goes
  // red, messages just start losing their heads again (the failure #455 fixed).
  //
  // Needs no FIFO, so unlike the byte-level DELIVER assertions it runs on every
  // platform. It does NOT replace those: it cannot prove framed bytes reach the
  // pipe, only that the decision this config drives is still the right one.
  it("decides framing from the real config, the way both send paths compose it", async () => {
    const { isSlashCommand } = await import("./subcommands.ts");
    const { shouldFramePaste } = await import("./bracketedPaste.ts");
    const clis = await loadSharedCliDefaults(import.meta.url);
    const decide = (cli: string, body: string) =>
      shouldFramePaste({
        supported: Boolean(clis[cli]?.bracketedPaste),
        body,
        isSlashCommand: isSlashCommand(body),
      });

    expect(decide("claude", "the deploy is green")).toBe(true);
    expect(decide("codex", "the deploy is green")).toBe(true);
    // A shell never enables the mode; the markers would land as literal text.
    expect(decide("bash", "echo hi")).toBe(false);
    // Recognized only when typed — pasted text is not typing.
    expect(decide("claude", "/model opus")).toBe(false);
    // An unknown CLI is unconfigured, so it must not be framed on a guess.
    expect(decide("no-such-cli", "the deploy is green")).toBe(false);
  });

  it("skips agy's feedback survey with 0, and only the survey row", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    const skip = clis.agy?.typingRespond?.["0"]?.map((p) => compileRegexSource(p)) ?? [];
    const hits = (line: string) => skip.some((rx) => rx.test(line));
    expect(hits(" [1] Good  [2] Fine  [3] Bad  [0] Skip")).toBe(true);
    expect(hits(" How's the CLI experience so far? Help us improve:")).toBe(false);
    expect(hits("> rate it [1] Good")).toBe(false);
  });

  it("answers official grok CLI trust dialog only when the active dialog is on screen", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    const grok = clis.grok;
    expect(grok).toBeDefined();
    expect(grok.yesArgs).toEqual(["--always-approve"]);
    expect(grok.restoreArgs).toEqual(["-c"]);
    const trust = grok.typingRespond?.["y\x7f"]?.map((p) => compileRegexSource(p)) ?? [];
    const excluded = grok.enterExclude?.map((p) => compileRegexSource(p)) ?? [];
    expect(trust.length).toBeGreaterThan(0);
    const triggers = (screen: string) =>
      !excluded.some((rx) => rx.test(screen)) && trust.some((rx) => rx.test(screen));

    const fullDialog = [
      "          Do you trust the contents of this directory?",
      "                      /tmp/sample-project",
      "",
      "  Grok Build may run or modify contents in this directory,",
      "                     posing security risks.",
      "",
      "             Yes, proceed                 y",
      "             No, quit                     n",
    ].join("\n");
    const minimalDialog = [
      "Do you trust the contents of this directory?",
      "/tmp/sample-project",
      "",
      "Grok Build may run or modify contents in this directory,",
      "posing security risks.",
      "",
      "y  Yes, proceed",
      "n  No, quit",
    ].join("\n");

    expect(triggers(fullDialog)).toBe(true);
    expect(triggers(minimalDialog)).toBe(true);

    // Negative controls: isolated question, ordinary prose, quoted dialog text,
    // and a stale trust dialog left above an active session prompt/footer.
    expect(triggers("Do you trust the contents of this directory?")).toBe(false);
    expect(
      triggers(
        'The documentation says "Do you trust the contents of this directory?" is shown on first launch.\nShift+Tab:mode │ Ctrl+x:shortcuts',
      ),
    ).toBe(false);
    expect(
      triggers(
        'The documentation says "Do you trust the contents of this directory?" is shown on first launch.',
      ),
    ).toBe(false);
    expect(
      triggers(
        "> Do you trust the contents of this directory?\n> /tmp/sample-project\n> Yes, proceed                 y\n> No, quit                     n",
      ),
    ).toBe(false);
    expect(
      triggers('"Do you trust the contents of this directory?"\n"Yes, proceed  y"\n"No, quit  n"'),
    ).toBe(false);
    expect(triggers(`${fullDialog}\n\n  │ ❯  │\n  Shift+Tab:mode  │  Ctrl+x:shortcuts`)).toBe(
      false,
    );
    expect(
      triggers(`${fullDialog}\n\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts`),
    ).toBe(false);

    // Working markers must match rendered busy footers/spinners, not prose on an idle screen.
    const working = grok.working?.map((p) => compileRegexSource(p)) ?? [];
    const isWorking = (screen: string) => working.some((rx) => rx.test(screen));
    expect(isWorking("  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts\n")).toBe(true);
    expect(isWorking("  Shift+Tab:mode  │  Ctrl+;:queue  │  Ctrl+x:shortcuts\n")).toBe(true);
    expect(
      isWorking("  Enter:queue  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+c:cancel\n"),
    ).toBe(true);
    expect(isWorking("  ⠴ Waiting for response… 0.1s        12s ⇣18.4k [stop]\n")).toBe(true);
    expect(
      isWorking(
        "  The docs explain [stop], Ctrl+c:cancel, and Ctrl+;:queue.\n  Shift+Tab:mode  │  Ctrl+x:shortcuts\n",
      ),
    ).toBe(false);

    // matchesWorkingScreen preserves line boundaries for `m`-flag Grok working patterns
    // even when transcript lines appear above the footer, while keeping whitespace
    // flattening for ordinary non-`m` working patterns.
    expect(matchesWorkingScreen(undefined, "anything")).toBe(false);
    expect(
      matchesWorkingScreen(
        grok.working,
        "Transcript line 1\nTranscript line 2\n  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts\n",
      ),
    ).toBe(true);
    expect(
      matchesWorkingScreen(
        grok.working,
        "Transcript mentioning [stop] and Ctrl+c:cancel\n  Shift+Tab:mode  │  Ctrl+x:shortcuts\n",
      ),
    ).toBe(false);
    expect(matchesWorkingScreen([/esc to interrupt/], "Working\n(10s • esc\n  to interrupt)")).toBe(
      true,
    );
  });

  it("finds the shared defaults file by walking upward", async () => {
    const found = await findSharedCliDefaultsPath(import.meta.url);
    expect(found.endsWith("default.config.yaml")).toBe(true);
  });

  it("throws when no shared defaults file exists in parent directories", async () => {
    const tempDir = path.join(os.tmpdir(), `agent-yes-config-shared-${Date.now()}-missing`);
    tempRoots.push(tempDir);
    await mkdir(tempDir, { recursive: true });

    await expect(
      findSharedCliDefaultsPath(pathToFileURL(path.join(tempDir, "entry.js")).href),
    ).rejects.toThrow("Unable to locate");
  });

  it("throws when the located shared defaults file is not an object", async () => {
    const tempDir = path.join(os.tmpdir(), `agent-yes-config-shared-${Date.now()}-invalid`);
    tempRoots.push(tempDir);
    await mkdir(tempDir, { recursive: true });
    await writeFile(path.join(tempDir, "default.config.yaml"), "123\n");

    await expect(
      loadSharedCliDefaults(pathToFileURL(path.join(tempDir, "entry.js")).href),
    ).rejects.toThrow("Invalid shared CLI defaults file");
  });

  it("recognizes valid and invalid regex source shapes", () => {
    expect(isRegexSource("^ready$")).toBe(true);
    expect(isRegexSource({ pattern: "^ready$", flags: "m" })).toBe(true);
    expect(isRegexSource({ pattern: "^ready$", flags: "ms", raw: true })).toBe(true);
    expect(isRegexSource({ pattern: 123 })).toBe(false);
    expect(isRegexSource({ pattern: "^ready$", flags: 1 })).toBe(false);
    expect(isRegexSource({ pattern: "^ready$", raw: "yes" })).toBe(false);
    expect(isRegexSource({ pattern: "^ready$", fullScreen: true })).toBe(true);
    expect(isRegexSource({ pattern: "^ready$", fullScreen: "yes" })).toBe(false);
  });

  it("keeps single-line and m-only typingRespond per bottom line, and scopes full-screen matching to fullScreen patterns", async () => {
    const clis = await loadSharedCliDefaults(import.meta.url);
    expect(hasFullScreenTypingRespond(undefined)).toBe(false);
    expect(hasFullScreenTypingRespond({ "y\n": [/^Confirm\?$/] })).toBe(false);
    // Claude's single-line `❯ ?No, exit` uses `m` without `s` and MUST stay per-line only.
    expect(hasFullScreenTypingRespond(clis.claude?.typingRespond)).toBe(false);
    expect(hasFullScreenTypingRespond(clis.glm?.typingRespond)).toBe(false);
    expect(hasFullScreenTypingRespond(clis.grok?.typingRespond)).toBe(true);

    // Claude's `❯ ?No, exit` matches on an active bottom line, NOT when scrolled up.
    expect(matchLineTypingRespond(clis.claude?.typingRespond, "❯ No, exit")).toEqual([
      { sendString: "\u001b[B", raw: false },
    ]);
    expect(
      matchFullScreenTypingRespond(
        clis.claude?.typingRespond,
        "❯ No, exit\nline2\nline3\nDone.\n❯ ",
      ),
    ).toEqual([]);

    // Line-anchored pattern without `s` matches an active bottom line...
    const singleLine = { "y\n": [/^Confirm\?$/], "1\n": [/1\. yes/] };
    expect(matchLineTypingRespond(singleLine, "Confirm?")).toEqual([
      { sendString: "y\n", raw: false },
    ]);
    // ...and never matches via full-screen scan when scrolled up.
    expect(matchFullScreenTypingRespond(singleLine, "1. yes\nConfirm?\nline3\nDone.\n❯ ")).toEqual(
      [],
    );
    expect(matchLineTypingRespond(undefined, "Confirm?")).toEqual([]);
    expect(matchFullScreenTypingRespond(undefined, "Confirm?")).toEqual([]);

    // Multi-line (`fullScreen: true` + `raw: true`) Grok trust dialog matches against visibleScreen
    // with `raw: true`, while ordinary custom rules default to `raw: false`.
    const fullDialog = [
      "          Do you trust the contents of this directory?",
      "                      /tmp/sample-project",
      "",
      "  Grok Build may run or modify contents in this directory,",
      "                     posing security risks.",
      "",
      "             Yes, proceed                 y",
      "             No, quit                     n",
    ].join("\n");
    expect(matchLineTypingRespond(clis.grok?.typingRespond, fullDialog)).toEqual([]);
    expect(matchFullScreenTypingRespond(clis.grok?.typingRespond, fullDialog)).toEqual([
      { sendString: "y\x7f", raw: true },
    ]);

    const custom = normalizeCliConfig({
      typingRespond: {
        confirm: [{ pattern: "Approve.*continue", flags: "s" }],
        k: [{ pattern: "Hotkey", raw: true }],
        f: [{ pattern: "Approve\\nto continue", flags: "m", fullScreen: true }],
      },
    });
    // The `s` flag alone never opts into full-screen matching: it stays per-line.
    expect(matchLineTypingRespond(custom.typingRespond, "Approve.*continue")).toEqual([
      { sendString: "confirm", raw: false },
    ]);
    expect(matchFullScreenTypingRespond(custom.typingRespond, "Approve\nto continue")).toEqual([
      { sendString: "f", raw: false },
    ]);
    // `raw: true` is honored for per-line matches too.
    expect(matchLineTypingRespond(custom.typingRespond, "Hotkey")).toEqual([
      { sendString: "k", raw: true },
    ]);
  });

  it("matches stateful /g and /y regexes on every call", () => {
    const typingRespond = { y: [/Trust/g], n: [/Trust/y] };
    for (let i = 0; i < 3; i++) {
      expect(matchLineTypingRespond(typingRespond, "Trust Other")).toEqual([
        { sendString: "y", raw: false },
        { sendString: "n", raw: false },
      ]);
    }
    const working = [/busy/g];
    expect(matchesWorkingScreen(working, "busy")).toBe(true);
    expect(matchesWorkingScreen(working, "busy")).toBe(true);
  });

  it("evaluates a /g enterExclude regex identically on consecutive calls", () => {
    const enterExclude = [/Do not enter/g];
    expect(anyMatchFresh(enterExclude, "Do not enter")).toBe(true);
    expect(anyMatchFresh(enterExclude, "Do not enter")).toBe(true);
    expect(anyMatchFresh(enterExclude, "Do not enter")).toBe(true);
    expect(anyMatchFresh(undefined, "x")).toBe(false);
  });

  it("writes a raw typing response once when stream and heartbeat both see the line", () => {
    const guard = new RawTypingGuard();
    const line = "Press any key";
    const sends: string[] = [];
    const respond = (via: string) => {
      if (guard.claim("k", line)) sends.push(via);
    };
    respond("stream");
    respond("heartbeat");
    respond("heartbeat");
    expect(sends).toEqual(["stream"]);
    // Line still on screen: stays suppressed. Once it leaves, a new prompt fires again.
    guard.retain(new Set([RawTypingGuard.key("k", line)]));
    respond("heartbeat");
    expect(sends).toEqual(["stream"]);
    guard.retain(new Set());
    respond("stream");
    expect(sends).toEqual(["stream", "stream"]);
  });

  it("scopes Grok's trust exclusion to a stale dialog above the footer", async () => {
    const grok = (await loadSharedCliDefaults(import.meta.url)).grok!;
    const excluded = (screen: string) => anyMatchFresh(grok.enterExclude, screen);
    const idle = "  \u2502 \u276f  \u2502\n  Shift+Tab:mode  \u2502  Ctrl+x:shortcuts\n";
    const dialog = [
      "Do you trust the contents of this directory?",
      "",
      "  Yes, proceed                 y",
      "  No, quit                     n",
    ].join("\n");
    // A normal idle prompt never blocks autoRetry or custom typing responses.
    expect(excluded(idle)).toBe(false);
    // A fresh welcome-screen dialog is not excluded, so the trust response fires.
    expect(excluded(dialog)).toBe(false);
    expect(matchFullScreenTypingRespond(grok.typingRespond, dialog)).toEqual([
      { sendString: "y\x7f", raw: true },
    ]);
    // A stale dialog above the live footer / prompt box is excluded.
    expect(excluded(dialog + "\n" + idle)).toBe(true);
  });

  it("sends a full-screen raw rule once per appearance, across unrelated repaints", () => {
    const guard = new RawTypingGuard();
    const hit = [{ sendString: "y", raw: true }];
    // Dialog appears: fires once.
    expect(selectFullScreenSends(guard, hit)).toEqual(hit);
    // Unrelated status-row repaints while the dialog stays visible: suppressed.
    expect(selectFullScreenSends(guard, hit)).toEqual([]);
    expect(selectFullScreenSends(guard, hit)).toEqual([]);
    // Dialog disappears, then reappears: re-armed.
    expect(selectFullScreenSends(guard, [])).toEqual([]);
    expect(selectFullScreenSends(guard, hit)).toEqual(hit);
    // Non-raw matches are unaffected.
    const plain = [{ sendString: "n", raw: false }];
    expect(selectFullScreenSends(guard, plain)).toEqual(plain);
    expect(selectFullScreenSends(guard, plain)).toEqual(plain);
  });
});
