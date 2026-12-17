import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import {
  countTodos,
  diffTodos,
  editTodoFile,
  parseTodoMd,
  renderCounts,
  renderDiff,
  watchTodoFile,
} from "./todoFile";

const SRC = "# Plan\n- [ ] a\n  - [x] b\n- [~] c\n- [!] d\n- [?] e\nprose\n";

describe("todoFile", () => {
  it("parses all five markers, depth, and ignores non-items", () => {
    const { items, errors } = parseTodoMd(SRC);
    expect(errors).toEqual([]);
    expect(items.map((i) => [i.mark, i.text, i.depth])).toEqual([
      [" ", "a", 0],
      ["x", "b", 1],
      ["~", "c", 0],
      ["!", "d", 0],
      ["?", "e", 0],
    ]);
    expect(renderCounts(countTodos(items))).toBe(
      "todo 1/5 done · 1 in progress · 1 pending · 1 blocked · 1 question",
    );
  });

  it("rejects unknown markers and empty items", () => {
    expect(parseTodoMd("- [z] a").errors[0]).toMatch(/unknown marker/);
    expect(parseTodoMd("- [x]").errors[0]).toMatch(/no text/);
    expect(parseTodoMd("- [] a").errors[0]).toMatch(/malformed/);
  });

  it("diffs adds, removals, and state changes", () => {
    const d = diffTodos(
      parseTodoMd("- [ ] a\n- [ ] b").items,
      parseTodoMd("- [x] a\n- [ ] c").items,
    );
    expect(renderDiff(d)).toBe("+ [ ] c\n- [ ] b\n~ [ ] → [x] a");
  });

  it("edit saves valid changes, aborts invalid ones, leaves file alone on no-op", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "todofile-test-"));
    const file = path.join(dir, ".agent-yes", "todo.md");
    try {
      const r1 = await editTodoFile(
        file,
        (f) => (require("fs").appendFileSync(f, "- [ ] new\n"), 0),
      );
      expect(r1.status).toBe("saved");
      expect(await readFile(file, "utf8")).toBe("- [ ] new\n");
      expect(await editTodoFile(file, () => 0)).toMatchObject({
        status: "unchanged",
      });
      const bad = await editTodoFile(
        file,
        (f) => (require("fs").appendFileSync(f, "- [q] x\n"), 0),
      );
      expect(bad.status).toBe("aborted");
      expect(await readFile(file, "utf8")).toBe("- [ ] new\n");
      expect((await editTodoFile(file, () => 1)).status).toBe("aborted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses inline rules: id, dep, block, @owner, #tag", () => {
    const { items, errors } = parseTodoMd(
      '- [ ] build id:b @bob #ci #fast\n- [!] ship id:s dep:b,x1 block:"waiting on review" @alice\n- [ ] x id:x1\n- [!] q block:flaky\n- [ ] mail a@b.com',
    );
    expect(errors).toEqual([]);
    expect(items[0]).toMatchObject({
      id: "b",
      owner: "bob",
      tags: ["ci", "fast"],
    });
    expect(items[1]).toMatchObject({
      id: "s",
      deps: ["b", "x1"],
      block: "waiting on review",
      owner: "alice",
    });
    expect(items[3]!.block).toBe("flaky");
    expect(items[4]!.owner).toBeUndefined();
  });

  it("rejects cycles, unknown/self deps, duplicate ids, and block on non-[!]", () => {
    expect(
      parseTodoMd("- [ ] a id:a dep:b\n- [ ] b id:b dep:a").errors.join("\n"),
    ).toMatch(/dependency cycle/);
    expect(parseTodoMd("- [ ] a id:a dep:a").errors[0]).toMatch(/itself/);
    expect(parseTodoMd("- [ ] a dep:nope").errors[0]).toMatch(/matches no id/);
    expect(parseTodoMd("- [ ] a id:a\n- [ ] b id:a").errors[0]).toMatch(
      /duplicate/,
    );
    expect(parseTodoMd("- [ ] a block:why").errors[0]).toMatch(
      /requires a \[!\]/,
    );
    expect(parseTodoMd("- [!] a block:why").errors).toEqual([]);
  });

  it("watch prints diff and counts on external change", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "todofile-test-"));
    const file = path.join(dir, "todo.md");
    await writeFile(file, "- [ ] a\n");
    let out = "";
    const stop = await watchTodoFile(file, (s) => (out += s), 10);
    try {
      await new Promise((r) => setTimeout(r, 200)); // let the OS watcher arm
      await writeFile(file, "- [x] a\n");
      for (let i = 0; i < 50 && !out.includes("→"); i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(out).toContain("todo 0/1 done");
      expect(out).toContain("~ [ ] → [x] a\ntodo 1/1 done");
    } finally {
      stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
