import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { AgentCliConfig, AgentYesConfig } from "./index.ts";

export type RegexSource =
  | string
  | { pattern: string; flags?: string; raw?: boolean; fullScreen?: boolean };

const rawTypingPatterns = new WeakSet<RegExp>();
const fullScreenTypingPatterns = new WeakSet<RegExp>();

/** A `typingRespond` match: what to send and whether to write it as raw keys. */
export type TypingMatch = { sendString: string; raw: boolean };

type RawCliConfig = Omit<
  AgentCliConfig,
  | "ready"
  | "fatal"
  | "working"
  | "enter"
  | "enterExclude"
  | "typingRespond"
  | "restartWithoutContinueArg"
  | "updateAvailable"
  | "exitCommands"
  | "autoRetry"
  | "needsInput"
  | "scrolledUp"
  | "resumeCommand"
> & {
  ready?: RegexSource[];
  fatal?: RegexSource[];
  working?: RegexSource[];
  enter?: RegexSource[];
  enterExclude?: RegexSource[];
  typingRespond?: Record<string, RegexSource[]>;
  restartWithoutContinueArg?: RegexSource[];
  updateAvailable?: RegexSource[];
  autoRetry?: RegexSource[];
  needsInput?: RegexSource[];
  scrolledUp?: RegexSource[];
  resumeCommand?: RegexSource;
  exitCommands?: string[];
  exitCommand?: string[];
};

type RawAgentYesConfig = {
  configDir?: string;
  logsDir?: string;
  clis?: Record<string, RawCliConfig>;
};

function isRegexSourceObject(
  value: unknown,
): value is { pattern: string; flags?: string; raw?: boolean; fullScreen?: boolean } {
  return (
    !!value &&
    typeof value === "object" &&
    "pattern" in value &&
    typeof (value as { pattern?: unknown }).pattern === "string" &&
    (!("flags" in value) || typeof (value as { flags?: unknown }).flags === "string") &&
    (!("raw" in value) || typeof (value as { raw?: unknown }).raw === "boolean") &&
    (!("fullScreen" in value) ||
      typeof (value as { fullScreen?: unknown }).fullScreen === "boolean")
  );
}

export function compileRegexSource(source: RegexSource | RegExp): RegExp {
  if (source instanceof RegExp) return source;
  if (typeof source === "string") return new RegExp(source);
  const compiled = new RegExp(source.pattern, source.flags ?? "");
  if (source.raw) rawTypingPatterns.add(compiled);
  if (source.fullScreen) fullScreenTypingPatterns.add(compiled);
  return compiled;
}

function compileRegexList(sources?: (RegexSource | RegExp)[]): RegExp[] | undefined {
  return sources?.map((source) => compileRegexSource(source));
}

function compileTypingRespond(
  typingRespond?: Record<string, RegexSource[]>,
): Record<string, RegExp[]> | undefined {
  if (!typingRespond) return undefined;
  return Object.fromEntries(
    Object.entries(typingRespond).map(([message, patterns]) => [
      message,
      patterns.map(compileRegexSource),
    ]),
  );
}

export function normalizeCliConfig(raw: RawCliConfig): AgentCliConfig {
  const {
    ready,
    fatal,
    working,
    enter,
    enterExclude,
    typingRespond,
    restartWithoutContinueArg,
    updateAvailable,
    autoRetry,
    needsInput,
    scrolledUp,
    resumeCommand,
    exitCommands,
    exitCommand,
    ...rest
  } = raw;

  return {
    ...rest,
    ready: compileRegexList(ready),
    fatal: compileRegexList(fatal),
    working: compileRegexList(working),
    enter: compileRegexList(enter),
    enterExclude: compileRegexList(enterExclude),
    typingRespond: compileTypingRespond(typingRespond),
    restartWithoutContinueArg: compileRegexList(restartWithoutContinueArg),
    updateAvailable: compileRegexList(updateAvailable),
    autoRetry: compileRegexList(autoRetry),
    needsInput: compileRegexList(needsInput),
    scrolledUp: compileRegexList(scrolledUp),
    resumeCommand: resumeCommand === undefined ? undefined : compileRegexSource(resumeCommand),
    exitCommands: exitCommands ?? exitCommand,
  };
}

export function normalizeAgentYesConfig(raw: RawAgentYesConfig): Partial<AgentYesConfig> {
  const normalized: Partial<AgentYesConfig> = {};

  if (raw.configDir !== undefined) normalized.configDir = raw.configDir;
  if (raw.logsDir !== undefined) normalized.logsDir = raw.logsDir;

  if (raw.clis) {
    normalized.clis = Object.fromEntries(
      Object.entries(raw.clis).map(([name, cliConfig]) => [name, normalizeCliConfig(cliConfig)]),
    );
  }

  return normalized;
}

async function fileExists(filepath: string) {
  try {
    await access(filepath);
    return true;
  } catch {
    return false;
  }
}

export async function findSharedCliDefaultsPath(
  fromUrl: string = import.meta.url,
): Promise<string> {
  let currentDir = path.dirname(fileURLToPath(fromUrl));

  while (true) {
    const candidate = path.resolve(currentDir, "default.config.yaml");
    if (await fileExists(candidate)) return candidate;

    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }

  throw new Error("Unable to locate default.config.yaml from current package path");
}

