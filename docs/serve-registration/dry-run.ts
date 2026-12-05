// Offline fixture reader: does not execute supervisor commands or inspect a host.
import { readFile } from "node:fs/promises";
import { analyzeRegistrationSnapshot } from "../../ts/serveRegistrationInventory.ts";

const path = process.argv[2];
if (!path || process.argv.length !== 3) {
  console.error("Usage: bun docs/serve-registration/dry-run.ts <snapshot.json>");
  process.exitCode = 1;
} else {
  try {
    const result = analyzeRegistrationSnapshot(JSON.parse(await readFile(path, "utf8")));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.outcome === "conflict" ? 2 : result.outcome === "unknown" ? 3 : 0;
  } catch {
    console.error("Invalid or unreadable inventory snapshot");
    process.exitCode = 1;
  }
}
