//! Claude Code uses CLAUDE_CONFIG_DIR for both its config and credential namespace.
use super::{link, Provider};
use anyhow::Result;
use std::path::Path;

pub const PROVIDER: Provider = Provider {
    name: "claude",
    variable: "CLAUDE_CONFIG_DIR",
    conflicts: &[
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN_FD",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "ANTHROPIC_BASE_URL",
    ],
    login: &["auth", "login"],
    status: &["auth", "status"],
    setup,
};

fn setup(home: &Path, profile: &Path) -> Result<()> {
    link(
        &home.join(".claude"),
        profile,
        &["projects"],
        &["history.jsonl"],
    )
}
