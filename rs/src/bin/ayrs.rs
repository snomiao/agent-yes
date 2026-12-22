//! `ayrs` — standalone pure-Rust ay-serve daemon.
//!
//! Thin shim over `agent_yes::serve::cli::run_ayrs_main` so `ayrs` continues
//! to work unchanged.

fn main() -> anyhow::Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    agent_yes::serve::cli::run_ayrs_main()
}
