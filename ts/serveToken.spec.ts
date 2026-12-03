import { execFile, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { loadOrCreateServeToken, readServeToken } from "./serveToken.ts";

const run = promisify(execFile);

type Ops = NonNullable<Parameters<typeof loadOrCreateServeToken>[1]>;
type Handle = Parameters<NonNullable<Ops["write"]>>[0];

/** What `link` throws on a filesystem without hard links. */
const noHardLinks = async () => {
  throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
};
const BOTH_PATHS: Ops[] = [{}, { link: noHardLinks }];

/** A pid that certainly belonged to a process that has exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** Everything next to the token but the token itself: temps and locks. */
const leftovers = async (dir: string) =>
  (await readdir(dir)).filter((name) => name !== ".serve-token").sort();
const homes: string[] = [];
async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "ay-token-test-"));
  homes.push(dir);
  return { dir, file: path.join(dir, ".serve-token") };
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("concurrent creators return one complete private token and remove temporary files", async () => {
  const { dir, file } = await fresh();
  const tokens = await Promise.all(Array.from({ length: 32 }, () => loadOrCreateServeToken(file)));
  expect(new Set(tokens).size).toBe(1);
  expect(tokens.every((token) => token.length >= 40)).toBe(true);
  expect((await readServeToken(file)) === tokens[0]).toBe(true);
  expect(await readdir(dir)).toEqual([".serve-token"]);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
});

it("preserves an existing token and never mints on a read-only lookup", async () => {
  const { file, dir } = await fresh();
  expect(await readServeToken(file)).toBeNull();
  expect(await readdir(dir)).toEqual([]);
  await writeFile(file, "synthetic-existing-token\n", { mode: 0o600 });
  expect(await loadOrCreateServeToken(file)).toBe("synthetic-existing-token");
  expect(await readFile(file, "utf8")).toBe("synthetic-existing-token\n");
});

it("refuses to replace an empty existing token and propagates read errors", async () => {
  const { file, dir } = await fresh();
  await writeFile(file, "", { mode: 0o600 });
  const refused = loadOrCreateServeToken(file, { waitMs: 60 });
  await expect(refused).rejects.toThrow(file);
  await expect(refused).rejects.toThrow("is empty; delete it and restart `ay serve`");
  expect((await stat(file)).size).toBe(0);
  expect(await readdir(dir)).toEqual([".serve-token"]);
  await expect(loadOrCreateServeToken(path.join(file, "child"))).rejects.toBeDefined();
});

