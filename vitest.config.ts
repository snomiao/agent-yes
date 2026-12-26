/// <reference types="vitest" />
import os from "node:os";
import { defineConfig } from "vitest/config";

// One worker per IDLE core. Vitest otherwise sizes the pool to the core count,
// which on a shared box already running an agent fleet — loadavg at or above the
// core count BEFORE the suite starts — oversubscribes it: workers get starved
// and the run dies on "Timeout waiting for worker to respond" after several
// times the normal wall clock. (That failure is what pushes people to
// `git push --no-verify`, which then skips the gate on pushes that need it.)
// Sizing by FREE capacity means a busy host runs a narrower pool that actually
// finishes, while an idle host and CI are untouched: loadavg is ~0 there, and
// always 0 on Windows, so this evaluates to the core count as before.
// Override with VITEST_MAX_WORKERS=<n>.
const cpus = os.availableParallelism?.() ?? os.cpus().length;
const maxWorkers =
  Number(process.env.VITEST_MAX_WORKERS) ||
  Math.max(2, Math.min(cpus, Math.round(cpus - os.loadavg()[0])));

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    include: ["ts/**/*.spec.ts", "tests/ui-logic/**/*.spec.ts"],
    exclude: [
      // `*.bun.spec.ts` are the bun:test ports of these same specs (run by
      // `bun run test:bun`). They must never be picked up here: the originals
      // stay the vitest source of truth, and the ports import "bun:test",
      // which vitest cannot resolve.
      "**/*.bun.spec.ts",
      "ts/parseCliArgs.spec.ts",
      "ts/tests/mock-claude-cli.spec.ts",
      "ts/tests/rust-cwd.spec.ts",
      "node_modules/**/*",
    ],
    // Run test FILES in parallel across multiple forked processes. Forks (not
    // threads) are deliberate: subcommands.spec uses process.chdir() — which
    // throws in worker threads — and forks give each file its own process.env +
    // cwd, so per-file env/cwd mutations can't leak across files. Cross-file
    // filesystem collisions are avoided because every spec's temp dir is keyed by
    // process.pid or mkdtemp() (unique per fork), and tests WITHIN a file stay
    // sequential (sequence.concurrent: false). This replaces the old fully-serial
    // singleFork config, which made the suite ~Ncores× slower and — on a
    // CPU-oversubscribed host — wedged on fork spawn/terminate timeouts.
    fileParallelism: true,
    pool: "forks",
    // NOT `forks: { isolate: true }` / `poolOptions`: vitest 4 dropped per-pool
    // option objects, so that key was silently ignored. Isolation comes from the
    // top-level `isolate: true` below, which is the live setting.
    maxWorkers,
    sequence: {
      concurrent: false,
      hooks: "list",
    },
    testTimeout: 30000,
    hookTimeout: 30000,
    isolate: true,
    coverage: {
      provider: "v8",
      enabled: true,
      include: ["ts/**/*.ts"],
      exclude: [
        "ts/**/*.spec.ts",
        "ts/**/*.test.ts",
        "**/*.bun.spec.ts",
        // What the tests themselves are made with.
        "ts/tests/**",
        "ts/index.ts",
        "ts/cli.ts",
        "ts/postbuild.ts",
        "ts/pty.ts",
        "ts/pty-fix.ts",
        "ts/installEnv.ts",
        "ts/parseCliArgs.ts",
        "ts/rustBinary.ts",
        "ts/versionChecker.ts",
        "ts/agentRegistry.ts",
        "ts/logger.ts",
        "ts/SUPPORTED_CLIS.ts",
        "ts/webhookNotifier.ts",
        "ts/runningLock.ts",
        "ts/beta/**",
        "ts/core/**",
        "ts/resume/**",
        "ts/xterm-proxy.ts",
        // CLI subcommand dispatcher: testable paths covered, but the file
        // also contains a Windows named-pipe branch and an xterm-headless
        // import-failure fallback that aren't reachable on Linux CI.
        "ts/subcommands.ts",
        // `ay cron` / `ay schedules` shell — store files, ay ls/send, daemon loop and
        // OS autostart; the logic lives in schedules.ts (covered).
        "ts/schedulesCli.ts",
        // HTTP server and remote config — integration-test only (requires a
        // running server and network); unit coverage not meaningful here.
        "ts/serve.ts",
        // `ay ext` hub server, CLI shell and landing HTML — exercised end-to-end
        // by ext/e2e/run.ts (headless Chromium + real hub); the logic lives in
        // ts/ext/envelope.ts and ts/ext/state.ts (covered).
        "ts/ext/hub.ts",
        "ts/ext/cmd.ts",
        "ts/ext/landing.ts",
        // `ay callback` CLI + store IO — thin shell over callbackCore.ts (which
        // IS covered); the mint path needs a live agent record and daemon URL.
        "ts/callback.ts",
        // `ay share` CLI shell — TTY prompts, daemon install and spawning
        // tailscale/portless; its logic lives in shareCore.ts (covered).
        "ts/shareCmd.ts",
        // `ay ch` CLI shell — a thin dispatcher over the fully-covered channels
        // core (ts/channels/*, unit-tested in ts/channels/*.spec.ts) plus a
        // signal-driven `tail -f` follow loop and TTY/stderr branches that are
        // integration-only (same rationale as callback.ts). Its happy paths are
        // still exercised end-to-end in ts/channels.spec.ts.
        "ts/channels.ts",
        // Re-export barrel — no logic to cover (same rationale as ts/index.ts).
        "ts/channels/index.ts",
        // Channels WebRTC mesh peer — needs a live signaling server + real
        // DataChannel + node-datachannel native addon; proven via the mesh
        // integration script, not unit-testable (same rationale as share.ts /
        // webrtcRemote.ts). Its pure helpers (op/store/hlc) live in covered modules.
        "ts/channels/peer.ts",
        // Browser AyChannel client + floating widget — needs a DOM + real
        // RTCPeerConnection + a live mesh; verified in a browser, not unit-testable
        // (its store backend store.browser.ts IS covered, and it delegates all CRDT
        // logic to the covered core). Same rationale as peer.ts.
        "ts/channels/browser.ts",
        // `ay term` CLI shell — thin dispatcher over buildTermEmbedSnippet (pure,
        // unit-tested in ts/terminal.spec.ts); the flag/stderr-guidance branches are
        // integration-only. Same rationale as ts/channels.ts.
        "ts/terminal.ts",
        // Browser AyTerminal client + xterm widget — needs a DOM + xterm + a live
        // daemon SSE stream; verified in a browser, not unit-testable. Same
        // rationale as ts/channels/browser.ts.
        "ts/terminal/browser.ts",
        // `ay widget`/`ay mint` CLI shell — thin dispatcher over the daemon broker;
        // integration-only (needs a live daemon + a browser widget). Same rationale
        // as ts/terminal.ts / ts/channels.ts.
        "ts/widget.ts",
        // Browser AyWidget sensor — needs a DOM + live daemon SSE; verified in a
        // browser, not unit-testable (same rationale as ts/terminal/browser.ts).
        "ts/widget/browser.ts",
        // Aggregate widget re-export barrel — no logic (same rationale as ts/index.ts).
        "ts/widgets.ts",
        "ts/remotes.ts",
        // WebRTC share bridge — needs a peer + signaling server; proven e2e, not
        // unit-testable.
        "ts/share.ts",
        // WebRTC remote client/bridge — the inverse of share.ts; needs a live
        // peer + signaling server + DataChannel. Pure helpers (parseWebrtcLink /
        // isWebrtcSpec) are unit-tested in webrtcRemote.spec.ts; the connection
        // and HTTP bridge are integration-only (same rationale as share.ts).
        "ts/webrtcRemote.ts",
        // Port-exposure daemon — dials the edge relay over a WebSocket and runs
        // the codehost/tunnel host; needs a live relay + local server. Proven
        // e2e (wrangler dev + real HTTP/SSE/WS), not unit-testable (same
        // rationale as share.ts / webrtcRemote.ts).
        "ts/expose.ts",
        // linkBunBinsToSystemPath is POSIX-only by design (returns null on
        // win32 before touching anything), so on Windows nearly all of its
        // branches are unreachable and the file would sink the coverage gate.
        // Measured on POSIX runners, where the code path actually exists.
        ...(process.platform === "win32" ? ["ts/systemPathLink.ts"] : []),
        // procStats reads /proc on Linux and shells out to `ps` everywhere else,
        // so its two I/O halves are mutually exclusive by platform and NO single
        // runner can cover both. Windows has neither, leaving the whole /proc
        // half structurally dead there. The tests still RUN on Windows (they
        // assert the degrade-to-empty contract); this only takes the file out of
        // the coverage denominator, where it is measured on the POSIX runners.
        ...(process.platform === "win32" ? ["ts/procStats.ts"] : []),
        // `ay kill` refuses on win32 (no process table), so its real-process
        // specs are skipped there; the console's /api/kill 501s likewise.
        ...(process.platform === "win32" ? ["ts/cmdKill.ts", "ts/forceKill.ts"] : []),
        // Guided onboarding — the workspace-setting path is unit-tested
        // (setup.spec.ts); the TTY prompt and the daemon install it delegates to
        // are integration-only.
        "ts/setup.ts",
        // Scheduling — the cron/quoting helpers are unit-tested (schedule.spec.ts);
        // the oxmgr registration paths are integration-only.
        "ts/schedule.ts",
        // oxmgr init-system registration — a thin Bun.spawn(`oxmgr service …`)
        // wrapper that registers launchd/systemd/Task Scheduler. Platform- and
        // process-bound (same "oxmgr registration is integration-only" rationale
        // as schedule.ts); mocking the spawn would only test the mock.
        "ts/oxmgrService.ts",
        // notifyd daemon runtime — the singleton run loop (runDaemon: an interval
        // heartbeat that refreshes the owner lock, SIGINT/SIGTERM cleanup handlers,
        // and a `while (running)` reconcile/sweep loop) plus ensureDaemon's process
        // spawn are integration-only (need a live long-running process + real
        // signals; same rationale as serve.ts/schedule.ts). The pure lock/status/
        // reconcile helpers (acquireDaemonLock, daemonStatus, requestDaemonStop,
        // reconcileFromInboxes) ARE unit-tested in notifyDaemon.spec.ts.
        "ts/notifyDaemon.ts",
        // The front door's proof (docs/front-door.md): the reference, its oracle
        // and the fixture generator. Not product code and not shipped; the
        // generator's --write path and the oracle's failure branches never run
        // in a green suite. ts/ayScript.ts and ts/nativeMigration.ts stay in.
        "ts/frontDoor/**",
        // The end-to-end script of the proof: ts/tests/front-door-e2e.spec.ts
        // imports failuresOf from it, which pulls the whole script into the
        // report although it runs as a child process (not shipped either).
        "tests/front-door/**",
        // `ay box` engine-bound shells: the Docker CLI backend, the run
        // orchestrator, the doctor's live probes and the setup/config TTY
        // verbs all need a real container engine (and, for setup, a TTY).
        // Their pure logic — run plan, docker argv, firewall/entrypoint
        // generation, credential stripping/staging/watching, probes, prefs —
        // lives in sibling modules that ARE unit-tested (ts/box/*.spec.ts);
        // these are proven live with `ay box doctor` and a real boxed run.
        "ts/box/dockerBackend.ts",
        "ts/box/run.ts",
        "ts/box/doctor.ts",
        "ts/box/cmd.ts",
        // `ay box` is POSIX-only for now (shell shim, /bin/sh janitor, Linux
        // containers); it refuses to run on Windows and its specs skip there.
        ...(process.platform === "win32" ? ["ts/box/**"] : []),
      ],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 90,
        statements: 90,
      },
    },
  },
  define: {
    "import.meta.vitest": false,
  },
});
