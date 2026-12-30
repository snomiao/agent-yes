/**
 * Scrolling a screen by more lines than it has, or inserting or deleting more,
 * is the same as by as many as it has. xterm.js does it line by line, though:
 * one ESC[65535T takes it 0.2 s, and a log can hold thousands. This gives it the
 * bytes of a log with counts no higher than `rows`. (cap_line_counts in
 * rs/src/vterm.rs.)
 */
export function capLineCounts(log: Uint8Array, rows: number): Uint8Array {
  const text = Buffer.from(log.buffer, log.byteOffset, log.byteLength).toString("latin1");
  // oxlint-disable-next-line no-control-regex -- intentional: escape sequences
  const sequence = /\x1b\[(\d{3,})((?:[;:][;:\d]*)?)([STLM])/g;
  const capped = text.replace(sequence, (all, count, more, last) =>
    Number(count) > rows ? `\x1b[${rows}${more}${last}` : all,
  );
  return capped === text ? log : Buffer.from(capped, "latin1");
}
