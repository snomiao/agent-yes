/** Send only the shortcut advertised on an actual queued-message row. */
export class QueuedImmediate {
  private lastHint: string | null = null;

  next(screen: string, enabled: boolean, blocked = false): string | null {
    const hint =
      screen
        .split("\n")
        .map((line) => line.trim())
        .find((line) => /^▸[^\r\n]*\(alt\+m to send immediately\)$/iu.test(line)) ?? null;
    if (!hint) this.lastHint = null;
    if (!hint || !enabled || blocked || hint === this.lastHint) return null;
    this.lastHint = hint;
    return "\x1bm";
  }
}
