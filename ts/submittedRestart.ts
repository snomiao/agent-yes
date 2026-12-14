import { stripVTControlCharacters } from "node:util";
/** Mirrors rs/src/restart_request.rs: only literal submitted input triggers restart. */
export class SubmittedRestart {
  private line = "";
  private escape = "";
  private pasted = false;
  feed(data: string): boolean {
    let submitted = false;
    for (const ch of data) {
      if (ch === "\x1b" || this.escape) {
        this.escape += ch;
        if (this.escape === "\x1b[200~" || this.escape === "\x1b[201~") {
          this.pasted = this.escape === "\x1b[200~";
          this.escape = "";
        } else if (!"\x1b[200~".startsWith(this.escape) && !"\x1b[201~".startsWith(this.escape)) {
          this.line += "\0";
          this.escape = "";
        }
        continue;
      }
      if ((ch === "\r" || ch === "\n") && this.pasted) this.line += "\0";
      else if (ch === "\r" || ch === "\n") {
        if (this.line) {
          submitted = this.line === "/restart";
          this.line = "";
        }
      } else if (ch === "\x7f" || ch === "\b") this.line = this.line.slice(0, -1);
      else if (ch === "\x03" || ch === "\x15") this.line = "";
      else if (ch >= " " && ch <= "~" && this.line.length < 256) this.line += ch;
      else if (this.line.length < 257) this.line += "\0";
    }
    return submitted;
  }
}

/** Only session banners and an exit announcement observed after /restart count.
 * A bare `codex resume <id>` in conversation/tool output is never identity.
 */
export function announcedCodexSession(output: string, disconnect = false): string | undefined {
  const plain = stripVTControlCharacters(output);
  const uuid = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
  const last = (pattern: RegExp) => [...plain.matchAll(pattern)].at(-1)?.[1];
  const reconnected = last(
    new RegExp(
      "Disconnected\\. No turn is running\\.\r?\n[ \t]*To reconnect, run:[ \t]*\r?\n[ \t]+codex resume[ \t]+" +
        uuid +
        "[ \t]*\r?$",
      "gmi",
    ),
  );
  if (reconnected) return reconnected;
  if (disconnect) {
    const id = last(
      new RegExp(
        "^[ \t]*To continue this session, run codex resume[ \t]+" + uuid + "[ \t]*\r?$",
        "gmi",
      ),
    );
    if (id) return id;
  }
  return last(new RegExp("^[ \t]*Session ID:[ \t]*" + uuid + "[ \t]*\r?$", "gmi"));
}

export const RESUME_UNAVAILABLE =
  "ay /restart: conversation resume unavailable: no session ID was captured for this Codex process. The original prompt was not replayed. Start Codex with resume <session-id> to select the conversation.";

/** Replace an existing resume target while preserving launcher options. */
export function submittedResumeArgs(base: string[], session: string): string[] {
  const options: string[] = [];
  for (let i = 0; i < base.length; i++) {
    const arg = base[i]!;
    if (arg === "resume" || arg === "--session") {
      if (base[i + 1] && !base[i + 1]!.startsWith("-")) i++;
    } else if (arg !== "--last") options.push(arg);
  }
  return [...options, "resume", session];
}
