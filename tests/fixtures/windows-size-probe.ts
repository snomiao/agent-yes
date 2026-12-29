import { dlopen, ptr } from "bun:ffi";
import { writeFileSync } from "node:fs";
// Stands in for an agent whose ConPTY announces its window size. After a resize
// by the host Windows announces it only sometimes, but when the program inside
// resizes the console twice, it always announces at least the second one.
const k = dlopen("kernel32.dll", {
  GetStdHandle: { args: ["i32"], returns: "ptr" },
  GetConsoleScreenBufferInfo: { args: ["ptr", "ptr"], returns: "i32" },
});
console.log("PROBE_READY");
for (const [cols, rows] of [
  [60, 20],
  [61, 21],
]) {
  await Bun.sleep(300);
  process.stdout.write(`\x1b[8;${rows};${cols}t`);
}
await Bun.sleep(300);
const info = new Int16Array(11); // [5..8]: the window's left, top, right, bottom
if (!k.symbols.GetConsoleScreenBufferInfo(k.symbols.GetStdHandle(-11), ptr(info)))
  throw new Error("GetConsoleScreenBufferInfo failed");
writeFileSync(
  process.env.PROBE_LOG!,
  JSON.stringify([info[7]! - info[5]! + 1, info[8]! - info[6]! + 1]),
);
