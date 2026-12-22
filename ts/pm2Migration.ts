/** Transaction boundaries for replacing a PM2 registration without losing it. */
export interface Pm2Migration {
  pm2: string;
  online: boolean;
  replacement: string;
  run: (argv: string[]) => Promise<number>;
  verify: () => Promise<boolean>;
  replacementExists: () => Promise<boolean | null>;
  verifyOriginal: () => Promise<boolean>;
  pending: (value: boolean) => Promise<void>;
  report: (message: string) => void;
}

export async function stopPm2ForMigration(m: Pm2Migration): Promise<number> {
  const code = await m.run([m.pm2, "stop", "agent-yes"]);
  if (code !== 0)
    m.report("PM2 stop failed; replacement was not started and the registration was kept.");
  return code;
}

/** The pending marker makes a failed PM2 save retryable after delete succeeded. */
export async function cleanupPm2Migration(m: Pm2Migration, registered: boolean): Promise<number> {
  await m.pending(true);
  if (registered) {
    const deleted = await m.run([m.pm2, "delete", "agent-yes"]);
    if (deleted !== 0) {
      m.report(
        "PM2 delete failed; the replacement is running, but cleanup is pending. Re-run install to retry.",
      );
      return deleted;
    }
  }
  const saved = await m.run([m.pm2, "save", "--force"]);
  if (saved !== 0) {
    m.report(
      "PM2 save failed; its boot snapshot may still contain the old registration. Re-run install to retry cleanup.",
    );
    return saved;
  }
  await m.pending(false);
  return 0;
}

export async function finishPm2Migration(m: Pm2Migration, startCode: number): Promise<number> {
  if (startCode === 0 && (await m.verify())) return cleanupPm2Migration(m, true);
  m.report("Replacement did not start successfully; retaining the PM2 registration.");
  // Even a failed start can leave an auto-restarting replacement registration.
  // Remove it before restarting PM2, otherwise both managers may host the room.
  const replacementExists = await m.replacementExists();
  if (replacementExists === null) {
    m.report(
      "Rollback could not determine replacement state; PM2 was not restarted. Inspect both managers before retrying.",
    );
    return startCode || 1;
  }
  if (replacementExists) {
    const stopped = await m.run([m.replacement, "stop", "agent-yes"]);
    const deleted = await m.run([m.replacement, "delete", "agent-yes"]);
    if (stopped !== 0 || deleted !== 0) {
      m.report(
        "Rollback could not remove the replacement; PM2 was not restarted. Inspect both managers before retrying.",
      );
      return startCode || stopped || deleted || 1;
    }
  }
  if (m.online) {
    const restored = await m.run([m.pm2, "restart", "agent-yes"]);
    if (restored !== 0 || !(await m.verifyOriginal())) {
      m.report(
        "Rollback failed to restart PM2; its registration is preserved but service was not restored.",
      );
      return restored || 1;
    }
  }
  return startCode || 1;
}
