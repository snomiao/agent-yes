# Precompiled WebAssembly (`wasmi`) Stream Adapters

`agent-yes` embeds the pure-Rust [`wasmi`](https://github.com/wasmi-labs/wasmi)
interpreter so you can extend NDJSON stream parsing and interactive stdin
encoding for **any** agent CLI dynamically — without recompiling `agent-yes` or
shipping a JavaScript engine.

Adapters can be authored in any language that compiles to core WebAssembly
(Rust `wasm32-unknown-unknown`, AssemblyScript, TinyGo, C/Zig, or compiled JS/TS)
and dropped into an adapters folder as a `.wasm` file.

---

## Discovery Order

On the first NDJSON line of a stream session (both `--stream` pipe launches and
first-line auto-sniffed PTY sessions), `agent-yes` scans for `*.wasm` files in:

1. `$AGENT_YES_ADAPTERS_DIR` (optional; path-list separated by `:` on Unix / `;` on Windows)
2. `<cwd>/.agent-yes/adapters/*.wasm` (project-local)
3. `$AGENT_YES_HOME/adapters/*.wasm` or `~/.agent-yes/adapters/*.wasm` (user-global)

Each `.wasm` module is asked `ay_detect(cli, first_line) -> score (0..=100)`.
The highest non-zero score wins for that session. If no `.wasm` adapter matches
(or no `.wasm` files exist), `agent-yes` uses its built-in Rust adapters
(Claude, Codex, OpenCode, Pi, Gemini) and generic NDJSON normalizer.

---

## Sandbox & Safety Guarantees

- **Zero host imports**: adapters run as pure-compute WebAssembly modules with
  no filesystem, network, environment, or WASI syscalls.
- **Fuel-metered execution**: every call (`ay_detect`, `ay_parse_line`,
  `ay_encode_*`) is bounded by `wasmi` fuel (`5,000,000` instructions). An
  infinite loop traps cleanly and emits a non-fatal `AyEvent::Error` instead of
  freezing the session.
- **Memory bounds & output caps**: linear memory slices are bounds-checked and
  output is capped (4 MiB per `ay_parse_line`, 1 MiB per `ay_encode_*`).
- **Stateful per session**: each matched session instantiates its own `.wasm`
  instance, so adapters can keep turn counters, pending permission maps, or
  cumulative cost in guest memory.

---

## ABI v1 Specification

Packed string return values use `i64`:
`((out_ptr as u64) << 32) | (out_len as u64)`. Returning `0` means "empty / no
output / fall back".

### Required Exports

| Export | Signature | Description |
| --- | --- | --- |
| `memory` | `Memory` | Guest linear memory |
| `ay_abi_version` | `() -> i32` | Must return `1` |
| `ay_alloc` | `(len: i32) -> i32` | Allocate `len` bytes in guest memory |
| `ay_parse_line` | `(ptr: i32, len: i32) -> i64` | Input: UTF-8 NDJSON line. Output: UTF-8 JSON `AyEvent[]` |

### Optional Exports

| Export | Signature | Description |
| --- | --- | --- |
| `ay_dealloc` | `(ptr: i32, len: i32)` | Free host-written or guest-returned buffers |
| `ay_name` | `() -> i64` | Display name for the adapter (defaults to filename stem) |
| `ay_detect` | `(cli_ptr, cli_len, line_ptr, line_len) -> i32` | Match priority `0` (no match) or `1..=100`. If omitted, matches when filename stem equals `cli`. |
| `ay_encode_user` | `(ptr: i32, len: i32) -> i64` | Input: `{"id":"...","text":"..."}`. Output: native stdin wire string |
| `ay_encode_interrupt` | `() -> i64` | Output: native stdin interrupt wire string |
| `ay_encode_answer` | `(ptr: i32, len: i32) -> i64` | Input: `{"reqId":"...","choice":"..."}`. Output: native stdin response wire string |

---

## Building the Example Adapter

See [`examples/wasm-adapter/`](../examples/wasm-adapter/):

```sh
rustup target add wasm32-unknown-unknown
cargo build --manifest-path examples/wasm-adapter/Cargo.toml \
  --target wasm32-unknown-unknown --release

mkdir -p ~/.agent-yes/adapters
cp examples/wasm-adapter/target/wasm32-unknown-unknown/release/ay_wasm_adapter_example.wasm \
  ~/.agent-yes/adapters/acme.wasm
```

Now any agent emitting `{"acme_event":"say","body":"hello"}` is automatically
detected, parsed by `acme.wasm`, rendered in the inline TUI & WebUI, and driven
with `ay_encode_user` / `ay_encode_interrupt`.
