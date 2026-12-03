import { mkdir, readdir, readFile, rename, writeFile } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { lock } from "proper-lockfile";

// Allow overriding for testing
const sessionHome = () => process.env.CLI_YES_TEST_HOME || homedir();
const getSessionsFile = () =>
  path.join(sessionHome(), ".config", "agent-yes", "codex-sessions.json");

function legacySessionsFile(): string | undefined {
  const home = sessionHome();
  let config: string | undefined;
  if (process.platform === "darwin") config = path.join(home, "Library", "Application Support");
  else if (process.platform === "win32")
    config = process.env.CLI_YES_TEST_HOME
      ? path.join(home, "AppData", "Roaming")
      : process.env.APPDATA;
  else if (process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME))
    config = process.env.XDG_CONFIG_HOME;
  return config && path.join(config, "agent-yes", "codex-sessions.json");
}

const getCodexSessionsDir = () =>
  process.env.CLI_YES_TEST_HOME
    ? path.join(process.env.CLI_YES_TEST_HOME, ".codex", "sessions")
    : path.join(homedir(), ".codex", "sessions");

interface CodexSessionMap {
  [cwd: string]: {
    sessionId: string;
    lastUsed: string; // ISO timestamp
  };
}

export interface CodexSession {
  id: string;
  timestamp: string;
  cwd: string;
  filePath: string;
  git?: {
    commit_hash: string;
    branch: string;
    repository_url: string;
  };
}

/**
 * Load the session map from the config file
 */
async function loadSessionMap(file = getSessionsFile()): Promise<CodexSessionMap> {
  try {
    const content = await readFile(file, "utf-8");
    return JSON.parse(content);
  } catch {
    // File doesn't exist or is invalid, return empty map
    return {};
  }
}

/** Persist a cwd under the same short-lived directory lock as the Rust writer. */
export async function storeSessionForCwd(cwd: string, sessionId: string): Promise<void> {
  const file = getSessionsFile();
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const release = await lock(file, { realpath: false, retries: { retries: 5, minTimeout: 50 } });
    try {
      const sessions = await loadSessionMap(file);
      sessions[cwd] = { sessionId, lastUsed: new Date().toISOString() };
      await writeFile(file + ".tmp", JSON.stringify(sessions, null, 2));
      await rename(file + ".tmp", file);
    } finally {
      await release();
    }
  } catch (error) {
    console.warn("Failed to save codex session map:", error);
  }
}

/**
 * Parse a codex session file to extract session metadata
 */
async function parseCodexSessionFile(filePath: string): Promise<CodexSession | null> {
  try {
    const content = await readFile(filePath, "utf-8");
    const lines = content.trim().split("\n");

    // Find the session_meta line
    for (const line of lines) {
      if (!line.trim()) continue;

      const data = JSON.parse(line);
      if (data.type === "session_meta" && data.payload) {
        const payload = data.payload;
        return {
          id: payload.id,
          timestamp: payload.timestamp || data.timestamp,
          cwd: payload.cwd,
          filePath,
          git: payload.git,
        };
      }
    }

    return null;
  } catch {
    // Ignore files that can't be parsed
    return null;
  }
}

/**
 * Get all codex sessions from the .codex/sessions directory
 */
async function getAllCodexSessions(): Promise<CodexSession[]> {
  const sessions: CodexSession[] = [];
  const codexSessionsDir = getCodexSessionsDir();

  try {
    // Walk through year/month/day structure
    const years = await readdir(codexSessionsDir);

    for (const year of years) {
      const yearPath = path.join(codexSessionsDir, year);
      try {
        const months = await readdir(yearPath);

        for (const month of months) {
          const monthPath = path.join(yearPath, month);
          try {
            const days = await readdir(monthPath);

            for (const day of days) {
              const dayPath = path.join(monthPath, day);
              try {
                const files = await readdir(dayPath);

                for (const file of files) {
                  if (file.endsWith(".jsonl")) {
                    const sessionPath = path.join(dayPath, file);
                    const session = await parseCodexSessionFile(sessionPath);
                    if (session) {
                      sessions.push(session);
                    }
                  }
                }
              } catch {
                // Skip directories we can't read
              }
            }
          } catch {
            // Skip directories we can't read
          }
        }
      } catch {
        // Skip directories we can't read
      }
    }
  } catch {
    // .codex/sessions directory doesn't exist or can't be read
    return [];
  }

  return sessions.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
}

