//! Per-session file logging.
//!
//! Durable PTY logs live under `<cwd>/.agent-yes/` so they stay with the
//! project that produced them. Machine-global runtime state such as the pid
//! index, FIFO endpoints, winsize signals, and locks lives under
//! `$AGENT_YES_HOME` or `~/.agent-yes`.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::warn;

/// Raw PTY logs are an append-only capture that the reader renders by replaying
/// the bytes through an xterm. That renderer only ever consumes the trailing
/// ~64 MiB (`MAX_RENDER_BYTES` in the TS `readLogForRender`), because its
/// scrollback is bounded — so bytes older than that window are dead weight on
/// disk. A runaway CLI/TUI capture was seen reaching ~1 GB. Cap the file: once it
/// grows past `COMPACT_TRIGGER_BYTES`, compact it down to its last
/// `COMPACT_KEEP_BYTES`, which stays comfortably above the render window so no
/// visible output is lost. Compaction runs in-process under the writer's own
/// lock, so nothing else appends to the file while it happens.
pub const COMPACT_KEEP_BYTES: u64 = 80 * 1024 * 1024;
pub const COMPACT_TRIGGER_BYTES: u64 = 160 * 1024 * 1024;

struct WriterState {
    file: Option<fs::File>,
    /// Bytes in the file, tracked so `write` avoids a `stat` on every chunk.
    /// Seeded from the existing file size so a restart doesn't lose the cap.
    written: u64,
}

/// Writes raw PTY output to a log file
pub struct LogWriter {
    state: Arc<Mutex<WriterState>>,
    pub raw_log_path: Option<PathBuf>,
}

impl LogWriter {
    pub fn new(pid: u32, cwd: &str) -> Self {
        let (file, path) = match project_log_dir(cwd) {
            Some(dir) => {
                let _ = fs::create_dir_all(&dir);
                let _ = ensure_project_gitignore(&dir);
                match create_session_log(&dir, pid) {
                    Ok((f, path)) => (Some(f), Some(path)),
                    Err(e) => {
                        warn!("Failed to create session log in {:?}: {}", dir, e);
                        (None, None)
                    }
                }
            }
            None => (None, None),
        };
        let written = path
            .as_ref()
            .and_then(|p| fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0);
        Self {
            state: Arc::new(Mutex::new(WriterState { file, written })),
            raw_log_path: path,
        }
    }

    /// Open an existing raw log file in append mode (used by hot-upgrade adopt
    /// mode so post-execve output continues appending to the same session log).
    pub fn open_append(path: PathBuf) -> Self {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let file = match fs::OpenOptions::new().create(true).append(true).open(&path) {
            Ok(f) => Some(f),
            Err(e) => {
                warn!("Failed to open session log {:?} for append: {}", path, e);
                None
            }
        };
        let written = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Self {
            state: Arc::new(Mutex::new(WriterState { file, written })),
            raw_log_path: Some(path),
        }
    }

    /// Flush buffered log bytes to disk (called before in-place `execve()`).
    pub fn flush(&self) {
        if let Ok(mut g) = self.state.lock() {
            if let Some(f) = g.file.as_mut() {
                let _ = f.flush();
            }
        }
    }

    pub fn write(&self, data: &str) -> Option<u64> {
        let Ok(mut g) = self.state.lock() else {
            return None;
        };
        if g.file.is_none() {
            return None;
        }
        {
            let f = g.file.as_mut().expect("checked is_some above");
            if f.write_all(data.as_bytes()).is_err() {
                return None;
            }
        }
        g.written = g.written.saturating_add(data.len() as u64);
        if g.written > COMPACT_TRIGGER_BYTES {
            if let Some(path) = self.raw_log_path.clone() {
                match compact_tail(&path, COMPACT_KEEP_BYTES) {
                    // In-place truncation keeps the same inode, so the append fd
                    // in `g.file` stays valid — its next O_APPEND write lands at
                    // the new EOF. No handle swap needed.
                    Ok(len) => g.written = len,
                    Err(e) => warn!("raw log compaction failed for {:?}: {}", path, e),
                }
            }
        }
        Some(g.written)
    }

    /// Close the writer before archiving (also works on Windows). Preserve a
    /// lossless gzip replay whenever a terminal render cannot hold the history.
    pub fn finalize(&self, rendered: &str, preserve_raw: bool) -> std::io::Result<PathBuf> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| std::io::Error::other("log writer poisoned"))?;
        if let Some(file) = state.file.take() {
            file.sync_all()?;
        }
        archive_log(
            self.raw_log_path
                .as_deref()
                .ok_or_else(|| std::io::Error::other("no log path"))?,
            rendered,
            preserve_raw,
        )
    }
}

