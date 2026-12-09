// Exercise the actual runner with a synthetic CLI that redraws after /usage.
// Run: bun rs/tests/quota-usage-probe.ts [path-to-agent-yes-binary]
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";

if (process.argv.includes("--fixture")) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write(
    "\x1b[2J\x1b[H⚠ Individual quota reached. Resets in 4m56s.\r\n" +
      "Error ID: synthetic-quota-1\r\n> \r\n? for shortcuts",
  );
  let input = "";
  let redraw: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  process.stdin.on("data", (chunk) => {
    if (finished) return;
    input += chunk.toString();
    if (input.includes("/usage") && !redraw) {
      redraw = setInterval(() => {
        process.stdout.write("\x1b[2J\x1b[H> /usage\r\n? for shortcuts");
      }, 200);
    }
    if (input.includes("/usage\r")) {
      finished = true;
      clearInterval(redraw);
      process.stdout.write("\r\nUSAGE_SUBMITTED\r\n");
      // Let the wrapper drain the last PTY frame before it sees child exit.
      setTimeout(() => process.exit(0), 500);
    }
  });
  setTimeout(() => {
    if (finished) return;
    finished = true;
    clearInterval(redraw);
    process.stdout.write("\r\nUSAGE_NOT_SUBMITTED\r\n");
    setTimeout(() => process.exit(1), 500);
  }, 18000);
} else {
  const binary = resolve(
    process.argv[2] ?? `rs/target/debug/agent-yes${process.platform === "win32" ? ".exe" : ""}`,
  );
  const scratchRoot = resolve("tmp");
  await mkdir(scratchRoot, { recursive: true });
  const dir = await mkdtemp(join(scratchRoot, "quota-usage-probe-"));
  try {
    await Bun.write(
      join(dir, ".agent-yes.config.json"),
      JSON.stringify({
        clis: {
          agy: {
            binary: process.execPath,
            defaultArgs: [import.meta.path, "--fixture"],
            ready: ["\\? for shortcuts"],
            working: [],
            needsInput: [],
            enter: [],
            typingRespond: {},
            quotaWait: true,
          },
        },
      }),
    );
    const child = Bun.spawn([binary, "--cli=agy", "--robust=false", "--no-tty"], {
      cwd: dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        RUST_LOG: "error",
        AGENT_YES_HOME: join(dir, "global"),
        AGENT_YES_PID: "",
      },
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const [stdout, stderr, code] = await Promise.race([
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Probe timed out")), 30000);
        }),
      ]);
      const submitted = stdout.includes("USAGE_SUBMITTED");
      console.log(submitted ? "USAGE_SUBMITTED" : "USAGE_NOT_SUBMITTED");
      if (!submitted) console.error(stdout, stderr);
      process.exitCode = submitted && code === 0 ? 0 : 1;
    } finally {
      clearTimeout(timeout);
      // Do not await pipe readers after a timeout: a descendant may hold them.
      if (child.exitCode === null) child.kill();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
