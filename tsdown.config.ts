import { defineConfig } from "tsdown";

export default defineConfig({
  // Object form so the browser channels lib emits as dist/channels.js (the
  // `agent-yes/channels` subpath target), not dist/browser.js.
  entry: {
    cli: "./ts/cli.ts",
    // Loaded by the bin wrappers before cli.js for the `ay ls --json` fast
    // path; node builtins only, so it stays a tiny standalone file.
    "native-ls": "./ts/nativeLs.ts",
    index: "./ts/index.ts",
    channels: "./ts/channels/browser.ts",
    terminal: "./ts/terminal/browser.ts",
    widget: "./ts/widget/browser.ts",
    widgets: "./ts/widgets.ts",
  },
  outDir: "dist",
  platform: "node",
  sourcemap: true,
  external: [
    "@snomiao/bun-pty",
    "bun-pty",
    "node-pty",
    "from-node-stream",
    "bun",
    "systray2",
    // codehost/provision is resolved at runtime (bun link) — never bundle it,
    // so a missing link degrades to a 501 instead of breaking the build.
    // codehost/tunnel is the opposite: a pure-TS devDependency that MUST be
    // bundled (ay expose runs on machines that never install codehost).
    /^codehost\/provision(\/|$)/,
  ],
  format: "esm",
  outExtensions: () => ({ js: ".js" }),
  inlineOnly: false,
});
