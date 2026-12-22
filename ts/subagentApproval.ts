const HEADING = /^┃\s+.+ needs approval for \S/iu;
const FOOTER = /^(?:┃\s*)?ctrl\+k approve(?: · alt\+j manage)?$/iu;

/** Recognize an approval card, never a standalone shortcut quoted in output. */
function approvalCard(screen: string): string | null {
  const lines = screen.split("\n").map((line) => line.trim());
  for (let i = 0; i < lines.length; i++) {
    if (!HEADING.test(lines[i]!)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (HEADING.test(lines[j]!)) break;
      if (FOOTER.test(lines[j]!)) {
        return lines.slice(i, j + 1).join("\n");
      }
    }
  }
  return null;
}

/** One raw Ctrl+K per visible card; redraws must not approve a second time. */
export class SubagentApproval {
  private lastCard: string | null = null;
  visible = false;

  next(screen: string, enabled: boolean, blocked = false): string | null {
    const card = approvalCard(screen);
    this.visible = card !== null;
    if (!card) this.lastCard = null;
    if (!card || !enabled || blocked || card === this.lastCard) return null;
    this.lastCard = card;
    return "\x0b";
  }
}
