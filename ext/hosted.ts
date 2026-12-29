// The agent-yes.com copy of the ext: `bun ext/hosted.ts <outDir> [siteOrigin]`.
// Writes <outDir>/agent-yes.user.js and <outDir>/index.html (served at
// <site>/ext/). The script installs and updates from the site and keeps the
// site's console (<site>/w/) open, while its hub is the one `ay ext up` starts
// on the visitor's machine (http://127.0.0.1:5262/agent-yes).
// lab/ui/cf/build-assets.sh runs it for prod and beta deploys.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { landingHtml } from "../ts/ext/landing.ts";

const [outArg, siteArg = "https://agent-yes.com"] = process.argv.slice(2);
if (!outArg) {
  console.error("usage: bun ext/hosted.ts <outDir> [siteOrigin]");
  process.exit(2);
}
const out = path.resolve(outArg);
const site = siteArg.replace(/\/+$/, "");
const here = import.meta.dirname;
mkdirSync(out, { recursive: true });

// Its own outDir, so a running `ay ext dev` watcher's build lock does not apply.
const r = spawnSync("bun", ["x", "vite", "build", "--bypass-lock"], {
  cwd: here,
  stdio: "inherit",
  env: {
    ...process.env,
    AY_EXT_ORIGIN: "http://127.0.0.1:5262",
    AY_EXT_BASE: "/agent-yes",
    AY_EXT_PAGE: `${site}/ext`,
    AY_EXT_RELAY: `${site}/w/`,
    AY_EXT_OUT: out,
  },
});
if (r.status !== 0) process.exit(r.status ?? 1);

const script = readFileSync(path.join(out, "agent-yes.user.js"), "utf8");
const version = script.match(/\/\/ @version\s+(\S+)/)?.[1] ?? null;
writeFileSync(
  path.join(out, "index.html"),
  landingHtml({ pageBase: "/ext", version, origin: site, hosted: true }),
);
console.log(`ay ext ${version} → ${out}`);
