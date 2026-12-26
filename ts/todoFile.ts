/**
 * `.agent-yes/todo.md` engine — the markdown file IS the todo list (single
 * source of truth, no jsonl behind it). Humans and agents edit it directly;
 * this module parses it, diffs two versions, and renders console counts.
 *
 * The one-line standard (also shown in `ay todo --help`):
 *
 *   - [ ] pending   - [x] done   - [~] in progress   - [!] blocked/failed   - [?] question/review
 *
 * Only lines shaped like a checkbox item are structure; every other line
 * (headings, prose, blank lines) is preserved verbatim and ignored by the
 * counts. A line that starts a checkbox but uses an unknown marker is a parse
 * error, so a typo never silently drops a task.
 */

import { mkdir, readFile, writeFile, rm, mkdtemp } from "fs/promises";
import { watch } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import path from "path";
import { ownEnv, ownValue } from "./ownEnv.ts";

export const TODO_STATES = {
  " ": "pending",
  x: "done",
  "~": "in progress",
  "!": "blocked",
  "?": "question",
} as const;
export type TodoMark = keyof typeof TODO_STATES;
export type TodoStateName = (typeof TODO_STATES)[TodoMark];

export const TODO_STANDARD =
  "- [ ] pending, - [x] done, - [~] in progress, - [!] blocked/failed, - [?] question/review";

export interface TodoItem {
  /** 0-based line index in the file. */
  line: number;
  /** Nesting depth (2 spaces or one tab per level). */
  depth: number;
  mark: TodoMark;
  text: string;
  /** `id:<id>` — name other items can depend on. */
  id?: string;
  /** `dep:<id>` (repeatable, or `dep:a,b`) — ids that must be done first. */
  deps: string[];
  /** `block:<reason>` or `block:"multi word reason"`; only valid on `[!]` items. */
  block?: string;
  /** `@owner` */
  owner?: string;
  /** `#tag` */
  tags: string[];
}

export const TODO_RULES = [
  "inline rules (any order, after the task text):",
  "  id:<id>             name this task so others can depend on it",
  "  dep:<id>[,<id>]     depends on other task ids (unknown ids and cycles are errors)",
  '  block:<reason>      why it is blocked; quote multi-word: block:"waiting on review"; requires [!]',
  "  @owner              who owns it",
  "  #tag                free-form label (repeatable)",
].join("\n");

const QUOTED_BLOCK_RE = /(?:^|\s)block:"([^"]*)"/;

