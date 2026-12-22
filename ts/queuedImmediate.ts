const AGY_HINT = /^▸[^\r\n]*\(alt\+m to send immediately\)$/iu;
const CLAUDE_HINT = /^(?:ctrl\+x ctrl\+s|ctrl\+enter) to send now$/iu;

/** Send only the shortcut advertised on an actual queued-message row. */
export class QueuedImmediate {
  private lastHint: string | null = null;

  next(cli: string, screen: string, enabled: boolean, blocked = false): string | null {
    const rule =
      cli === "agy"
        ? { pattern: AGY_HINT, shortcut: "\x1bm" }
        : cli === "claude" || cli === "glm"
          ? { pattern: CLAUDE_HINT, shortcut: "\x18\x13" }
          : null;
    if (!rule) {
      this.lastHint = null;
      return null;
    }
    const hint =
      screen
        .split("\n")
        .map((line) => line.trim())
        .find((line) => rule.pattern.test(line)) ?? null;
    if (!hint) this.lastHint = null;
    if (!hint || !enabled || blocked || hint === this.lastHint) return null;
    this.lastHint = hint;
    return rule.shortcut;
  }
}
