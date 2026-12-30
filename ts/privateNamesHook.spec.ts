import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { mkdtemp, realpath, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

// The hooks keep machine names out of this public repository. The names come
// from a private list outside it; an address git made up from the host name is
// refused even without a list.
const SCRIPT = path.resolve(__dirname, "..", ".husky", "private-names.sh");
const ZERO = "0".repeat(40);

describe.skipIf(process.platform === "win32")("private names hook", () => {
  let root: string;
  let repo: string;
  let list: string;
  let env: NodeJS.ProcessEnv;

  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  const run = (args: string[], input = "") => {
    const out = spawnSync("sh", [SCRIPT, ...args], { cwd: repo, env, input, encoding: "utf8" });
    return { status: out.status, stderr: out.stderr };
  };
  const stage = async (file: string, body: string) => {
    await writeFile(path.join(repo, file), body);
    git("add", "-A");
  };
  const message = async (text: string) => {
    const file = path.join(root, "MSG");
    await writeFile(file, text);
    return run(["message", file]);
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "private-names-")));
    list = path.join(root, "names");
    // A scratch repo must not inherit GIT_DIR & co from a hook, nor the
    // developer's own config and private list.
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    } as NodeJS.ProcessEnv;
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  beforeEach(async () => {
    repo = await mkdtemp(path.join(root, "repo-"));
    git("init", "-q");
    git("config", "user.name", "alice");
    git("config", "user.email", "alice@example.invalid");
    git("config", "hooks.privateNames", list);
    await writeFile(list, "# my machines\n\nwombat   # the laptop\nzebra-9\n");
  });

  it("passes a clean commit", async () => {
    await stage("a.txt", "laptop, wombats, xwombat\n");
    expect(run(["staged"])).toEqual({ status: 0, stderr: "" });
    expect((await message("fix: all good\n")).status).toBe(0);
  });

  it("finds a listed name in added lines, in any letter case", async () => {
    await stage("a.txt", "ok\nssh Wombat\n");
    const out = run(["staged"]);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("ssh Wombat");
    expect(out.stderr).not.toContain("+ok");
  });

  it("finds a listed name in a file name", async () => {
    await stage("zebra-9.txt", "ok\n");
    expect(run(["staged"]).status).toBe(1);
  });

  it("allows removing a name that is already there", async () => {
    await stage("a.txt", "wombat\n");
    git("commit", "-q", "-m", "old");
    await stage("a.txt", "laptop\n");
    expect(run(["staged"]).status).toBe(0);
  });

  it("checks the message, but not git's own comments or the -v diff", async () => {
    expect((await message("fix: seen on wombat\n")).status).toBe(1);
    const scissors = "# ------------------------ >8 ------------------------";
    expect((await message(`fix: ok\n# On branch wombat\n${scissors}\n-wombat\n`)).status).toBe(0);
  });

  it.each(["alice@box.local", "alice@box.tail0000.ts.net", "alice@box.(none)"])(
    "refuses the machine address %s without any list",
    async (email) => {
      git("config", "hooks.privateNames", path.join(root, "missing"));
      expect((await message(`fix: ok\n\nCo-authored-by: Alice <${email}>\n`)).status).toBe(1);
      git("config", "user.email", email);
      expect(run(["staged"]).status).toBe(1);
      expect((await message("fix: wombat is fine without a list\n")).status).toBe(0);
    },
  );

  it("accepts ordinary addresses", async () => {
    const text = "Co-authored-by: A <1+a@users.noreply.github.com>\nB <b@local.example.com>\n";
    expect((await message(`fix: ok\n\n${text}`)).status).toBe(0);
  });

  it("checks unpublished commits on push, and skips published ones and deletions", async () => {
    await stage("a.txt", "wombat\n");
    git("commit", "-q", "-m", "old");
    const old = git("rev-parse", "HEAD");
    const push = (sha: string) => run(["push"], `refs/heads/x ${sha} refs/heads/x ${ZERO}\n`);
    expect(push(old).status).toBe(1);
    git("update-ref", "refs/remotes/origin/main", old);
    expect(push(old).status).toBe(0);
    await stage("a.txt", "laptop\n");
    git("commit", "-q", "-m", "clean");
    expect(push(git("rev-parse", "HEAD")).status).toBe(0);
    git("commit", "-q", "--allow-empty", "-m", "seen on zebra-9");
    expect(push(git("rev-parse", "HEAD")).status).toBe(1);
    expect(push(ZERO).status).toBe(0);
    expect(run(["push"], "\n").status).toBe(0);
  });
});
