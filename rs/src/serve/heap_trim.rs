//! Hand freed heap back to the kernel (glibc only).
//!
//! glibc gives threads their own malloc arenas (up to eight per core). The
//! daemon's list renders run on whichever pool or scoped thread is free, so
//! the memory a burst of viewers frees is spread over many arenas, and glibc
//! keeps most of it:
//!
//! - After freeing a mapped block, glibc raises its mmap threshold to that
//!   block's size (up to 32 MiB) and its trim threshold to twice that. One
//!   `/api/read` of a 4 MB tail is enough: from then on, buffers up to 4 MB
//!   are carved from the arenas instead of mapped, and an arena only gives
//!   back the free space at its top once it exceeds 8 MB. Setting the
//!   threshold explicitly turns that adjustment off, so big buffers are
//!   mapped and unmapped again, and arena tops are trimmed past 128 KiB, as
//!   at startup.
//! - Free chunks below an arena's top stay resident until `malloc_trim`
//!   releases their pages, which is done here every minute.
//!
//! The renders themselves are small now (see `vterm::render_text`); this only
//! stops what is left from lingering. musl, macOS and Windows return free
//! memory on their own, so there is nothing to do on those targets.

/// How often to trim. Trimming walks every arena's free chunks, which takes
/// well under a millisecond on a heap this size; a minute keeps what a burst
/// leaves behind from lingering without touching the hot path.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const TRIM_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// glibc's default mmap and trim thresholds, pinned so that they no longer
/// rise.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
const THRESHOLD: libc::c_int = 128 * 1024;

/// Pin the mmap threshold and start the periodic trim. Call once from serve
/// startup, inside the runtime.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn spawn() {
    // SAFETY: mallopt only sets glibc's malloc parameters.
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, THRESHOLD);
        libc::mallopt(libc::M_TRIM_THRESHOLD, THRESHOLD);
    }
    tokio::spawn(async {
        let mut tick = tokio::time::interval(TRIM_EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await; // the first tick fires at once; nothing to trim yet
        loop {
            tick.tick().await;
            // SAFETY: malloc_trim only reads and updates glibc's own heap
            // state, under the same locks malloc and free take.
            let _ = tokio::task::spawn_blocking(|| unsafe { libc::malloc_trim(0) }).await;
        }
    });
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn spawn() {}