it("separate processes converge on the file token without exposing a partial value", async () => {
  const { file, dir } = await fresh();
  const source = new URL("./serveToken.ts", import.meta.url).href;
  const script = `const {loadOrCreateServeToken}=await import(process.env.AY_TEST_MODULE); const {writeFile,access}=await import('node:fs/promises'); await writeFile(process.env.AY_TEST_READY,'ready'); const end=Date.now()+10000; while(true){try{await access(process.env.AY_TEST_GATE);break}catch{if(Date.now()>end)process.exit(2); await new Promise(r=>setTimeout(r,5))}} const token=await loadOrCreateServeToken(process.env.AY_TEST_TOKEN_PATH); await writeFile(process.env.AY_TEST_RECEIPT,token,{mode:0o600});`;
  const gate = path.join(dir, "gate");
  const children = Array.from({ length: 8 }, (_, i) =>
    run("bun", ["-e", script], {
      env: {
        ...process.env,
        AY_TEST_MODULE: source,
        AY_TEST_TOKEN_PATH: file,
        AY_TEST_GATE: gate,
        AY_TEST_READY: path.join(dir, `ready-${i}`),
        AY_TEST_RECEIPT: path.join(dir, `receipt-${i}`),
      },
      timeout: 15000,
    }),
  );
  const deadline = Date.now() + 10000;
  while ((await readdir(dir)).filter((name) => name.startsWith("ready-")).length !== 8) {
    if (Date.now() > deadline) throw new Error("Token workers did not reach the barrier");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(gate, "go");
  await Promise.all(children);
  const token = await readServeToken(file);
  expect(Boolean(token && token.length >= 40)).toBe(true);
  const receipts = await Promise.all(
    Array.from({ length: 8 }, (_, i) => readFile(path.join(dir, `receipt-${i}`), "utf8")),
  );
  expect(receipts.every((value) => value === token)).toBe(true);
  expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
}, 20000);

it("waits for a token file that was created but not written yet", async () => {
  const { file } = await fresh();
  await writeFile(file, "");
  const late = new Promise<void>((resolve) =>
    setTimeout(() => void writeFile(file, "synthetic-late-token").then(resolve), 80),
  );
  const [token] = await Promise.all([loadOrCreateServeToken(file), late]);
  expect(token).toBe("synthetic-late-token");
});

it("falls back to a locked rename where the filesystem has no hard links", async () => {
  for (let round = 0; round < 5; round++) {
    const { dir } = await fresh();
    // A state dir that does not exist yet, too.
    const file = path.join(dir, "state", ".serve-token");
    const tokens = await Promise.all(
      Array.from({ length: 16 }, () => loadOrCreateServeToken(file, { link: noHardLinks })),
    );
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toMatch(/^[0-9a-f]{40}$/);
    expect(await readFile(file, "utf8")).toBe(tokens[0]);
    expect(await leftovers(path.dirname(file))).toEqual([]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
});

it("never lets a reader see a token whose write is split", async () => {
  for (const ops of BOTH_PATHS) {
    const { dir, file } = await fresh();
    // What a reader finds at the final name halfway through each write.
    const seen: (string | null)[] = [];
    const write = async (handle: Handle, token: string) => {
      await handle.write(token.slice(0, 5));
      seen.push(await readServeToken(file));
      await handle.write(token.slice(5));
    };
    const token = await loadOrCreateServeToken(file, { ...ops, write });
    expect(await readFile(file, "utf8")).toBe(token);
    expect(seen).toEqual([null]);
    expect(await leftovers(dir)).toEqual([]);
  }
});

it("publishes nothing when the sync fails", async () => {
  for (const ops of BOTH_PATHS) {
    const { dir, file } = await fresh();
    const seen: boolean[] = [];
    const sync = async () => {
      seen.push((await readServeToken(file)) !== null);
      throw Object.assign(new Error("synthetic sync failure"), { code: "EIO" });
    };
    await expect(loadOrCreateServeToken(file, { ...ops, sync, waitMs: 60 })).rejects.toThrow(
      "synthetic sync failure",
    );
    // Nobody could have read the unsynced token: it never had the name.
    expect(seen).toEqual([false]);
    expect(await leftovers(dir)).toEqual([]);
    expect(await readServeToken(file)).toBeNull();
    const token = await loadOrCreateServeToken(file);
    expect(await readFile(file, "utf8")).toBe(token);
  }
});

it("breaks a lock left by a dead publisher", async () => {
  const { dir, file } = await fresh();
  await mkdir(`${file}.lock`);
  await writeFile(path.join(`${file}.lock`, "owner"), String(deadPid()));
  const token = await loadOrCreateServeToken(file, { link: noHardLinks });
  expect(await readFile(file, "utf8")).toBe(token);
  expect(await leftovers(dir)).toEqual([]);
});

it("waits on a live lock, then gives up without breaking it", async () => {
  const { dir, file } = await fresh();
  const lock = `${file}.lock`;
  await mkdir(lock);
  await writeFile(path.join(lock, "owner"), String(process.pid));
  const waited = loadOrCreateServeToken(file, { link: noHardLinks, waitMs: 60 });
  await expect(waited).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await expect(waited).rejects.toThrow(lock);
  expect(await readFile(path.join(lock, "owner"), "utf8")).toBe(String(process.pid));
  expect(await leftovers(dir)).toEqual([".serve-token.lock"]);
});

it("sweeps only old temp files of dead publishers", async () => {
  const { dir, file } = await fresh();
  const dead = deadPid();
  const names = {
    oldDead: `.serve-token.${dead}.aaaa.tmp`,
    oldLive: `.serve-token.${process.pid}.bbbb.tmp`, // a paused publisher
    newDead: `.serve-token.${dead}.cccc.tmp`,
    noPid: ".serve-token.x.dddd.tmp",
    unrelated: "other.1111.tmp",
  };
  for (const name of Object.values(names)) await writeFile(path.join(dir, name), "synthetic");
  const old = new Date(Date.now() - 120_000);
  for (const name of [names.oldDead, names.oldLive, names.noPid, names.unrelated])
    await utimes(path.join(dir, name), old, old);
  await loadOrCreateServeToken(file);
  expect(await leftovers(dir)).toEqual(
    [names.oldLive, names.newDead, names.noPid, names.unrelated].sort(),
  );
});

it.skipIf(process.platform === "win32")(
  "a dangling symlink fails within the wait instead of spinning",
  async () => {
    const { dir, file } = await fresh();
    // Reads as missing, yet both link and "wx" see it as existing.
    await symlink(path.join(dir, "missing-target"), file);
    await expect(loadOrCreateServeToken(file, { waitMs: 60 })).rejects.toThrow("is empty");
    expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "surfaces a state dir it cannot write instead of retrying",
  async () => {
    const { dir, file } = await fresh();
    await chmod(dir, 0o500);
    try {
      await expect(loadOrCreateServeToken(file)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(dir, 0o700);
    }
  },
);
