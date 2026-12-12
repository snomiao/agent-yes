//! Logging configuration module

use tracing_subscriber::{fmt, prelude::*, EnvFilter};

/// Initialize logging with optional verbose mode
pub fn init(verbose: bool) {
    let filter = if verbose || std::env::var("VERBOSE").is_ok() {
        "debug"
    } else {
        "info"
    };

    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(filter));

    tracing_subscriber::registry()
        // stderr, not the default stdout: stdout carries the child's raw TUI
        // byte stream, and log lines interleaved into it corrupt the screen.
        .with(fmt::layer().with_target(false).with_writer(std::io::stderr))
        .with(env_filter)
        .init();
}
