/**
 * `ay send --reply <text>`: a human-readable reply instruction appended to every
 * delivered message (or `--lines` batch) as a final `(reply: <text>)` line —
 * unlike `--remark`, which is an XML attribute on the envelope.
 *
 * `{field}` placeholders are filled from body lines that are JSON objects
 * (top-level fields only; strings verbatim, numbers/booleans stringified,
 * objects/arrays as JSON). A placeholder with no matching field (or a null
 * value) stays literal. Lines that are not JSON objects fill nothing.
 *
 * A batch gets ONE footer: one `(reply: …)` line per DISTINCT filled
 * instruction, in first-seen order — so plain text, or JSON lines that fill to
 * the same text, yield a single line, while lines from different senders/ids
 * each get their own.
 */
export function replyFooter(body: string, reply: string): string {
  const fills: string[] = [];
  for (const line of body.split("\n")) {
    const fields = jsonObjectLine(line);
    if (fields) fills.push(fillPlaceholders(reply, fields));
  }
  const unique = [...new Set(fills.length ? fills : [reply])];
  return unique.map((text) => `\n(reply: ${text})`).join("");
}

/** `body` plus its reply footer; `body` unchanged when `reply` is undefined. */
export function withReply(body: string, reply: string | undefined): string {
  return reply === undefined ? body : body.replace(/\n+$/, "") + replyFooter(body, reply);
}

export function fillPlaceholders(template: string, fields: Record<string, unknown>): string {
  return template.replace(/\{([^{}\s]+)\}/g, (whole, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) return whole;
    const value = fields[key];
    if (value === null || value === undefined) return whole;
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  });
}

function jsonObjectLine(line: string): Record<string, unknown> | null {
  const text = line.trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
