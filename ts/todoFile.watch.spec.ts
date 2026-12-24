import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

// An OS watcher that never reports anything, as when macOS drops file events.
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: () => ({ close() {} }),
}));

import { watchTodoFile } from "./todoFile.ts";

it("watch reports each change once even when the OS drops file events", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "todofile-test-"));
  const file = path.join(dir, "todo.md");
  await writeFile(file, "- [ ] a\n");
  const out: string[] = [];
  const stop = await watchTodoFile(file, (s) => out.push(s), 10, 20);
  try {
    await writeFile(file, "- [x] a\n");
    await vi.waitFor(() => expect(out.join("")).toContain("todo 1/1 done"), 3000);
    // A broken file is reported once, not on every poll.
    await writeFile(file, "- [ ] a dep:nope\n");
    await vi.waitFor(() => expect(out.join("")).toMatch(/matches no id/), 3000);
    await new Promise((r) => setTimeout(r, 150));
    expect(out.filter((s) => s.includes("matches no id"))).toHaveLength(1);
    expect(out.filter((s) => s.includes("todo 1/1 done"))).toHaveLength(1);
  } finally {
    stop();
    await rm(dir, { recursive: true, force: true });
  }
});
