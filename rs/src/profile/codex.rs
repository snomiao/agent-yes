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

fn links_to(link: &Path, expected: &Path) -> Result<bool> {
    let target = fs::read_link(link)?;
    if target == expected {
        return Ok(true);
    }
    // Windows read_link can drop the verbatim drive prefix inserted by
    // canonicalize. Keep the exact destination check for every other path.
    #[cfg(windows)]
    if let Some(path) = expected.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        return Ok(target == Path::new(path) && link.canonicalize()? == expected);
    }
    Ok(false)
}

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

fn acquire(path: &Path) -> Result<File> {
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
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
    Ok(lock)
}
#[cfg(unix)]
use std::os::unix::fs::symlink as link_file;
#[cfg(windows)]
use std::os::windows::fs::symlink_file as link_file;

const INDEX: &str = "session_index.jsonl";
const INDEX_LOCK: &str = "session_index.jsonl.lock";

// The last row for an ID wins. Keep the complete original files for rollback,
// and append only newer local titles so a stale profile cannot undo a rename.
fn merge_titles(shared: &Path, local: &Path) -> Result<()> {
    use std::io::Write;
    #[derive(serde::Deserialize)]
    struct Title {
        id: String,
        updated_at: String,
    }
    let current = fs::read_to_string(shared)?;
    let incoming = fs::read_to_string(local)?;
    let mut latest = std::collections::HashMap::new();
    let mut additions = Vec::new();
    for (is_local, lines) in [(false, &current), (true, &incoming)] {
        for line in lines.lines().filter(|s| !s.trim().is_empty()) {
            let title: Title = serde_json::from_str(line).context("Invalid Codex session index")?;
            let updated = chrono::DateTime::parse_from_rfc3339(&title.updated_at)?;
            if latest.get(&title.id).is_none_or(|time| *time < updated) {
                latest.insert(title.id, updated);
                if is_local {
                    additions.push(line);
                }
            }
        }
    }
    if !additions.is_empty() {
        let mut tmp =
            tempfile::NamedTempFile::new_in(shared.parent().context("Missing index parent")?)?;
        tmp.write_all(current.as_bytes())?;
        if !current.is_empty() && !current.ends_with('\n') {
            writeln!(tmp)?;
        }
        for line in additions {
            writeln!(tmp, "{line}")?;
        }
        tmp.as_file().sync_all()?;
        tmp.persist(shared)?;
    }
    Ok(())
}

fn share_titles(profile: &Path, default: &Path) -> Result<()> {
    let local = profile.join(INDEX);
    let shared = default.join(INDEX);
    let local_lock = profile.join(INDEX_LOCK);
    let shared_lock = default.join(INDEX_LOCK);
    for (from, to) in [(&shared, &local), (&shared_lock, &local_lock)] {
        ensure!(
            !from.is_symlink(),
            "Unexpected Codex index link at {}",
            from.display()
        );
        if to.is_symlink() {
            ensure!(
                links_to(to, from)?,
                "Unexpected Codex index link at {}",
                to.display()
            );
        }
    }
    if local.is_symlink() && local_lock.is_symlink() {
        return Ok(());
    }
    let global = acquire(&shared_lock)?;
    let private = if !local_lock.is_symlink() {
        Some(acquire(&local_lock)?)
    } else {
        None
    };
    if !shared.try_exists()? {
        tempfile::NamedTempFile::new_in(default)?.persist_noclobber(&shared)?;
    }
    if !local.is_symlink() && local.try_exists()? {
        ensure!(
            local.is_file() && shared.is_file(),
            "Expected regular Codex title indexes"
        );
        merge_titles(&shared, &local)?;
    }
    for (name, from, to) in [
        (INDEX_LOCK, shared_lock, local_lock),
        (INDEX, shared, local),
    ] {
        if to.is_symlink() {
            continue;
        }
        let backup = profile.join(format!(".ay-original-{name}"));
        let existed = to.try_exists()?;
        if existed {
            ensure!(
                !backup.try_exists()? && !backup.is_symlink(),
                "Preserve {} before relinking {}",
                backup.display(),
                to.display()
            );
            fs::rename(&to, &backup)?;
        }
        if let Err(e) = link_file(&from, &to) {
            if existed && !to.try_exists()? {
                fs::rename(backup, to)?;
            }
            return Err(e.into());
        }
    }
    if let Some(lock) = private {
        lock.unlock()?;
    }
    global.unlock()?;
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
    let lock = acquire(&profile.join(".ay-history.lock"))?;
    for name in ["thread-writer-locks", "archived_sessions", "sessions"] {
        let local = profile.join(name);
        let shared = default.join(name);
        let backup = profile.join(format!(".ay-original-{name}"));
        if local.is_symlink() {
            ensure!(
                links_to(&local, &shared)?,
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
    share_titles(profile, &default)?;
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
    #[test]
    fn titles_merge_by_time_and_survive_replacing_the_shared_index() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let default = tmp.path().join("default");
        let local = tmp.path().join("local");
        fs::create_dir(&default)?;
        fs::create_dir(&local)?;
        let row = |id: &str, hour: u8| {
            format!("{{\"id\":\"{id}\",\"thread_name\":\"test{hour}\",\"updated_at\":\"2026-01-01T0{hour}:00:00Z\"}}\n")
        };
        fs::write(default.join(INDEX), row("one", 2))?;
        let original = row("one", 1) + &row("two", 3);
        fs::write(local.join(INDEX), &original)?;
        share(&local, &default)?;
        share(&local, &default)?;
        assert_eq!(
            fs::read_to_string(local.join(INDEX))?,
            row("one", 2) + &row("two", 3)
        );
        assert_eq!(
            fs::read_to_string(local.join(".ay-original-session_index.jsonl"))?,
            original
        );
        assert_eq!(
            local.join(INDEX_LOCK).canonicalize()?,
            default.join(INDEX_LOCK).canonicalize()?
        );
        fs::write(default.join("new"), row("one", 4))?;
        fs::rename(default.join("new"), default.join(INDEX))?;
        assert_eq!(fs::read_to_string(local.join(INDEX))?, row("one", 4));
        Ok(())
    }
}
