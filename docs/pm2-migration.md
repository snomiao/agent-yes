# PM2-to-oxmgr installation recovery

When an installation replaces a PM2 registration with oxmgr, the installer keeps
the PM2 registration until the replacement has been observed running twice.
Recorded launcher arguments are decoded back to serve options before the new
launcher is built, so a PM2-installed command is not nested inside another one.

A failed PM2 stop aborts before starting the replacement. A failed or immediately
exiting replacement is removed before restoring PM2. Rollback restarts PM2 only
if it was originally online; an originally stopped registration stays stopped.
An unsuccessful rollback is reported explicitly and does not claim restoration.

PM2 delete and save failures return a nonzero exit code. A private
`.pm2-migration-pending` marker under the agent state directory contains only a
cleanup sentinel, never command arguments or credentials. Re-running install
retries cleanup even if oxmgr already has the registration, or PM2 deletion
succeeded but saving its boot snapshot failed. Keep PM2 available until cleanup
has completed, since an old saved snapshot can otherwise revive the registration.

These safeguards do not choose between the separate TypeScript and native
installers. Canonical-installer policy and explicit migration between their
registrations are tracked separately in #602.

The automated regressions use temporary homes, synthetic manager executables,
and a private localhost HTTP fixture. They never run a real migration or stop a
real service. A real-manager migration and reboot recovery remain untested.