/** Extract inline rules from a task's text. Text itself is left untouched. */
export function parseInlineRules(
  text: string,
): Pick<TodoItem, "id" | "deps" | "block" | "owner" | "tags"> {
  const out: ReturnType<typeof parseInlineRules> = { deps: [], tags: [] };
  const q = QUOTED_BLOCK_RE.exec(text);
  if (q) out.block = q[1]!;
  const rest = q ? text.replace(QUOTED_BLOCK_RE, " ") : text;
  for (const tok of rest.split(/\s+/)) {
    let m: RegExpExecArray | null;
    if ((m = /^id:(.+)$/.exec(tok))) out.id = m[1]!;
    else if ((m = /^dep:(.+)$/.exec(tok))) out.deps.push(...m[1]!.split(",").filter(Boolean));
    else if (!q && (m = /^block:(.+)$/.exec(tok))) out.block = m[1]!;
    else if ((m = /^@(\S+)$/.exec(tok))) out.owner ??= m[1]!;
    else if ((m = /^#(\S+)$/.exec(tok))) out.tags.push(m[1]!);
  }
  return out;
}

function validateRules(items: TodoItem[], errors: string[]): void {
  const byId = new Map<string, TodoItem>();
  for (const it of items) {
    if (it.block !== undefined && it.mark !== "!")
      errors.push(
        `line ${it.line + 1}: block:<reason> requires a [!] checkbox (found [${it.mark}])`,
      );
    if (it.block === "") errors.push(`line ${it.line + 1}: empty block reason`);
    if (!it.id) continue;
    const prev = byId.get(it.id);
    if (prev)
      errors.push(`line ${it.line + 1}: duplicate id:${it.id} (first on line ${prev.line + 1})`);
    else byId.set(it.id, it);
  }
  for (const it of items)
    for (const d of it.deps) {
      if (!byId.has(d)) errors.push(`line ${it.line + 1}: dep:${d} matches no id:${d}`);
      else if (d === it.id) errors.push(`line ${it.line + 1}: dep:${d} depends on itself`);
    }
  // Cycle detection (DFS, grey = on stack).
  const state = new Map<string, 1 | 2>();
  const visit = (it: TodoItem, stack: string[]): void => {
    state.set(it.id!, 1);
    for (const d of it.deps) {
      const n = byId.get(d);
      if (!n || d === it.id) continue;
      if (state.get(d) === 1) {
        const cyc = [...stack.slice(stack.indexOf(d)), it.id!, d];
        errors.push(`line ${n.line + 1}: dependency cycle ${cyc.join(" -> ")}`);
      } else if (!state.has(d)) visit(n, [...stack, it.id!]);
    }
    state.set(it.id!, 2);
  };
  for (const it of items) if (it.id && !state.has(it.id)) visit(it, []);
}

export interface TodoParseResult {
  items: TodoItem[];
  errors: string[];
}

const ITEM_RE = /^([ \t]*)[-*] \[(.)\](?:\s+(.*))?$/;
const LOOSE_BOX_RE = /^[ \t]*[-*] \[[^\]]*\]/;

export function parseTodoMd(src: string): TodoParseResult {
  const items: TodoItem[] = [];
  const errors: string[] = [];
  src.split(/\r?\n/).forEach((raw, line) => {
    const m = ITEM_RE.exec(raw);
    if (!m) {
      if (LOOSE_BOX_RE.test(raw))
        errors.push(`line ${line + 1}: malformed checkbox "${raw.trim()}" (use ${TODO_STANDARD})`);
      return;
    }
    const mark = (m[2] === "X" ? "x" : m[2]) as TodoMark;
    if (!(mark in TODO_STATES)) {
      errors.push(`line ${line + 1}: unknown marker [${m[2]}] (use ${TODO_STANDARD})`);
      return;
    }
    const text = (m[3] ?? "").trim();
    if (!text) {
      errors.push(`line ${line + 1}: checkbox has no text`);
      return;
    }
    const indent = m[1]!.replace(/\t/g, "  ").length;
    items.push({
      line,
      depth: Math.floor(indent / 2),
      mark,
      text,
      ...parseInlineRules(text),
    });
  });
  validateRules(items, errors);
  return { items, errors };
}

export type TodoCounts = Record<TodoStateName, number> & { total: number };

export function countTodos(items: TodoItem[]): TodoCounts {
  const c: TodoCounts = {
    pending: 0,
    done: 0,
    "in progress": 0,
    blocked: 0,
    question: 0,
    total: 0,
  };
  for (const it of items) {
    c[TODO_STATES[it.mark]]++;
    c.total++;
  }
  return c;
}

/** `todo 3/7 done · 1 in progress · 2 pending · 1 blocked · 0 question` — zero buckets other than done are omitted. */
export function renderCounts(c: TodoCounts): string {
  const parts = [`${c.done}/${c.total} done`];
  for (const k of ["in progress", "pending", "blocked", "question"] as const)
    if (c[k]) parts.push(`${c[k]} ${k}`);
  return `todo ${parts.join(" · ")}`;
}

export interface TodoDiff {
  added: TodoItem[];
  removed: TodoItem[];
  changed: { text: string; from: TodoMark; to: TodoMark }[];
}

/** Items are matched by text; a state change on the same text is `changed`, not add+remove. */
export function diffTodos(before: TodoItem[], after: TodoItem[]): TodoDiff {
  const take = (xs: TodoItem[]) => {
    const m = new Map<string, TodoItem[]>();
    for (const x of xs) m.set(x.text, [...(m.get(x.text) ?? []), x]);
    return m;
  };
  const b = take(before);
  const a = take(after);
  const d: TodoDiff = { added: [], removed: [], changed: [] };
  for (const [text, xs] of a) {
    const olds = [...(b.get(text) ?? [])];
    for (const x of xs) {
      const i = olds.findIndex((o) => o.mark === x.mark);
      if (i >= 0) olds.splice(i, 1);
      else if (olds.length) d.changed.push({ text, from: olds.shift()!.mark, to: x.mark });
      else d.added.push(x);
    }
    b.set(text, olds);
  }
  for (const [, olds] of b) d.removed.push(...olds);
  return d;
}

export function renderDiff(d: TodoDiff): string {
  return [
    ...d.added.map((x) => `+ [${x.mark}] ${x.text}`),
    ...d.removed.map((x) => `- [${x.mark}] ${x.text}`),
    ...d.changed.map((x) => `~ [${x.from}] → [${x.to}] ${x.text}`),
  ].join("\n");
}

export function todoFilePath(root: string): string {
  return path.join(root, ".agent-yes", "todo.md");
}

async function readOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

const COMMENT_LINE_RE = /^<!--.*-->\s*$/;
const EDIT_HELP = [
  `<!-- ay todo edit — one checkbox per task: ${TODO_STANDARD} -->`,
  "<!-- Lines like this one are dropped on save. Leave the file unchanged (or invalid) to abort. -->",
  "",
];

export type EditorRunner = (file: string) => number;

function defaultEditor(file: string): number {
  const editor = ownValue("VISUAL") || ownValue("EDITOR") || "vi";
  return (
    spawnSync(`${editor} "${file}"`, { stdio: "inherit", shell: true, env: ownEnv() }).status ?? 1
  );
}

export interface EditResult {
  status: "saved" | "unchanged" | "aborted";
  diff?: TodoDiff;
  counts?: TodoCounts;
  errors?: string[];
}

/**
 * git-commit-style edit: copy the todo file to a scratch file with a help
 * header, run the editor, then validate and (only if valid and changed)
 * replace the real file. The real file is never touched on error.
 */
export async function editTodoFile(
  file: string,
  editor: EditorRunner = defaultEditor,
): Promise<EditResult> {
  const original = await readOrEmpty(file);
  const dir = await mkdtemp(path.join(tmpdir(), "ay-todo-"));
  const scratch = path.join(dir, "TODO_EDITMSG.md");
  try {
    await writeFile(scratch, [...EDIT_HELP, original].join("\n"));
    const code = editor(scratch);
    if (code !== 0) return { status: "aborted", errors: [`editor exited with code ${code}`] };
    const edited = (await readFile(scratch, "utf8"))
      .split(/\r?\n/)
      .filter((l) => !COMMENT_LINE_RE.test(l))
      .join("\n")
      .replace(/^\n+/, "");
    const parsed = parseTodoMd(edited);
    if (parsed.errors.length) return { status: "aborted", errors: parsed.errors };
    if (edited === original.replace(/^\n+/, ""))
      return { status: "unchanged", counts: countTodos(parsed.items) };
    const diff = diffTodos(parseTodoMd(original).items, parsed.items);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, edited);
    return { status: "saved", diff, counts: countTodos(parsed.items) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Watch `file`; on each external change print the diff against the in-memory
 * version plus fresh counts. Invalid intermediate saves are reported and the
 * last good version is kept. Returns a stop function.
 */
export async function watchTodoFile(
  file: string,
  write: (s: string) => void,
  debounceMs = 50,
  pollMs = 1000,
): Promise<() => void> {
  await mkdir(path.dirname(file), { recursive: true });
  let text = await readOrEmpty(file);
  let current = parseTodoMd(text).items;
  write(renderCounts(countTodos(current)) + "\n");
  let stopped = false;
  const check = async () => {
    const next = await readOrEmpty(file);
    if (stopped || next === text) return; // the event and the poll both saw it
    text = next;
    const parsed = parseTodoMd(next);
    if (parsed.errors.length) return write(parsed.errors.map((e) => `! ${e}`).join("\n") + "\n");
    const d = diffTodos(current, parsed.items);
    current = parsed.items;
    const body = renderDiff(d);
    if (body) write(`${body}\n${renderCounts(countTodos(current))}\n`);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Always wait `debounceMs`: a save may truncate the file before it writes it.
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(check, debounceMs);
  };
  // Watch the directory: editors that save via rename would orphan a file watcher.
  const w = watch(path.dirname(file), (_ev, name) => {
    if (name === path.basename(file)) schedule();
  });
  // The OS may drop events (an overloaded macOS fseventsd does, silently), so
  // also read the file now and then.
  const poll = setInterval(async () => {
    const now = await readOrEmpty(file).catch(() => text);
    if (now !== text && !stopped) schedule();
  }, pollMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(poll);
    w.close();
  };
}

export async function readTodoCounts(file: string): Promise<TodoCounts> {
  return countTodos(parseTodoMd(await readOrEmpty(file)).items);
}
