//! Shared library crate for `agent-yes` and `ayrs` binaries.
//!
//! Exposes core process-registry, IPC, log, terminal, configuration, identity,
//! reaper, usage, whoami, and serve modules without duplicate compilation.

pub mod agent_permissions;
pub mod build_info;
pub mod cli_control;
pub mod cli_read;
pub mod config_loader;
pub mod fifo;
pub mod git_look;
pub mod hot_upgrade;
pub mod identity;
pub mod live_output;
pub mod log_files;
pub mod own_env;
pub mod pid_store;
pub mod reaper;
pub mod running_lock;
pub mod serve;
pub mod stream;
pub mod supported_clis;
pub mod terminal;
pub mod usage;
pub mod utils;
pub mod vterm;
pub mod whoami;
pub mod workdir_sampler;
