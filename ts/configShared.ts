import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { AgentCliConfig, AgentYesConfig } from "./index.ts";

export type RegexSource = string | { pattern: string; flags?: string };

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
  resumeCommand?: RegexSource;
  exitCommands?: string[];
  exitCommand?: string[];
};

type RawAgentYesConfig = {
  configDir?: string;
  logsDir?: string;
  clis?: Record<string, RawCliConfig>;
};

function isRegexSourceObject(value: unknown): value is { pattern: string; flags?: string } {
  return (
    !!value &&
    typeof value === "object" &&
    "pattern" in value &&
    typeof (value as { pattern?: unknown }).pattern === "string" &&
    (!("flags" in value) || typeof (value as { flags?: unknown }).flags === "string")
  );
}

export function compileRegexSource(source: RegexSource | RegExp): RegExp {
  if (source instanceof RegExp) return source;
  if (typeof source === "string") return new RegExp(source);
  return new RegExp(source.pattern, source.flags ?? "");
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
 * matching via the `s` (`dotAll`) regex flag. Note: `m` alone is used on single-line
 * patterns (such as Claude's `❯ ?No, exit`), so it does NOT opt into full-screen scans.
 */
export function hasFullScreenTypingRespond(typingRespond?: Record<string, RegExp[]>): boolean {
  if (!typingRespond) return false;
  return Object.values(typingRespond).some((patterns) => patterns.some((rx) => rx.dotAll));
}

/**
 * Match single-line `typingRespond` rules (patterns without `s` / `dotAll`) against
 * a single rendered bottom line. Preserves `^...$` line-anchored patterns and avoids
 * replaying scrolled-up prompts higher on the screen.
 */
export function matchLineTypingRespond(
  typingRespond: Record<string, RegExp[]> | undefined,
  line: string,
): string[] {
  if (!typingRespond) return [];
  const matched: string[] = [];
  for (const [sendString, patterns] of Object.entries(typingRespond)) {
    if (patterns.some((rx) => !rx.dotAll && rx.test(line))) matched.push(sendString);
  }
  return matched;
}

/**
 * Match full-screen `typingRespond` rules (patterns explicitly carrying the `s` /
 * `dotAll` flag, such as Grok's multi-line welcome trust dialog) against `visibleScreen`.
 */
export function matchFullScreenTypingRespond(
  typingRespond: Record<string, RegExp[]> | undefined,
  visibleScreen: string,
): string[] {
  if (!typingRespond) return [];
  const matched: string[] = [];
  for (const [sendString, patterns] of Object.entries(typingRespond)) {
    if (patterns.some((rx) => rx.dotAll && rx.test(visibleScreen))) matched.push(sendString);
  }
  return matched;
}
