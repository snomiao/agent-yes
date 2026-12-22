import { execFile, spawnSync } from "node:child_process";
import {
  chmod,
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
import { afterEach, expect, it, vi } from "vitest";
import { loadOrCreateServeToken, readServeToken } from "./serveToken.ts";

const run = promisify(execFile);

type Ops = NonNullable<Parameters<typeof loadOrCreateServeToken>[1]>;
type Handle = Parameters<NonNullable<Ops["write"]>>[0];

/** What `link` throws on a filesystem without hard links. */
const noHardLinks = async () => {
  throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
};

/**
 * A pid the probe reports as exited (ESRCH), on every OS. A real exited pid
 * could be reused on Windows before the check, since Node cannot keep an
 * exited child's handle open; the real ESRCH path has its own Unix test.
 */
const DEAD = 2_147_483_646;
async function withDeadPid<T>(run: () => Promise<T>): Promise<T> {
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === DEAD) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    return realKill(pid, signal);
  });
  try {
    return await run();
  } finally {
    kill.mockRestore();
  }
}

/** Everything next to the token but the token itself. */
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
  try {
    const deadline = Date.now() + 10000;
    while ((await readdir(dir)).filter((name) => name.startsWith("ready-")).length !== 8) {
      if (Date.now() > deadline) throw new Error("Token workers did not reach the barrier");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await writeFile(gate, "go");
    await Promise.all(children);
  } finally {
    // Settle every worker even when the barrier failed: each gives up on the
    // gate after 10 s (and execFile kills it at 15 s), so nothing rejects
    // unhandled after the test.
    await Promise.allSettled(children);
  }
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

/** 16 concurrent loaders × 5 rounds; every `fallbackEvery`-th one lacks hard links. */
async function race(fallbackEvery: number) {
  for (let round = 0; round < 5; round++) {
    const { dir } = await fresh();
    // A state dir that does not exist yet, too.
    const file = path.join(dir, "state", ".serve-token");
    const tokens = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        loadOrCreateServeToken(file, i % fallbackEvery === 0 ? { link: noHardLinks } : {}),
      ),
    );
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).toMatch(/^[0-9a-f]{40}$/);
    expect(await readFile(file, "utf8")).toBe(tokens[0]);
    expect(await leftovers(path.dirname(file))).toEqual([]);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
}

it("falls back to an exclusive create where the filesystem has no hard links", () => race(1));

it("mixed link and fallback publishers agree on one token", () => race(2));

it("a fallback publisher adopts a token linked while it wrote", async () => {
  const { dir, file } = await fresh();
  let linked: string | undefined;
  // The linking publisher runs to completion inside the fallback publisher's
  // first write, after it found no token.
  const write = async (handle: Handle, token: string) => {
    linked ??= await loadOrCreateServeToken(file);
    await handle.writeFile(token);
  };
  const adopted = await loadOrCreateServeToken(file, { link: noHardLinks, write });
  expect(adopted).toBe(linked);
  expect(await readFile(file, "utf8")).toBe(linked);
  expect(await leftovers(dir)).toEqual([]);
});

it("a linking publisher adopts a token created while it wrote", async () => {
  const { dir, file } = await fresh();
  let created: string | undefined;
  const write = async (handle: Handle, token: string) => {
    created ??= await loadOrCreateServeToken(file, { link: noHardLinks });
    await handle.writeFile(token);
  };
  const adopted = await loadOrCreateServeToken(file, { write });
  expect(adopted).toBe(created);
  expect(await readFile(file, "utf8")).toBe(created);
  expect(await leftovers(dir)).toEqual([]);
});

it("never lets a reader see a split write on the link path", async () => {
  const { dir, file } = await fresh();
  // What a reader finds at the final name halfway through the write.
  const seen: (string | null)[] = [];
  const write = async (handle: Handle, token: string) => {
    await handle.write(token.slice(0, 5));
    seen.push(await readServeToken(file));
    await handle.write(token.slice(5));
  };
  const token = await loadOrCreateServeToken(file, { write });
  expect(await readFile(file, "utf8")).toBe(token);
  expect(seen).toEqual([null]);
  expect(await leftovers(dir)).toEqual([]);
});

const failure = (what: string) =>
  Object.assign(new Error(`synthetic ${what} failure`), { code: "EIO" });

it("publishes nothing when the sync before linking fails", async () => {
  const { dir, file } = await fresh();
  const sync = async () => {
    throw failure("sync");
  };
  await expect(loadOrCreateServeToken(file, { sync, waitMs: 60 })).rejects.toThrow(
    "synthetic sync failure",
  );
  expect(await leftovers(dir)).toEqual([]);
  expect(await readServeToken(file)).toBeNull();
  const token = await loadOrCreateServeToken(file);
  expect(await readFile(file, "utf8")).toBe(token);
});

