//! Antigravity resolves local credentials and its conversation store relative to HOME.
use super::{link, Provider};
use anyhow::Result;
use std::path::Path;

pub const PROVIDER: Provider = Provider {
    name: "agy",
    variable: "HOME",
    conflicts: &[
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "AGY_ADC_AUTH",
        "ANTIGRAVITY_APP_DATA_DIR",
        "ANTIGRAVITY_CONFIG_REL_DIR",
    ],
    login: &["login"],
    status: &["login", "--status"],
    setup,
};

fn setup(home: &Path, profile: &Path) -> Result<()> {
    anyhow::ensure!(
        cfg!(unix),
        "Antigravity profiles require a Unix home directory"
    );
    let data = ".gemini/antigravity-cli";
    link(
        &home.join(data),
        &profile.join(data),
        &["conversations", "brain", "annotations", "media_cas"],
        &["conversation_summaries.db", "history.jsonl"],
    )
}
