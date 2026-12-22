//! Rust-first NDJSON / JSON-stream subsystem.
//!
//! Covers:
//! - Universal pre-spawn protocol detection + runtime first-line NDJSON auto-sniffing (`detect`)
//! - Schema-fingerprinted NDJSON normalizer for Claude, Codex, OpenCode, Pi, Gemini, and generic agents (`parser`)
//! - Plain and ANSI transcript rendering (`transcript`)
//! - Live stream state & cost derivation from `<base>.events.jsonl` (`state`)
//! - Inline scrollback + bottom input bar human TUI (`tui`)
//! - Pipe-backed Rust stream runner with FIFO IPC (`runner`)
//! - Receipt-confirmed stream `ay send` / interrupt / permission answer (`send`)

pub mod detect;
pub mod parser;
pub mod pty_bridge;
pub mod runner;
pub mod send;
pub mod state;
pub mod transcript;
pub mod tui;
pub mod types;
pub mod wasm_adapter;
