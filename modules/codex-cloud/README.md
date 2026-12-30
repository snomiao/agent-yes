# Codex Cloud command

The Rust runner compiles [the command](../../rs/src/codex_cloud.rs) directly.
The library in this directory exports the same implementation for testing
a local override through the v1 module loader. Normal use requires no build.

Run these checks from the repository root on macOS or dynamically linked Linux
with dependencies installed, Bun, Rust and Python 3 available.

```sh
bun run build
cargo build --locked --manifest-path rs/Cargo.toml --bin agent-yes
cargo build --locked --manifest-path modules/codex-cloud/Cargo.toml
python3 -IB modules/codex-cloud/check.py
```

The check uses a temporary home, synthetic accounts and a fake Codex CLI.
It exercises the built-in command, profile selection, native overrides,
rollback, disable and offline restore. Set `AY_BIN` to the absolute path of
an installed manager to exercise its command entry point.
