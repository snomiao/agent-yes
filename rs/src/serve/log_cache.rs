//! Keyed caches for values the list derives from files that keep changing
//! (an agent's raw log, its repo), with idle eviction.
//!
//! Each entry remembers the file version it was computed from, so a lookup
//! hits only while that version is current: for a log, its `(size, mtime)`.
//! Entries the daemon has not read for `IDLE` are dropped. Keys are per agent
//! (a log path, a cwd), and agents come and go for as long as the daemon
//! runs; without eviction every agent ever listed kept its entries until the
//! daemon restarted.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long an entry may go unread before a sweep drops it. Any list that
/// still shows the agent reads it every few seconds, so only entries of
/// agents nobody lists any more get this old.
const IDLE: Duration = Duration::from_secs(10 * 60);

/// Least time between two sweeps of the same cache.
const SWEEP_EVERY: Duration = Duration::from_secs(60);

/// File version an entry was computed from, e.g. a log's `(size, mtime_ms)`.
/// Use `(0, 0)` for values that do not track a file version.
pub type Version = (u64, i64);

struct Entry<V> {
    version: Version,
    value: V,
    used: Instant,
}

struct Inner<V> {
    map: HashMap<String, Entry<V>>,
    swept: Instant,
}

pub struct LogCache<V> {
    inner: Mutex<Option<Inner<V>>>,
}

impl<V: Clone> Default for LogCache<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V: Clone> LogCache<V> {
    pub const fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Inner<V>) -> R) -> Option<R> {
        let mut guard = self.inner.lock().ok()?;
        let inner = guard.get_or_insert_with(|| Inner {
            map: HashMap::new(),
            swept: Instant::now(),
        });
        Some(f(inner))
    }

    /// The value stored for `key`, if it was computed from `version`.
    pub fn get(&self, key: &str, version: Version) -> Option<V> {
        self.with(|inner| {
            let e = inner.map.get_mut(key)?;
            if e.version != version {
                return None;
            }
            e.used = Instant::now();
            Some(e.value.clone())
        })
        .flatten()
    }

    /// The value stored for `key`, whatever version it was computed from.
    pub fn get_any(&self, key: &str) -> Option<V> {
        self.with(|inner| {
            let e = inner.map.get_mut(key)?;
            e.used = Instant::now();
            Some(e.value.clone())
        })
        .flatten()
    }

    pub fn put(&self, key: &str, version: Version, value: V) {
        self.put_at(key, version, value, Instant::now());
    }

    fn put_at(&self, key: &str, version: Version, value: V, now: Instant) {
        self.with(|inner| {
            if now.saturating_duration_since(inner.swept) >= SWEEP_EVERY {
                inner.swept = now;
                inner
                    .map
                    .retain(|_, e| now.saturating_duration_since(e.used) < IDLE);
            }
            inner.map.insert(
                key.to_string(),
                Entry {
                    version,
                    value,
                    used: now,
                },
            );
        });
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.with(|inner| inner.map.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hits_only_the_version_it_was_computed_from() {
        let c: LogCache<u32> = LogCache::new();
        assert_eq!(c.get("/repo/alpha/.agent-yes/1111.raw.log", (10, 1)), None);
        c.put("/repo/alpha/.agent-yes/1111.raw.log", (10, 1), 7);
        assert_eq!(
            c.get("/repo/alpha/.agent-yes/1111.raw.log", (10, 1)),
            Some(7)
        );
        assert_eq!(c.get("/repo/alpha/.agent-yes/1111.raw.log", (11, 1)), None);
        assert_eq!(c.get("/repo/alpha/.agent-yes/1111.raw.log", (10, 2)), None);
        assert_eq!(c.get_any("/repo/alpha/.agent-yes/1111.raw.log"), Some(7));
        assert_eq!(c.get_any("/repo/beta/.agent-yes/2222.raw.log"), None);
    }

    #[test]
    fn idle_entries_are_dropped_and_read_ones_kept() {
        let c: LogCache<u32> = LogCache::new();
        let t0 = Instant::now();
        c.put_at("old", (1, 1), 1, t0);
        c.put_at("read", (1, 1), 2, t0);
        // Nothing is swept before SWEEP_EVERY has passed.
        c.put_at("new", (1, 1), 3, t0 + Duration::from_secs(1));
        assert_eq!(c.len(), 3);
        // "read" is read shortly before the sweep; "old" never is.
        let later = t0 + IDLE + SWEEP_EVERY;
        c.with(|inner| inner.map.get_mut("read").unwrap().used = later);
        c.put_at("newest", (1, 1), 4, later);
        assert_eq!(c.get_any("old"), None);
        assert_eq!(c.get_any("new"), None);
        assert_eq!(c.get_any("read"), Some(2));
        assert_eq!(c.get_any("newest"), Some(4));
    }
}
