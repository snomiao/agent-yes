//! `ayrs` — thin transitional wrapper around [`agent_yes::serve::cli`].
//!
//! `agent-yes` (`ay serve ...`) now embeds the exact same Rust serve entry
//! point natively. This standalone binary is kept as a transitional alias so
//! existing `ayrs serve ...` invocations and installed service units continue
//! to work unchanged.

fn main() -> anyhow::Result<()> {
    agent_yes::serve::cli::run_ayrs_main()
}
