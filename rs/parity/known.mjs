// Where the binary differs from the TypeScript on purpose, one case each.
// run.mjs fails when one of them stops differing, so that this list stays true.
//
// `why` is for the reader; parity.mjs ignores it.
const agents = {
  "../home/.agent-yes/pids.jsonl": ["a", "b"]
    .map(
      (name) =>
        `{"pid":{{pid:${name}}},"cli":"claude","prompt":null,"cwd":"/srv/demo/${name}","log_file":null,` +
        `"status":"active","exit_code":null,"exit_reason":null,"started_at":{{ms:-90}}}\n`,
    )
    .join(""),
};

const HELP = "The binary prints the command's help and exits 0; the TypeScript has none and fails.";
export default [
  ...["status", "tail", "cat", "read", "head", "result", "note", "key", "submit"]
    .concat(["stop", "exit", "restart", "kill", "msgs"])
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
    why: "The TypeScript lists every agent although its help says only the most recent one.",
  },
  {
    name: "note --clear",
    args: ["note", "{{pid:a}}", "--clear", "--json"],
    files: agents,
    why: "Options of the binary's own (its help lists them); the TypeScript ignores them.",
  },
];
