import { parseCommandString } from "execa";
import { logger } from "../logger.ts";
import { tryCatch } from "../tryCatch.ts";
import pty, { type IPty } from "../pty.ts";
import type { AgentCliConfig } from "../index.ts";
import type { SUPPORTED_CLIS } from "../SUPPORTED_CLIS.ts";
import { execSync } from "node:child_process";
import { getInstalledPackage } from "../versionChecker.ts";
import { applyAgentNice, niceCommand } from "../agentNice.ts";
import { resolveProgram } from "../resolveBinary.ts";
import { ownInstall } from "../ownEnv.ts";

/**
 * Agent spawning utilities
 */

export interface SpawnOptions {
  cli: SUPPORTED_CLIS;
  cliConf: AgentCliConfig;
  cliArgs: string[];
  verbose: boolean;
  install: boolean;
  ptyOptions: {
    name: string;
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
  };
}

/**
 * Get install command based on platform and configuration
 *
 * Selects the appropriate install command from the configuration
 * based on the current platform (Windows/Unix) and available shells.
 * Falls back to npm if platform-specific commands aren't available.
 *
 * @param installConfig - Install command configuration (string or platform-specific object)
 * @returns Install command string or null if no suitable command found
 *
 * @example
 * ```typescript
 * // Simple string config
 * getInstallCommand('npm install -g claude-cli')
 *
 * // Platform-specific config
 * getInstallCommand({
 *   windows: 'npm install -g claude-cli',
 *   unix: 'curl -fsSL install.sh | sh',
 *   npm: 'npm install -g claude-cli'
 * })
 * ```
 */
function getInstallCommand(
  installConfig:
    | string
    | { powershell?: string; bash?: string; npm?: string; unix?: string; windows?: string },
): string | null {
  if (typeof installConfig === "string") {
    return installConfig;
  }

  const isWindows = process.platform === "win32";
  const platform = isWindows ? "windows" : "unix";

  // Try platform-specific commands first
  if (installConfig[platform]) {
    return installConfig[platform];
  }

  // Try shell-specific commands
  if (isWindows && installConfig.powershell) {
    return installConfig.powershell;
  }

  if (!isWindows && installConfig.bash) {
    return installConfig.bash;
  }

  // Fallback to npm if available
  if (installConfig.npm) {
    return installConfig.npm;
  }

  return null;
}

/**
 * Check if error is a command not found error
 */
function isCommandNotFoundError(e: unknown): boolean {
  if (e instanceof Error) {
    return (
      e.message.includes("command not found") || // unix
      e.message.includes("ENOENT") || // unix
      e.message.includes("spawn") // windows
    );
  }
  return false;
}

/**
 * Spawn agent CLI process with error handling and auto-install
 *
 * Creates a new PTY process for the specified CLI with comprehensive error
 * handling. If the CLI is not found and auto-install is enabled, attempts
 * to install it automatically. Includes special handling for bun-pty issues.
 *
 * @param options - Spawn configuration options
 * @returns IPty process instance
 * @throws Error if CLI not found and installation fails or is disabled
 *
 * @example
 * ```typescript
 * const shell = spawnAgent({
 *   cli: 'claude',
 *   cliConf: config.clis.claude,
 *   cliArgs: ['--verbose'],
 *   verbose: true,
 *   install: false,
 *   ptyOptions: {
 *     name: 'xterm-color',
 *     cols: 80,
 *     rows: 30,
 *     cwd: '/path/to/project',
 *     env: process.env
 *   }
 * });
 * ```
 */
export function spawnAgent(options: SpawnOptions): IPty {
  const { cli, cliConf, cliArgs, install, ptyOptions } = options;

  const spawn = () => {
    const cliCommand = cliConf?.binary || cli;
    let [bin, ...args] = [...parseCommandString(cliCommand), ...cliArgs];
    // Resolve to an absolute path first so a cwd entry named like the CLI can't
    // shadow the real binary and abort the forked child (issue #138). Throws a
    // command-not-found error, which the handler below routes to auto-install.
    const program = resolveProgram(bin!, ptyOptions.env.PATH);
    logger.debug(`Spawning ${program} (${args.length} arguments)`);
    // Deprioritize the agent CLI so it yields CPU to the interactive `ay serve`
    // daemon under load (see ts/agentNice.ts): on Unix it starts under nice(1)
    // at its nice already; otherwise it is reniced after the spawn
    // (fire-and-forget). The child's threads/descendants inherit the nice. The
    // Rust runtime does the same in rs/src/pty_spawner.rs.
    const niced = niceCommand(program, args);
    const spawned = pty.spawn(niced.file, niced.args, ptyOptions);
    logger.info(
      `[${cli}-yes] Spawned ${bin} with PID ${spawned.pid} (agent-yes v${getInstalledPackage().version})`,
    );
    if (!niced.niced) void applyAgentNice(spawned.pid);
    return spawned;
  };

  return tryCatch(
    // error handler
    (error: unknown, attempts: number, spawn, ...args) => {
      logger.error(`Fatal: Failed to start ${cli}.`);

      const isNotFound = isCommandNotFoundError(error);
      if (cliConf?.install && isNotFound) {
        const installCmd = getInstallCommand(cliConf.install);
        if (!installCmd) {
          logger.error(`No suitable install command found for ${cli} on this platform`);
          throw error;
        }

        logger.info(`Please install the cli by run ${installCmd}`);

        // For the whole machine, so this directory has no say in it: see ownInstall.
        const own = ownInstall();
        if (install && own.blocked !== null)
          logger.error(`Not installing ${cli} from this directory: ${own.blocked}`);
        if (install && own.blocked === null) {
          logger.debug(`Attempting to install ${cli}...`);
          // Note: using execSync for simplicity, but this will block the event loop.
          // maybe in future we should refactor whole spawnAgent to be async and use exec instead.
          // but this would be a bigger change, so we can consider it in future if needed.
          try {
            execSync(installCmd, { stdio: "inherit", env: own.env, cwd: own.cwd });
          } catch (error) {
            if (own.failureHint) logger.error(`Installing ${cli} failed.${own.failureHint}`);
            throw error;
          }

          // Note: If the process times out or has a non-zero exit code, execSync will throw.
          logger.info(`${cli} installed successfully. Please rerun the command.`);
          return spawn(...args); // retry spawning after installation
        } else {
          logger.error(`If you did not installed it yet, Please install it first: ${installCmd}`);
          throw error;
        }
      }

      if (globalThis.Bun && error instanceof Error && error.stack?.includes("bun-pty")) {
        // try to fix bun-pty issues
        logger.error(`Detected bun-pty issue, attempted to fix it. Please try again.`);
        require("../pty-fix");
        // unable to retry with same process, so exit here.
      }
      throw error;
    },
    spawn,
  )();
}
