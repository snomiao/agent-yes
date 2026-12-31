//! Local Codex profiles share rollouts, not their account or SQLite state.
use anyhow::{ensure, Context, Result};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    path::Path,
};

#[cfg(unix)]
use std::os::unix::fs::symlink as link_dir;
#[cfg(windows)]
use std::os::windows::fs::symlink_dir as link_dir;

fn identical(a: &Path, b: &Path) -> Result<bool> {
    let (mut a, mut b) = (File::open(a)?, File::open(b)?);
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut left, mut right) = ([0; 16384], [0; 16384]);
    loop {
        let n = a.read(&mut left)?;
        if n == 0 {
            return Ok(b.read(&mut right)? == 0);
        }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
}

// Hard links preserve open writers and locks and never replace another thread.
// Only descend into real directories. Never follow links out of either tree.
fn merge(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    ensure!(
        dst.symlink_metadata()?.is_dir(),
        "Unexpected link at {}",
        dst.display()
    );
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            merge(&from, &to)?;
        } else {
            ensure!(kind.is_file(), "Unexpected file at {}", from.display());
            if let Err(e) = fs::hard_link(&from, &to) {
                if e.kind() != ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
                ensure!(
                    to.symlink_metadata()?.is_file() && identical(&from, &to)?,
                    "Conflicting Codex history at {} and {}. Reconcile both files before retrying.",
                    from.display(),
                    to.display()
                );
            }
        }
    }
    Ok(())
}

pub fn share(profile: &Path, default: &Path) -> Result<()> {
    fs::create_dir_all(default)?;
    let default = default.canonicalize()?;
    if profile == default {
        return Ok(());
    }
    for name in ["thread-writer-locks", "archived_sessions", "sessions"] {
        ensure!(
            !profile.starts_with(default.join(name)) && !default.starts_with(profile.join(name)),
            "A Codex home cannot be inside a shared history directory"
        );
    }
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(profile.join(".ay-history.lock"))?;
    // Concurrent launches can briefly share a lock across fork, before exec.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(25))
            }
            Err(e) => return Err(e).context("Codex history migration is busy"),
        }
    }
    for name in ["thread-writer-locks", "archived_sessions", "sessions"] {
        let local = profile.join(name);
        let shared = default.join(name);
        let backup = profile.join(format!(".ay-original-{name}"));
        if local.is_symlink() {
            ensure!(
                fs::read_link(&local)? == shared,
                "Unexpected Codex history link at {}",
                local.display()
            );
            continue;
        }
        fs::create_dir_all(&shared)?;
        ensure!(
            shared.symlink_metadata()?.is_dir(),
            "Unexpected link at {}",
            shared.display()
        );
        if local.try_exists()? {
            ensure!(
                local.is_dir() && !backup.try_exists()?,
                "Cannot move {} to {}",
                local.display(),
                backup.display()
            );
            merge(&local, &shared)?;
            fs::rename(&local, &backup)?;
        }
        if let Err(e) = link_dir(&shared, &local) {
            if backup.is_dir() && !local.try_exists()? {
                fs::rename(&backup, &local)?;
            }
            return Err(e).context("Cannot link local Codex history");
        }
    }
    lock.unlock()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shares_old_and_new_threads_but_keeps_login_private() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let default = tmp.path().join("default");
        let profile = tmp.path().join("profile");
        let other = tmp.path().join("other");
        fs::create_dir_all(profile.join("sessions/year"))?;
        fs::create_dir(&other)?;
        fs::write(profile.join("sessions/year/old"), "old")?;
        fs::write(profile.join("config.toml"), "private")?;
        share(&profile, &default)?;
        share(&profile, &default)?;
        share(&other, &default)?;
        fs::write(other.join("sessions/new"), "new")?;
        assert_eq!(fs::read(profile.join("sessions/new"))?, b"new");
        assert_eq!(fs::read(other.join("sessions/year/old"))?, b"old");
        assert!(profile.join(".ay-original-sessions/year/old").exists());
        assert!(!default.join("config.toml").exists());
        for dir in ["thread-writer-locks", "archived_sessions"] {
            assert_eq!(
                profile.join(dir).canonicalize()?,
                other.join(dir).canonicalize()?
            );
        }
        Ok(())
    }

    #[test]
    fn leaves_default_and_unrelated_links_alone() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let default = tmp.path().canonicalize()?;
        share(&default, &default)?;
        assert!(!default.join("sessions").exists());
        let profile = default.join("profile");
        fs::create_dir(&profile)?;
        link_dir(&default, profile.join("sessions"))?;
        assert!(share(&profile, &default).is_err());
        assert_eq!(profile.join("sessions").canonicalize()?, default);
        Ok(())
    }

    #[test]
    fn never_overwrites_a_fork() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        for home in [&a, &b] {
            fs::create_dir_all(home.join("sessions"))?;
            fs::write(home.join("sessions/id"), home.to_string_lossy().as_bytes())?;
        }
        assert!(share(&a, &b).is_err());
        assert!(!a.join("sessions").is_symlink());
        assert!(!identical(&a.join("sessions/id"), &b.join("sessions/id"))?);
        Ok(())
    }
}