/// Reserve the stem with create_new, so concurrent starts and already-archived
/// sessions cannot reuse a filename. The metadata always carries the real time.
fn create_session_log(dir: &Path, pid: u32) -> std::io::Result<(fs::File, PathBuf)> {
    let started_at = chrono::Utc::now().timestamp_millis();
    for offset in 0..10_000 {
        let stamp = chrono::DateTime::from_timestamp_millis(started_at + offset)
            .ok_or_else(|| std::io::Error::other("invalid log timestamp"))?
            .format("%Y%m%d.%H%M%S.%3fZ")
            .to_string();
        let metadata = dir.join(format!("{stamp}.session.json"));
        let mut record = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&metadata)
        {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        };
        let path = dir.join(format!("{stamp}.raw.log"));
        if [".raw.log", ".raw.log.gz", ".log"]
            .iter()
            .any(|suffix| dir.join(format!("{stamp}{suffix}")).exists())
        {
            drop(record);
            fs::remove_file(&metadata)?;
            continue;
        }
        // Metadata is deliberately retained after raw-log compaction.
        serde_json::to_writer(
            &mut record,
            &serde_json::json!({"version":1,"pid":pid,"started_at":started_at}),
        )?;
        record.sync_all()?;
        match fs::OpenOptions::new()
            .write(true)
            .append(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => return Ok((file, path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other(
        "could not reserve a unique session timestamp",
    ))
}

/// Legacy PID logs and timestamp logs both remain readable/recoverable.
pub fn log_owner(path: &Path) -> Option<u32> {
    let stem = path.file_name()?.to_str()?.strip_suffix(".raw.log")?;
    if let Ok(pid) = stem.parse::<u32>() {
        return Some(pid);
    }
    let metadata = path.with_file_name(format!("{stem}.session.json"));
    let record: serde_json::Value = serde_json::from_slice(&fs::read(metadata).ok()?).ok()?;
    record.get("pid")?.as_u64()?.try_into().ok()
}

/// Write replacements completely before deleting the raw bytes. Gzip retains
/// every byte for alternate-screen and orphan sessions, whose full history
/// cannot be reconstructed from a single terminal viewport.
pub fn archive_log(raw: &Path, rendered: &str, preserve_raw: bool) -> std::io::Result<PathBuf> {
    let raw_name = raw.to_string_lossy();
    let base = raw_name
        .strip_suffix(".raw.log")
        .ok_or_else(|| std::io::Error::other("not a raw log"))?;
    let target = PathBuf::from(format!("{base}.log"));
    let preserve_raw = preserve_raw || rendered.trim().is_empty();
    let mut text = String::new();
    if preserve_raw {
        let archive = PathBuf::from(format!("{raw_name}.gz"));
        let tmp = archive.with_extension(format!("gz.{}.tmp", std::process::id()));
        let mut input = fs::File::open(raw)?;
        let output = fs::File::create(&tmp)?;
        let mut encoder = flate2::write::GzEncoder::new(output, flate2::Compression::default());
        std::io::copy(&mut input, &mut encoder)?;
        encoder.finish()?.sync_all()?;
        fs::rename(&tmp, &archive)?;
        text.push_str("[Final terminal view; complete terminal replay is preserved in the sibling .raw.log.gz file.]\n\n");
    }
    text.push_str(rendered);
    let tmp = target.with_extension(format!("log.{}.tmp", std::process::id()));
    let mut output = fs::File::create(&tmp)?;
    output.write_all(text.as_bytes())?;
    output.sync_all()?;
    drop(output);
    fs::rename(&tmp, &target)?;
    fs::remove_file(raw)?;
    Ok(target)
}

/// Recover logs whose wrapper could not finalize (kill, reboot, or old build).
/// Only the current workspace is scanned; alive or recently-written logs stay.
pub fn compact_orphan_logs(cwd: &str) {
    let dir = Path::new(cwd).join(".agent-yes");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(pid) = log_owner(&path) else {
            continue;
        };
        if crate::pid_store::is_process_alive(pid) {
            continue;
        }
        let Some(_lock) = crate::pid_store::acquire_lock(&path) else {
            continue;
        };
        let Ok(before) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !before.is_file()
            || before
                .modified()
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_none_or(|age| age < std::time::Duration::from_secs(300))
        {
            continue;
        }
        // Orphan logs have no reliable dimensions/exit record. Keep a lossless
        // replay instead of guessing a destructive terminal rendering.
        match archive_log(&path, "Exit details unavailable (orphaned log).\n", true) {
            Ok(rendered) => {
                crate::pid_store::PidStore::new().repoint_log(&path, &rendered);
                tracing::info!("Compacted orphan log {:?}", path);
            }
            Err(e) => warn!("Could not compact orphan log {:?}: {}", path, e),
        }
    }
}

/// Shrink `path` to its trailing `keep` bytes **in place** and return the new
/// length. Deliberately NOT a temp-file+rename: rename swaps the inode, which
/// would freeze any live follower (`ay serve`'s `/api/tail`, incl. the
/// agent-yes.com viewer over WebRTC) whose fd is bound to the old inode — it
/// would keep reading the unlinked file and never see new appends. Rewriting the
/// same inode instead lets serve's `if (size < offset) offset = size`
/// "truncated/rotated" guard resume the stream from the live frontier. The trade
/// is crash-atomicity: a kill mid-rewrite can leave a duplicated-then-stale tail,
/// which is harmless for an ephemeral render log (deleted on clean exit; resume
/// falls back to `--continue`) and self-heals on the next compaction.
pub fn compact_tail(path: &Path, keep: u64) -> std::io::Result<u64> {
    let len = fs::metadata(path)?.len();
    if len <= keep {
        return Ok(len);
    }
    // Read the trailing `keep` bytes fully into memory before overwriting the
    // front, so the source bytes can't be clobbered mid-move.
    let mut buf = vec![0u8; keep as usize];
    {
        let mut rf = fs::File::open(path)?;
        rf.seek(SeekFrom::Start(len - keep))?;
        rf.read_exact(&mut buf)?;
    }
    // Overwrite from offset 0 with a non-append handle (O_APPEND ignores seeks),
    // then drop everything past the tail.
    let mut wf = fs::OpenOptions::new().write(true).open(path)?;
    wf.seek(SeekFrom::Start(0))?;
    wf.write_all(&buf)?;
    wf.set_len(keep)?;
    wf.sync_all()?;
    Ok(keep)
}

pub fn global_dir() -> Option<PathBuf> {
    std::env::var_os("AGENT_YES_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".agent-yes")))
}

pub fn project_log_dir(cwd: &str) -> Option<PathBuf> {
    Some(Path::new(cwd).join(".agent-yes"))
}

/// Serializes every test that reads OR writes the AGENT_YES_HOME env var.
/// `std::env::set_var` is process-global, so a test that points the home at a
/// tempdir raced any test asserting on the real default and made
/// `test_global_dir_returns_some` fail intermittently in CI. Lives here because
/// log_files is compiled into both the main crate and the standalone `ayrs`
/// binary, so every module that touches the var can share one lock.
#[cfg(test)]
pub static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn ensure_project_gitignore(dir: &Path) -> std::io::Result<()> {
    let path = dir.join(".gitignore");
    if path.exists() {
        return Ok(());
    }
    fs::write(path, "*\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_preserves_alternate_screen_bytes_and_removes_raw() {
        let dir = tempfile::tempdir().unwrap();
        let writer = LogWriter::new(1111, dir.path().to_str().unwrap());
        let bytes = "\x1b[?1049hfirst frame\x1b[2Jlast frame\x1b[?1049l";
        writer.write(bytes);
        let raw = writer.raw_log_path.as_ref().unwrap();
        assert_eq!(log_owner(raw), Some(1111));
        let rendered = writer.finalize("last frame", true).unwrap();
        assert!(!raw.exists());
        let mut decoder =
            flate2::read::GzDecoder::new(fs::File::open(format!("{}.gz", raw.display())).unwrap());
        let mut recovered = String::new();
        decoder.read_to_string(&mut recovered).unwrap();
        assert_eq!(recovered, bytes);
        assert!(fs::read_to_string(rendered).unwrap().contains("last frame"));
    }

    #[test]
    fn repeated_pid_gets_separate_timestamp_logs() {
        let dir = tempfile::tempdir().unwrap();
        let first = LogWriter::new(1111, dir.path().to_str().unwrap());
        let second = LogWriter::new(1111, dir.path().to_str().unwrap());
        assert_ne!(first.raw_log_path, second.raw_log_path);
        let name = first
            .raw_log_path
            .as_ref()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        assert!(regex::Regex::new(r"^\d{8}\.\d{6}\.\d{3}Z\.raw\.log$")
            .unwrap()
            .is_match(name));
        first.write("first");
        second.write("second");
        assert_eq!(
            fs::read_to_string(first.raw_log_path.as_ref().unwrap()).unwrap(),
            "first"
        );
    }

    #[test]
    fn test_global_dir_returns_some() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::env::var_os("AGENT_YES_HOME");
        std::env::remove_var("AGENT_YES_HOME");
        let dir = global_dir();
        if let Some(v) = prev {
            std::env::set_var("AGENT_YES_HOME", v);
        }
        assert!(dir.is_some());
        assert!(dir.unwrap().ends_with(".agent-yes"));
    }

    #[test]
    fn test_project_log_dir_uses_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = project_log_dir(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(log_dir, dir.path().join(".agent-yes"));
    }

    #[test]
    fn test_log_writer_new_and_write() {
        let dir = tempfile::tempdir().unwrap();
        let writer = LogWriter::new(std::process::id(), dir.path().to_str().unwrap());
        assert!(writer.raw_log_path.is_some());
        writer.write("test log line\n");
        // Verify file exists and has content
        let path = writer.raw_log_path.as_ref().unwrap();
        assert!(path.starts_with(dir.path().join(".agent-yes")));
        let content = std::fs::read_to_string(path).unwrap();
        assert!(content.contains("test log line"));
        assert!(dir.path().join(".agent-yes/.gitignore").exists());
    }

    #[test]
    fn test_compact_tail_keeps_trailing_bytes_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.raw.log");
        // 300 KiB of distinct lines; compact to the last 64 KiB.
        let body: Vec<u8> = (0..300u32 * 64)
            .flat_map(|i| format!("{:015}\n", i).into_bytes())
            .collect();
        fs::write(&path, &body).unwrap();
        // Unix-only: `MetadataExt::ino` does not exist on Windows, and importing it
        // unconditionally made the whole test binary fail to COMPILE there — so no
        // cargo test could run on Windows at all. Gate just the inode check; every
        // byte-level assertion below stays live on all platforms.
        #[cfg(unix)]
        let ino_before = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&path).unwrap().ino()
        };
        let keep = 64 * 1024;
        let len = compact_tail(&path, keep).unwrap();
        assert_eq!(len, keep);
        let on_disk = fs::read(&path).unwrap();
        assert_eq!(on_disk.len() as u64, keep);
        // The kept bytes are the file's true tail.
        assert_eq!(&on_disk[..], &body[body.len() - keep as usize..]);
        // Same inode — in-place, so live-tail followers keep their fd valid.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(fs::metadata(&path).unwrap().ino(), ino_before);
        }
    }

    #[test]
    fn test_log_writer_compacts_when_oversized() {
        let dir = tempfile::tempdir().unwrap();
        let writer = LogWriter::new(std::process::id() + 200000, dir.path().to_str().unwrap());
        let path = writer.raw_log_path.clone().unwrap();
        // Write past COMPACT_TRIGGER_BYTES in 1 MiB chunks; the last chunk is a
        // recognizable marker so we can prove the tail survived.
        let chunk = "x".repeat(1024 * 1024);
        let chunks = (COMPACT_TRIGGER_BYTES / (1024 * 1024)) + 4;
        for _ in 0..chunks {
            writer.write(&chunk);
        }
        writer.write("TAIL_MARKER\n");
        let size = fs::metadata(&path).unwrap().len();
        // File was compacted, not left to grow past the trigger.
        assert!(size <= COMPACT_TRIGGER_BYTES, "size {} not capped", size);
        assert!(
            size >= COMPACT_KEEP_BYTES,
            "size {} unexpectedly tiny",
            size
        );
        // Most recent output is retained.
        let mut tail = vec![0u8; 32];
        let mut f = fs::File::open(&path).unwrap();
        f.seek(SeekFrom::End(-32)).unwrap();
        f.read_exact(&mut tail).unwrap();
        assert!(String::from_utf8_lossy(&tail).contains("TAIL_MARKER"));
    }

    #[test]
    fn test_compact_tail_noop_when_small() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("small.raw.log");
        fs::write(&path, b"just a little\n").unwrap();
        let len = compact_tail(&path, 1024).unwrap();
        assert_eq!(len, 14);
        assert_eq!(fs::read(&path).unwrap(), b"just a little\n");
    }

    #[test]
    fn test_log_writer_write_multiple() {
        let dir = tempfile::tempdir().unwrap();
        let writer = LogWriter::new(std::process::id() + 100000, dir.path().to_str().unwrap());
        writer.write("line1\n");
        writer.write("line2\n");
        let path = writer.raw_log_path.as_ref().unwrap();
        let content = std::fs::read_to_string(path).unwrap();
        assert!(content.contains("line1"));
        assert!(content.contains("line2"));
    }
}
