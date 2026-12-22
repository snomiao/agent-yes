//! Native Rust workspace usage collector, pacing engine, and `ay usage` CLI.
//!
//! 100% JSON schema compatible with the TypeScript `usageStore.ts` / `usagePace.ts`
//! snapshots, policy files, and runtime pace files, while fixing the CPU/RSS
//! overhead via non-blocking cross-process locking, cached Codex rollout cwd
//! indexing, and incremental byte-offset transcript tailing.

pub mod cli;
pub mod pace;
pub mod store;

pub const PROVIDERS: &[&str] = &["claude", "codex", "gemini"];
pub const ALL_PROVIDERS: &[&str] = &["claude", "codex", "gemini", "agy"];

pub fn is_usage_provider(cli: &str) -> bool {
    PROVIDERS.contains(&cli)
}
