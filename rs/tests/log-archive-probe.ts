// Run against a built runner: bun rs/tests/log-archive-probe.ts [binary]
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

if (process.argv.includes("--fixture")) {
  process.stdout.write("\x1b[?1049h\x1b[2J\x1b[HARCHIVE_HISTORY");
  setTimeout(() => {
    process.stdout.write("\x1b[2J\x1b[HARCHIVE_FINAL");
    setTimeout(() => {
      process.stdout.write("\x1b[?1049l");
      setTimeout(() => process.exit(0), 300);
    }, 300);
  }, 300);
} else {
  const binary = path.resolve(
    process.argv[2] ?? `rs/target/debug/agent-yes${process.platform === "win32" ? ".exe" : ""}`,
  );
  const root = path.resolve("tmp");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "log-archive-probe-"));
  try {
    await Bun.write(
      path.join(dir, ".agent-yes.config.json"),
      JSON.stringify({
        clis: { agy: { binary: process.execPath, defaultArgs: [import.meta.path, "--fixture"] } },
      }),
    );
    const child = Bun.spawn([binary, "--cli=agy", "--robust=false", "--no-tty"], {
      cwd: dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
      env: { ...process.env, AGENT_YES_HOME: path.join(dir, "global"), AGENT_YES_PID: "" },
    });
    const timeout = setTimeout(() => child.kill(), 15000);
    const code = await child.exited;
    clearTimeout(timeout);
    const files = await readdir(path.join(dir, ".agent-yes"));
    const gzip = files.find((file) => /^\d{8}\.\d{6}\.\d{3}Z\.raw\.log\.gz$/.test(file));
    const raw = files.some((file) => file.endsWith(".raw.log"));
    const replay = gzip
      ? gunzipSync(await readFile(path.join(dir, ".agent-yes", gzip))).toString()
      : "";
    const passed =
      code === 0 && !raw && replay.includes("ARCHIVE_HISTORY") && replay.includes("ARCHIVE_FINAL");
    console.log(passed ? "LOG_ARCHIVED_LOSSLESSLY" : "RAW_LOG_RETAINED_OR_ARCHIVE_MISSING");
    process.exitCode = passed ? 0 : 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