/**
 * Get the most recent session for a specific working directory from actual codex files
 */
async function getMostRecentCodexSessionForCwd(targetCwd: string): Promise<CodexSession | null> {
  const allSessions = await getAllCodexSessions();
  const sessionsForCwd = allSessions.filter((session) => session.cwd === targetCwd);
  return sessionsForCwd[0] || null;
}

/**
 * Get the last session ID for a specific working directory
 * Now checks actual codex session files first, falls back to stored mapping
 */
export async function getSessionForCwd(cwd: string): Promise<string | null> {
  // First try to get the most recent session from actual codex files
  const recentSession = await getMostRecentCodexSessionForCwd(cwd);
  if (recentSession) {
    return recentSession.id;
  }

  // Fall back to stored mapping
  const current = (await loadSessionMap())[cwd];
  const legacy = legacySessionsFile();
  if (legacy && legacy !== getSessionsFile()) {
    const previous = (await loadSessionMap(legacy))[cwd];
    if (previous && (!current || Date.parse(previous.lastUsed) > Date.parse(current.lastUsed))) {
      return previous.sessionId;
    }
  }
  return current?.sessionId || null;
}

/**
 * Extract session ID from codex output
 * Session IDs are UUIDs in the format: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
 */
/**
 * True for the codex CLI and every codex-derived variant (`codex-ds`,
 * `codex-ds-direct`, …) — they all run the same `codex` binary and print the
 * same session-id banner, so the session capture/resume path must treat them
 * alike. Keying those sites on an exact `=== "codex"` made `--continue` on a
 * variant silently start a fresh session instead of resuming.
 *
 * The per-cwd session store is therefore shared across codex variants. That is
 * fine: resuming re-applies the launching CLI's own `defaultArgs`, so a session
 * resumed via `codex-ds` still talks to DeepSeek.
 */
export function isCodexFamily(cli: string): boolean {
  return cli === "codex" || cli.startsWith("codex-");
}

export function extractSessionId(output: string): string | null {
  // Look for session ID in various contexts where it might appear
  const sessionIdRegex = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
  const match = output.match(sessionIdRegex);
  return match ? match[0] : null;
}

/**
 * Extract session ID from codex session file content
 * More reliable method that parses the session metadata
 */
export function extractSessionIdFromSessionMeta(sessionContent: string): string | null {
  try {
    // Parse the first line which should contain session metadata
    const firstLine = sessionContent.split("\n")[0]!;
    const sessionMeta = JSON.parse(firstLine);

    if (sessionMeta.type === "session_meta" && sessionMeta.payload?.id) {
      return sessionMeta.payload.id;
    }
  } catch {
    // If parsing fails, fall back to regex extraction
  }

  return extractSessionId(sessionContent);
}

/**
 * Get recent sessions for a specific working directory from actual codex files
 */
export async function getRecentSessionsForCwd(
  targetCwd: string,
  limit = 5,
): Promise<CodexSession[]> {
  const allSessions = await getAllCodexSessions();
  const sessionsForCwd = allSessions.filter((session) => session.cwd === targetCwd);
  return sessionsForCwd.slice(0, limit);
}

/**
 * Get all working directories with session counts from actual codex files
 */
export async function getAllWorkingDirectories(): Promise<
  { cwd: string; count: number; lastSession: string }[]
> {
  const allSessions = await getAllCodexSessions();
  const cwdMap = new Map<string, { count: number; lastSession: string }>();

  for (const session of allSessions) {
    const existing = cwdMap.get(session.cwd);
    if (existing) {
      existing.count++;
      if (new Date(session.timestamp) > new Date(existing.lastSession)) {
        existing.lastSession = session.timestamp;
      }
    } else {
      cwdMap.set(session.cwd, {
        count: 1,
        lastSession: session.timestamp,
      });
    }
  }

  return Array.from(cwdMap.entries())
    .map(([cwd, data]) => ({ cwd, ...data }))
    .sort((a, b) => new Date(b.lastSession).getTime() - new Date(a.lastSession).getTime());
}
