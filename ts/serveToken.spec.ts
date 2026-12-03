import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { loadOrCreateServeToken, readServeToken } from "./serveToken.ts";

const run = promisify(execFile);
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
  await expect(loadOrCreateServeToken(file)).rejects.toThrow("empty");
  expect((await stat(file)).size).toBe(0);
  expect(await readdir(dir)).toEqual([".serve-token"]);
  await expect(loadOrCreateServeToken(path.join(file, "child"))).rejects.toBeDefined();
});

it("separate processes converge on the file token without exposing a partial value", async () => {
  const { file, dir } = await fresh();
  const source = new URL("./serveToken.ts", import.meta.url).href;
  const script = `const {loadOrCreateServeToken}=await import(process.env.AY_TEST_MODULE); const {writeFile,access}=await import('node:fs/promises'); await writeFile(process.env.AY_TEST_READY,'ready'); while(true){try{await access(process.env.AY_TEST_GATE);break}catch{await new Promise(r=>setTimeout(r,5))}} const token=await loadOrCreateServeToken(process.env.AY_TEST_TOKEN_PATH); await writeFile(process.env.AY_TEST_RECEIPT,token,{mode:0o600});`;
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
