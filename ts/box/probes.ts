/** Pure helpers for `ay box doctor` probes (see doctor.ts). */

export interface Probe {
  name: string;
  host: string;
  port: number;
  /** Must the BOX reach it (internet) or must it be blocked? */
  expect: "reach" | "block";
  /** Must the unfirewalled control reach it for the result to count? */
  controlRequired?: boolean;
}

/** bash that prints `<name> ok|fail` per probe, using /dev/tcp (no extra tools). */
export function probeScript(probes: Probe[]): string {
  const lines = probes.map(
    (p) =>
      `if timeout 5 bash -c 'exec 3<>/dev/tcp/${p.host}/${p.port}' 2>/dev/null; then echo "${p.name} ok"; else echo "${p.name} fail"; fi`,
  );
  return lines.join("\n");
}

export function parseProbeOutput(out: string): Record<string, boolean> {
  const r: Record<string, boolean> = {};
  for (const line of out.split("\n")) {
    const m = /^(\S+) (ok|fail)$/.exec(line.trim());
    if (m) r[m[1]!] = m[2] === "ok";
  }
  return r;
}

/** Combine box + control results into a verdict line. Pure — unit-tested. */
export function verdict(
  p: Probe,
  box: boolean | undefined,
  control: boolean | undefined,
): { pass: boolean; text: string } {
  if (box === undefined) return { pass: false, text: "no result" };
  if (p.expect === "reach")
    return box
      ? { pass: true, text: "reachable" }
      : { pass: false, text: "NOT reachable from the box" };
  if (box) return { pass: false, text: "REACHABLE from the box — isolation broken" };
  if (control) return { pass: true, text: "blocked (control reached it: block proven)" };
  if (p.controlRequired)
    return { pass: false, text: "blocked, but the control could not reach it either — unproven" };
  return { pass: true, text: "blocked (control could not reach it either — target down here)" };
}