it("keeps a visible fallback token when its sync fails", async () => {
  const { file } = await fresh();
  let calls = 0;
  // The first sync is the temp file's; the second, the final name's.
  const sync = async (handle: Handle) => {
    if (++calls === 1) return handle.sync();
    throw failure("sync");
  };
  const token = await loadOrCreateServeToken(file, { link: noHardLinks, sync });
  expect(calls).toBe(2);
  expect(await readFile(file, "utf8")).toBe(token);
});

it("removes a fallback file whose write failed", async () => {
  const { dir, file } = await fresh();
  let calls = 0;
  const write = async (handle: Handle, token: string) => {
    if (++calls === 1) return void (await handle.writeFile(token)); // the temp file
    await handle.write(token.slice(0, 5));
    throw failure("write");
  };
  await expect(
    loadOrCreateServeToken(file, { link: noHardLinks, write, waitMs: 60 }),
  ).rejects.toThrow("synthetic write failure");
  expect(await leftovers(dir)).toEqual([]);
  expect(await readServeToken(file)).toBeNull();
});

it("sweeps only old temp files of dead publishers", async () => {
  const { dir, file } = await fresh();
  const names = {
    oldDead: `.serve-token.${DEAD}.aaaaaaaaaaaaaaaaaaaaaaaa.tmp`,
    oldLive: `.serve-token.${process.pid}.bbbbbbbbbbbbbbbbbbbbbbbb.tmp`, // a paused publisher
    newDead: `.serve-token.${DEAD}.cccccccccccccccccccccccc.tmp`,
    noPid: ".serve-token.x.dddddddddddddddddddddddd.tmp",
    unrelated: "other.1111.tmp",
  };
  for (const name of Object.values(names)) await writeFile(path.join(dir, name), "synthetic");
  const old = new Date(Date.now() - 120_000);
  for (const name of [names.oldDead, names.oldLive, names.noPid, names.unrelated])
    await utimes(path.join(dir, name), old, old);
  await withDeadPid(() => loadOrCreateServeToken(file));
  expect(await leftovers(dir)).toEqual(
    [names.oldLive, names.newDead, names.noPid, names.unrelated].sort(),
  );
});

it.skipIf(process.platform === "win32")(
  "sweeps the old temp file of a process that really exited",
  async () => {
    const { dir, file } = await fresh();
    const name = `.serve-token.${spawnSync(process.execPath, ["-e", ""]).pid}.aaaaaaaaaaaaaaaaaaaaaaaa.tmp`;
    await writeFile(path.join(dir, name), "synthetic");
    const old = new Date(Date.now() - 120_000);
    await utimes(path.join(dir, name), old, old);
    await loadOrCreateServeToken(file);
    expect(await leftovers(dir)).toEqual([]);
  },
);

it("keeps temp files of a publisher it cannot inspect", async () => {
  const { dir, file } = await fresh();
  const old = new Date(Date.now() - 120_000);
  const name = `.serve-token.${DEAD}.aaaaaaaaaaaaaaaaaaaaaaaa.tmp`;
  await writeFile(path.join(dir, name), "synthetic");
  await utimes(path.join(dir, name), old, old);
  // An access-denied probe: EPERM from signal 0 (on Windows, OpenProcess).
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
  try {
    await loadOrCreateServeToken(file);
  } finally {
    kill.mockRestore();
  }
  expect(await leftovers(dir)).toEqual([name]);
});

it.skipIf(process.platform === "win32")(
  "a dangling symlink fails within the wait instead of spinning",
  async () => {
    const { dir, file } = await fresh();
    // Reads as missing, yet both link and "wx" see it as existing.
    await symlink(path.join(dir, "missing-target"), file);
    await expect(loadOrCreateServeToken(file, { waitMs: 60 })).rejects.toThrow(
      "reads as missing but cannot be created; delete it and restart `ay serve`",
    );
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

it("sweep requires exact digits and 24 hex without matching a neighboring room prefix", async () => {
  const { dir } = await fresh();
  const file = path.join(dir, ".share-join-a");
  const nonce = "a".repeat(24);
  const removed = `.share-join-a.${DEAD}.${nonce}.tmp`;
  const kept = [
    `.share-join-a.${DEAD}.x.456.${nonce}.tmp`,
    `.share-join-a.${DEAD}.abcd.tmp`,
    `.share-join-a.+${DEAD}.${nonce}.tmp`,
    `.share-join-a.${DEAD}.${nonce}.extra.tmp`,
    `.share-join-a.${DEAD}.${"a".repeat(23)}g.tmp`,
  ];
  const old = new Date(Date.now() - 120000);
  for (const name of [removed, ...kept]) {
    await writeFile(path.join(dir, name), "synthetic");
    await utimes(path.join(dir, name), old, old);
  }
  await loadOrCreateServeToken(file, { pidState: () => "gone" });
  expect((await readdir(dir)).sort()).toEqual([path.basename(file), ...kept].sort());
});
