import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { removeControlCharacters } from "../removeControlCharacters.ts";

const command = "/restart";
// Local keyboard only. FIFO, startup prompts and non-TTY input never enter this parser.
export class RestartKeys {
  private matched = "";
  private dirty = false;
  private paste = false;
  private escape = "";
  feed(input: string): string | null {
    let out = "";
    for (let i = 0; i < input.length; i++) {
      const ch = input[i]!;
      if (this.paste || this.escape || ch === "\x1b") {
        out += this.matched + ch;
        this.matched = "";
        if (!this.paste && this.escape === "\x1b[" && (ch === "I" || ch === "O")) {
          this.escape = "";
          continue;
        }
        const marker = this.paste ? "\x1b[201~" : "\x1b[200~";
        this.escape = marker.startsWith(this.escape + ch)
          ? this.escape + ch
          : ch === "\x1b"
            ? ch
            : "";
        if (!this.escape || this.escape.length >= 3) this.dirty = true;
        if (this.escape === marker) {
          this.paste = !this.paste;
          this.escape = "";
        }
        continue;
      }
      if (!this.dirty && command[this.matched.length] === ch) {
        this.matched += ch;
        continue;
      }
      if (this.matched && (ch === "\b" || ch === "\x7f")) {
        this.matched = this.matched.slice(0, -1);
        continue;
      }
      const enter = ch === "\n" || ch === "\r";
      if (
        enter &&
        this.matched === command &&
        !out &&
        (i === input.length - 1 || input.slice(i) === "\r\n")
      ) {
        this.matched = "";
        return null;
      }
      out += this.matched + ch;
      this.matched = "";
      this.dirty = !enter && ch !== "\x15" && ch !== "\x03";
    }
    if (out && this.matched) {
      out += this.matched;
      this.matched = "";
      this.dirty = true;
    }
    return out;
  }
}

export function resumeArgs(base: string[], id: string): string[] {
  // Discard all positionals (including previous resume IDs and prompts),
  // except option values. Keep profile, provider and sandbox settings.
  const withValue = new Set([
    "-c",
    "--config",
    "--enable",
    "--disable",
    "--remote",
    "--remote-auth-token-env",
    "--env",
    "-m",
    "--model",
    "--local-provider",
    "-p",
    "--profile",
    "-s",
    "--sandbox",
    "-C",
    "--cd",
    "--add-dir",
    "-a",
    "--ask-for-approval",
  ]);
  const args: string[] = [];
  for (let i = 0; i < base.length; i++) {
    const arg = base[i]!;
    if (arg === "--") break;
    if (
      !arg.startsWith("-") ||
      /^(?:--(?:last|all|continue|session|resume|image)|-i)(?:=|$)/.test(arg)
    )
      continue;
    args.push(arg);
    if (withValue.has(arg) && i + 1 < base.length) args.push(base[++i]!);
  }
  return [...args, "resume", id];
}

export function resumeFooter(text: string): string | undefined {
  const lines = removeControlCharacters(text).trim().split(/\r?\n/);
  const last = lines.at(-1)?.trim() ?? "";
  const reconnect =
    lines.at(-2)?.trim() === "To reconnect, run:" &&
    lines.at(-3)?.trimEnd().endsWith("Disconnected. No turn is running.");
  const prefix = reconnect ? "codex resume " : "To continue this session, run codex resume ";
  if (!last.startsWith(prefix)) return;
  const id = last.slice(prefix.length).trim().toLowerCase();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return;
  return id && !/^[-0]+$/.test(id) ? id : undefined;
}

// Use an exclusive private file per request. No replayable startup arguments,
// prompt, account path or PTY output belongs in this journal.
export class CodexRestart {
  private readonly original?: string;
  private file?: number;
  private tail = "";
  private timer?: ReturnType<typeof setTimeout>;
  private id?: string;
  ready = false;
  pending = false;
  resuming = false;
  constructor(
    private readonly home: string,
    private readonly root: string,
  ) {
    try {
      this.original = realpathSync(home);
    } catch {
      /* fail closed on request */
    }
  }
  private event(state: string) {
    if (this.file === undefined) return;
    const row = { at: Date.now(), pid: process.pid, state, thread: this.id ?? null };
    writeFileSync(this.file, JSON.stringify(row) + "\n");
    fsyncSync(this.file);
  }
  private finish(state: string) {
    clearTimeout(this.timer);
    try {
      this.event(state);
    } catch {
      process.stderr.write("\ray: could not update restart record.\r\n");
    } finally {
      if (this.file !== undefined) closeSync(this.file);
      this.file = undefined;
      this.pending = false;
    }
  }
  checkScope() {
    if (!this.original || realpathSync(this.home) !== this.original)
      throw new Error("Codex home changed");
    return this.original;
  }
  start(): boolean {
    if (this.pending) return false;
    try {
      this.checkScope();
      const dir = path.join(this.root, "restart", "codex");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.file = openSync(path.join(dir, randomUUID() + ".jsonl"), "wx", 0o600);
      this.tail = "";
      this.id = undefined;
      this.event("requested");
      if (process.platform !== "win32") {
        const directory = openSync(dir, "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
      this.pending = true;
      this.timer = setTimeout(() => {
        this.finish("cancelled");
        process.stderr.write(
          "\ray: Codex did not exit. Restart cancelled. Clear the input and retry /restart.\r\n",
        );
      }, 15000);
      process.stderr.write(
        "\ray: /restart requested. Waiting for Codex to report its thread UUID.\r\n",
      );
      return true;
    } catch {
      this.finish("cancelled");
      process.stderr.write(
        "\ray: /restart cancelled. Check the original CODEX_HOME and restart log permissions. Codex is still running.\r\n",
      );
      return false;
    }
  }
  observe(chunk: string, patterns?: RegExp[]) {
    if (this.pending) this.tail = (this.tail + chunk).slice(-4096);
    else if (this.resuming && !this.ready) {
      this.tail = (this.tail + chunk).slice(-4096);
      if (patterns?.some((rx) => rx.test(removeControlCharacters(this.tail)))) {
        this.ready = true;
        this.tail = "";
        this.finish("ready");
      }
    }
  }
  prepare(base: string[]): string[] | undefined {
    clearTimeout(this.timer);
    this.id = resumeFooter(this.tail);
    this.tail = "";
    if (!this.id) return;
    this.checkScope();
    this.event("resuming");
    this.pending = false;
    this.resuming = true;
    this.ready = false;
    process.stderr.write("\ray: resuming Codex thread " + this.id + "\r\n");
    return resumeArgs(base, this.id);
  }
  failed() {
    if (this.pending) this.id ??= resumeFooter(this.tail);
    this.tail = "";
    this.finish("failed");
    process.stderr.write(
      "\ray: Codex restart failed. In the original account, CODEX_HOME and directory, run codex resume " +
        (this.id ?? "<thread-UUID>") +
        ". If the UUID was unavailable, look up the session in that account's Codex history by time and directory. No startup prompt was replayed.\r\n",
    );
  }
}
