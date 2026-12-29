import { dlopen } from "bun:ffi";
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const k = dlopen("kernel32.dll", {
  GetStdHandle: { args: ["i32"], returns: "ptr" },
  GetConsoleMode: { args: ["ptr", "ptr"], returns: "i32" },
  GetConsoleScreenBufferInfo: { args: ["ptr", "ptr"], returns: "i32" },
});
const { ptr } = await import("bun:ffi");
const input = k.symbols.GetStdHandle(-10);
const readMode = () => {
  const mode = new Uint32Array(1);
  if (!k.symbols.GetConsoleMode(input, ptr(mode))) throw new Error("GetConsoleMode failed");
  return mode[0];
};
const output = k.symbols.GetStdHandle(-11);
const readSize = () => {
  const info = new Int16Array(11); // [5..8]: the window's left, top, right, bottom
  if (!k.symbols.GetConsoleScreenBufferInfo(output, ptr(info)))
    throw new Error("GetConsoleScreenBufferInfo failed");
  return [info[7]! - info[5]! + 1, info[8]! - info[6]! + 1];
};
const before = readMode();
const sizeBefore = readSize();
const child = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" });
writeFileSync(
  process.env.MODE_LOG!,
  JSON.stringify({ before, after: readMode(), sizeBefore, sizeAfter: readSize() }),
);
process.exit(child.status ?? 1);
