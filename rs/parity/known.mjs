// Where the binary differs from the TypeScript on purpose, one case each.
// run.mjs fails when one of them stops differing, so that this list stays true,
// and when the binary prints something else than rs/parity/known.json says.
//
// `why` is for the reader; parity.mjs ignores it.
const agents = {
  "../home/.agent-yes/pids.jsonl": ["a", "b"]
    .map(
      (name) =>
        `{"pid":{{pid:${name}}},"cli":"claude","prompt":null,"cwd":"/srv/demo/${name}","log_file":null,` +
        `"status":"active","exit_code":null,"exit_reason":null,"started_at":{{ms:-9000}}}\n`,
    )
    .join(""),
};

const HELP = "The binary prints the command's help and exits 0; the TypeScript has none and fails.";
export default [
  ...["status", "tail", "cat", "read", "head", "result", "note", "key", "submit"]
    .concat(["select", "stop", "exit", "restart", "kill", "msgs"])
    .map((command) => ({ name: `${command} --help`, args: [command, "--help"], why: HELP })),
  {
    name: "status with two words",
    args: ["status", "demo", "nosuch"],
    files: agents,
    why: "Several words are one query for the binary; the TypeScript looks at the first only.",
  },
  {
    name: "ls --latest",
    args: ["ls", "--latest"],
    files: agents,
    // The columns are as wide as this run's pids.
    normalize: [[" {2,}", "  "]],
    why: "The TypeScript lists every agent although its help says only the most recent one.",
  },
  {
    name: "ls --latest --json",
    args: ["ls", "--latest", "--json"],
    files: agents,
    normalize: [
      ['"last_active": "[^"]+"', '"last_active": <T>'],
      ['"idle_for_s": (?:9|10)\\d{3}(?!\\d)', '"idle_for_s": <N>'],
    ],
    why: "The same for scripts: one row, where the TypeScript prints all.",
  },
  {
    name: "note --clear",
    args: ["note", "{{pid:a}}", "--clear", "--json"],
    files: agents,
    why: "Options of the binary's own (its help lists them); the TypeScript ignores them.",
  },
];
