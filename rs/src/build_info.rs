//! What `--version` says after the package version: that this is the Rust
//! build, and whether it is a debug or a release one. The TypeScript CLI's
//! `ay --version` says `ts` instead, and what runs the agents it starts.
//! Shared by the `agent-yes` and `ayrs` binaries.

/// The build profile, `debug` or `release`, so a debug build is never taken for
/// a release one.
#[cfg(debug_assertions)]
pub const BUILD: &str = "debug";
#[cfg(not(debug_assertions))]
pub const BUILD: &str = "release";

/// `<version> rust (<build>)`. clap prints it after the command's name:
/// `agent-yes 1.320.0 rust (release)`, `ayrs 1.320.0 rust (debug)`.
#[cfg(debug_assertions)]
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), " rust (debug)");
#[cfg(not(debug_assertions))]
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), " rust (release)");