export async function loadSharedCliDefaults(
  fromUrl: string = import.meta.url,
): Promise<Record<string, AgentCliConfig>> {
  const filepath = await findSharedCliDefaultsPath(fromUrl);
  const content = await readFile(filepath, "utf8");
  const parsed = parseYaml(content);

  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid shared CLI defaults file: ${filepath}`);
  }

  const normalized = normalizeAgentYesConfig(parsed as RawAgentYesConfig);
  return normalized.clis ?? {};
}

export function isRegexSource(value: unknown): value is RegexSource {
  return typeof value === "string" || isRegexSourceObject(value);
}

/**
 * Whether any `typingRespond` pattern explicitly opts into multi-line / full-screen
 * matching via `fullScreen: true` (such as Grok's welcome trust dialog). Regex flags
 * never opt in, so user rules using `s` / `m` keep their per-line semantics.
 */
export function hasFullScreenTypingRespond(typingRespond?: Record<string, RegExp[]>): boolean {
  if (!typingRespond) return false;
  return Object.values(typingRespond).some((patterns) =>
    patterns.some((rx) => fullScreenTypingPatterns.has(rx)),
  );
}

/** Does any per-line (non-`fullScreen`) `typingRespond` rule write raw keys (`raw: true`)? */
export function hasRawLineTypingRespond(typingRespond?: Record<string, RegExp[]>): boolean {
  if (!typingRespond) return false;
  return Object.values(typingRespond).some((patterns) =>
    patterns.some((rx) => rawTypingPatterns.has(rx) && !fullScreenTypingPatterns.has(rx)),
  );
}

/**
 * Match per-line `typingRespond` rules (every pattern not marked `fullScreen`) against
 * a single rendered bottom line. Preserves `^...$` line-anchored patterns and avoids
 * replaying scrolled-up prompts higher on the screen. `raw` follows the matching rule.
 */
/**
 * Shared suppression for `raw: true` typing responses. Both the stream responder
 * (per PTY chunk) and the heartbeat (per rendered screen) can match the same prompt
 * line; raw keys must be written once per appearance of the line. `retain` forgets
 * lines that left the screen so a genuinely new prompt can fire again.
 */
export class RawTypingGuard {
  private sent = new Set<string>();
  /** True the first time this (response, line) pair is seen since it last left the screen. */
  claim(sendString: string, line: string): boolean {
    const key = `${sendString}\0${line.trim()}`;
    if (this.sent.has(key)) return false;
    this.sent.add(key);
    return true;
  }
  /** Keep only pairs still on screen: `active` holds `${sendString}\0${trimmedLine}` keys. */
  retain(active: Set<string>): void {
    for (const key of this.sent) if (!active.has(key)) this.sent.delete(key);
  }
  static key(sendString: string, line: string): string {
    return `${sendString}\0${line.trim()}`;
  }
}

/**
 * Pick which full-screen matches to send this heartbeat. A `raw` match fires once when
 * it goes unmatched -> matched, stays suppressed across unrelated repaints while it
 * remains visible, and re-arms once it disappears (`guard.retain` always runs).
 * Non-raw matches keep their per-evaluation behaviour.
 */
export function selectFullScreenSends(
  guard: RawTypingGuard,
  matches: TypingMatch[],
): TypingMatch[] {
  const active = new Set(
    matches.filter((m) => m.raw).map((m) => RawTypingGuard.key(m.sendString, "")),
  );
  guard.retain(active);
  return matches.filter((m) => !m.raw || guard.claim(m.sendString, ""));
}

/** Whether any regex matches `input`, safe for stateful regexes. */
export function anyMatchFresh(rxs: RegExp[] | undefined, input: string): boolean {
  return Boolean(rxs?.some((rx) => testFresh(rx, input)));
}

/** `test` that is safe for stateful (`g` / `y`) regexes: always starts from index 0. */
export function testFresh(rx: RegExp, input: string): boolean {
  rx.lastIndex = 0;
  const hit = rx.test(input);
  rx.lastIndex = 0;
  return hit;
}

export function matchLineTypingRespond(
  typingRespond: Record<string, RegExp[]> | undefined,
  line: string,
): TypingMatch[] {
  if (!typingRespond) return [];
  const matched: TypingMatch[] = [];
  for (const [sendString, patterns] of Object.entries(typingRespond)) {
    const hit = patterns.find((rx) => !fullScreenTypingPatterns.has(rx) && testFresh(rx, line));
    if (hit) matched.push({ sendString, raw: rawTypingPatterns.has(hit) });
  }
  return matched;
}

/**
 * Check whether any `working` pattern matches the recent terminal tail.
 * Multi-line (`m` flag) patterns test the raw newline-preserving tail so `^...$`
 * row anchors still match when transcript lines sit above the footer; ordinary
 * patterns test the whitespace-flattened string.
 */
export function matchesWorkingScreen(working: RegExp[] | undefined, tail: string): boolean {
  if (!working?.length) return false;
  const flattened = tail.replace(/\s+/g, " ");
  return working.some((rgx) => testFresh(rgx, rgx.multiline ? tail : flattened));
}

/**
 * Match full-screen `typingRespond` rules (patterns marked `fullScreen: true`, such as
 * Grok's multi-line welcome trust dialog) against `visibleScreen`. `raw` is true only
 * when the matching pattern opted into raw key writes (`raw: true` in config).
 */
export function matchFullScreenTypingRespond(
  typingRespond: Record<string, RegExp[]> | undefined,
  visibleScreen: string,
): TypingMatch[] {
  if (!typingRespond) return [];
  const matched: TypingMatch[] = [];
  for (const [sendString, patterns] of Object.entries(typingRespond)) {
    const hit = patterns.find(
      (rx) => fullScreenTypingPatterns.has(rx) && testFresh(rx, visibleScreen),
    );
    if (hit) matched.push({ sendString, raw: rawTypingPatterns.has(hit) });
  }
  return matched;
}
