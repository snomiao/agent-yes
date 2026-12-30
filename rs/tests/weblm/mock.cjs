// Only this shim is on the fixture PATH. No real rech client or credentials.
const { readFileSync, statSync } = require("node:fs");
const assert = require("node:assert/strict");
const env = process.env,
  args = process.argv.slice(2);
assert.deepEqual(args.splice(0, 4), ["--on", "here", "--profile", env.RECHROME_PROFILE]);
for (const key of ["RECHROME_URL", "RECH_ON", "PLAYWRIGHT_MCP_PROFILE_DIRECTORY"])
  assert.equal(env[key], undefined);
const session = args.shift(),
  kind = args[0];
assert.match(session, /^-s=weblm-claude-[a-f0-9]{20}$/);
let script;
if (kind === "open") assert.deepEqual(args, ["open", "--bg"]);
else {
  assert.deepEqual(args.slice(0, 2), ["run-code", "--filename"]);
  assert.deepEqual(args.slice(3), ["--wait", "none", "--json"]);
  assert.equal(statSync(args[2]).mode & 0o077, 0);
  script = readFileSync(args[2], "utf8");
}
const req = require("node:http").request(
  { socketPath: env.SOCKET, method: "POST", path: "/" },
  (res) => {
    let data = "";
    res.on("data", (b) => (data += b));
    res.on("end", () => {
      if (res.statusCode !== 200) process.exit(1);
      if (kind === "run-code") process.stdout.write(data);
    });
  },
);
req.end(JSON.stringify({ session, kind, script, profile: env.RECHROME_PROFILE }));
