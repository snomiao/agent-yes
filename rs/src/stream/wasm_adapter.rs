//! Sandboxed, fuel-metered WebAssembly (`wasmi`) runtime for dynamic stream adapters.
//!
//! Precompiled `.wasm` adapters let users add or override NDJSON parsers and
//! stdin encoders for any agent CLI without recompiling `agent-yes` or bundling
//! a JavaScript engine.
//!
//! ## Discovery order (highest priority first)
//! 1. `$AGENT_YES_ADAPTERS_DIR` (if set; path-list separated by `:` on Unix / `;` on Windows)
//! 2. `<cwd>/.agent-yes/adapters/*.wasm` (project-local)
//! 3. `$AGENT_YES_HOME/adapters/*.wasm` or `~/.agent-yes/adapters/*.wasm` (user-global)
//!
//! ## ABI v1 (`ay_abi_version() -> 1`)
//! Required exports:
//! - `memory` (linear memory)
//! - `ay_abi_version() -> i32` (must return `1`)
//! - `ay_alloc(len: i32) -> i32`
//! - `ay_parse_line(ptr: i32, len: i32) -> i64` (packed `(out_ptr << 32) | out_len` UTF-8 JSON `AyEvent[]`)
//!
//! Optional exports:
//! - `ay_dealloc(ptr: i32, len: i32)`
//! - `ay_name() -> i64` (packed `(ptr, len)` UTF-8 adapter display name)
//! - `ay_detect(cli_ptr: i32, cli_len: i32, line_ptr: i32, line_len: i32) -> i32` (`0` = no match, `1..=100` = score)
//! - `ay_encode_user(ptr: i32, len: i32) -> i64` (input `{"id","text"}`, output wire string)
//! - `ay_encode_interrupt() -> i64` (output wire string)
//! - `ay_encode_answer(ptr: i32, len: i32) -> i64` (input `{"reqId","choice"}`, output wire string)

use super::types::AyEvent;
use anyhow::{anyhow, bail, Context, Result};
use serde_json::json;
use std::path::{Path, PathBuf};
use wasmi::{Config, Engine, Instance, Linker, Memory, Module, Store, TypedFunc};

pub const ABI_VERSION: i32 = 1;
/// Maximum WebAssembly instructions ("fuel") permitted per adapter call.
const DEFAULT_CALL_FUEL: u64 = 5_000_000;
const MAX_PARSE_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ENCODE_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_WASM_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// A live, per-session sandboxed WebAssembly stream adapter instance.
pub struct WasmAdapter {
    name: String,
    store: Store<()>,
    memory: Memory,
    alloc: TypedFunc<i32, i32>,
    dealloc: Option<TypedFunc<(i32, i32), ()>>,
    detect_fn: Option<TypedFunc<(i32, i32, i32, i32), i32>>,
    parse_line_fn: TypedFunc<(i32, i32), i64>,
    encode_user_fn: Option<TypedFunc<(i32, i32), i64>>,
    encode_interrupt_fn: Option<TypedFunc<(), i64>>,
    encode_answer_fn: Option<TypedFunc<(i32, i32), i64>>,
    fuel_per_call: u64,
}

impl std::fmt::Debug for WasmAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WasmAdapter")
            .field("name", &self.name)
            .field("fuel_per_call", &self.fuel_per_call)
            .finish()
    }
}

impl WasmAdapter {
    /// Compile and instantiate a `.wasm` stream adapter from bytes.
    pub fn from_bytes(fallback_name: impl Into<String>, wasm_bytes: &[u8]) -> Result<Self> {
        let mut config = Config::default();
        config.consume_fuel(true);
        let engine = Engine::new(&config);
        let module = Module::new(&engine, wasm_bytes)
            .context("failed to compile Wasm stream adapter module")?;
        let mut store = Store::new(&engine, ());
        store
            .set_fuel(DEFAULT_CALL_FUEL)
            .map_err(|e| anyhow!("failed to set wasmi fuel: {e}"))?;

        // Pure-compute sandbox: zero host imports (no fs, no net, no env, no WASI).
        let linker = <Linker<()>>::new(&engine);
        let instance: Instance = linker
            .instantiate_and_start(&mut store, &module)
            .context("failed to instantiate Wasm stream adapter (host imports are disallowed)")?;

        let memory = instance
            .get_memory(&store, "memory")
            .ok_or_else(|| anyhow!("Wasm adapter missing required `memory` export"))?;

        let abi_fn = instance
            .get_typed_func::<(), i32>(&store, "ay_abi_version")
            .context("Wasm adapter missing required `ay_abi_version() -> i32` export")?;
        let abi = abi_fn
            .call(&mut store, ())
            .map_err(|e| anyhow!("ay_abi_version trapped: {e}"))?;
        if abi != ABI_VERSION {
            bail!("unsupported Wasm adapter ABI version {abi} (expected {ABI_VERSION})");
        }

        let alloc = instance
            .get_typed_func::<i32, i32>(&store, "ay_alloc")
            .context("Wasm adapter missing required `ay_alloc(i32) -> i32` export")?;
        let dealloc = instance
            .get_typed_func::<(i32, i32), ()>(&store, "ay_dealloc")
            .ok();
        let detect_fn = instance
            .get_typed_func::<(i32, i32, i32, i32), i32>(&store, "ay_detect")
            .ok();
        let parse_line_fn = instance
            .get_typed_func::<(i32, i32), i64>(&store, "ay_parse_line")
            .context("Wasm adapter missing required `ay_parse_line(i32, i32) -> i64` export")?;
        let encode_user_fn = instance
            .get_typed_func::<(i32, i32), i64>(&store, "ay_encode_user")
            .ok();
        let encode_interrupt_fn = instance
            .get_typed_func::<(), i64>(&store, "ay_encode_interrupt")
            .ok();
        let encode_answer_fn = instance
            .get_typed_func::<(i32, i32), i64>(&store, "ay_encode_answer")
            .ok();

        let name_fn = instance.get_typed_func::<(), i64>(&store, "ay_name").ok();

        let mut adapter = Self {
            name: fallback_name.into(),
            store,
            memory,
            alloc,
            dealloc,
            detect_fn,
            parse_line_fn,
            encode_user_fn,
            encode_interrupt_fn,
            encode_answer_fn,
            fuel_per_call: DEFAULT_CALL_FUEL,
        };

        if let Some(nf) = name_fn {
            let _ = adapter.store.set_fuel(adapter.fuel_per_call);
            if let Ok(packed) = nf.call(&mut adapter.store, ()) {
                if let Ok(Some(s)) = adapter.read_packed_string(packed, 256) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        adapter.name = trimmed.to_string();
                    }
                }
            }
        }

        Ok(adapter)
    }

    /// Load a `.wasm` file from disk (size-capped at 16 MiB).
    pub fn from_file(path: &Path) -> Result<Self> {
        let meta = std::fs::metadata(path)
            .with_context(|| format!("cannot stat adapter {}", path.display()))?;
        if meta.len() > MAX_WASM_FILE_BYTES {
            bail!(
                "adapter {} exceeds {} MiB limit",
                path.display(),
                MAX_WASM_FILE_BYTES / (1024 * 1024)
            );
        }
        let bytes = std::fs::read(path)
            .with_context(|| format!("cannot read adapter {}", path.display()))?;
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("wasm-adapter")
            .to_string();
        Self::from_bytes(stem, &bytes)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn set_fuel_per_call(&mut self, fuel: u64) {
        self.fuel_per_call = fuel;
    }

    /// Probe all discovered `.wasm` adapters in priority order and instantiate
    /// the highest-scoring match for `(cli, first_line)`.
    pub fn probe_for_session(cli: &str, first_line: &str, cwd: Option<&str>) -> Option<Self> {
        let files = discover_adapter_files(cwd);
        if files.is_empty() {
            return None;
        }
        let mut best: Option<(i32, Self)> = None;
        for path in files {
            let Ok(mut adapter) = Self::from_file(&path) else {
                continue;
            };
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let score = adapter.detect(cli, first_line, stem);
            if score > 0 {
                let replace = match &best {
                    None => true,
                    Some((prev_score, _)) => score > *prev_score,
                };
                if replace {
                    best = Some((score, adapter));
                }
            }
        }
        best.map(|(_, a)| a)
    }

    /// Ask the adapter whether it handles `(cli, first_line)`. Returns `0` for no
    /// match or `1..=100` for match priority.
    pub fn detect(&mut self, cli: &str, first_line: &str, file_stem: &str) -> i32 {
        let Some(detect_fn) = self.detect_fn else {
            return if !cli.is_empty() && file_stem.eq_ignore_ascii_case(cli) {
                50
            } else {
                0
            };
        };
        if self.store.set_fuel(self.fuel_per_call).is_err() {
            return 0;
        }
        let Ok((cli_ptr, cli_len)) = self.write_guest_bytes(cli.as_bytes()) else {
            return 0;
        };
        let Ok((line_ptr, line_len)) = self.write_guest_bytes(first_line.as_bytes()) else {
            self.free_guest(cli_ptr, cli_len);
            return 0;
        };
        let score = detect_fn
            .call(&mut self.store, (cli_ptr, cli_len, line_ptr, line_len))
            .unwrap_or(0);
        self.free_guest(line_ptr, line_len);
        self.free_guest(cli_ptr, cli_len);
        score.clamp(0, 100)
    }

    /// Parse one NDJSON line through the sandboxed Wasm adapter.
    pub fn parse_line(&mut self, line: &str) -> Result<Vec<AyEvent>> {
        self.store
            .set_fuel(self.fuel_per_call)
            .map_err(|e| anyhow!("fuel error: {e}"))?;
        let (ptr, len) = self.write_guest_bytes(line.as_bytes())?;
        let packed = self
            .parse_line_fn
            .call(&mut self.store, (ptr, len))
            .map_err(|e| anyhow!("Wasm adapter `{}` trapped in ay_parse_line: {e}", self.name));
        self.free_guest(ptr, len);
        let packed = packed?;
        let Some(json_str) = self.read_packed_string(packed, MAX_PARSE_OUTPUT_BYTES)? else {
            return Ok(Vec::new());
        };
        if json_str.trim().is_empty() {
            return Ok(Vec::new());
        }
        let events: Vec<AyEvent> = serde_json::from_str(&json_str).with_context(|| {
            format!(
                "Wasm adapter `{}` returned invalid AyEvent[] JSON",
                self.name
            )
        })?;
        Ok(events)
    }

    /// Encode a user message via `ay_encode_user`, if exported.
    pub fn encode_user(&mut self, id: &str, text: &str) -> Option<String> {
        let func = self.encode_user_fn?;
        self.store.set_fuel(self.fuel_per_call).ok()?;
        let payload = json!({ "id": id, "text": text }).to_string();
        let (ptr, len) = self.write_guest_bytes(payload.as_bytes()).ok()?;
        let packed = func.call(&mut self.store, (ptr, len)).ok();
        self.free_guest(ptr, len);
        self.read_packed_string(packed?, MAX_ENCODE_OUTPUT_BYTES)
            .ok()?
    }

    /// Encode an interrupt signal via `ay_encode_interrupt`, if exported.
    pub fn encode_interrupt(&mut self) -> Option<String> {
        let func = self.encode_interrupt_fn?;
        self.store.set_fuel(self.fuel_per_call).ok()?;
        let packed = func.call(&mut self.store, ()).ok()?;
        self.read_packed_string(packed, MAX_ENCODE_OUTPUT_BYTES)
            .ok()?
    }

    /// Encode a permission/question answer via `ay_encode_answer`, if exported.
    pub fn encode_answer(&mut self, req_id: &str, choice: &str) -> Option<String> {
        let func = self.encode_answer_fn?;
        self.store.set_fuel(self.fuel_per_call).ok()?;
        let payload = json!({ "reqId": req_id, "choice": choice }).to_string();
        let (ptr, len) = self.write_guest_bytes(payload.as_bytes()).ok()?;
        let packed = func.call(&mut self.store, (ptr, len)).ok();
        self.free_guest(ptr, len);
        self.read_packed_string(packed?, MAX_ENCODE_OUTPUT_BYTES)
            .ok()?
    }

    fn write_guest_bytes(&mut self, data: &[u8]) -> Result<(i32, i32)> {
        let len = i32::try_from(data.len()).context("input exceeds i32 length")?;
        if len == 0 {
            return Ok((0, 0));
        }
        let ptr = self
            .alloc
            .call(&mut self.store, len)
            .map_err(|e| anyhow!("ay_alloc trapped: {e}"))?;
        if ptr <= 0 {
            bail!("ay_alloc returned invalid pointer {ptr}");
        }
        let start = ptr as usize;
        let end = start
            .checked_add(data.len())
            .ok_or_else(|| anyhow!("guest pointer overflow"))?;
        let mem = self.memory.data_mut(&mut self.store);
        if end > mem.len() {
            bail!(
                "ay_alloc range {start}..{end} out of linear memory bounds ({})",
                mem.len()
            );
        }
        mem[start..end].copy_from_slice(data);
        Ok((ptr, len))
    }

    fn read_packed_string(&mut self, packed: i64, max_len: usize) -> Result<Option<String>> {
        if packed == 0 {
            return Ok(None);
        }
        let raw = packed as u64;
        let out_ptr = (raw >> 32) as u32 as usize;
        let out_len = (raw & 0xffff_ffff) as u32 as usize;
        if out_len == 0 {
            return Ok(None);
        }
        if out_len > max_len {
            bail!(
                "Wasm adapter `{}` output {out_len} exceeds cap {max_len}",
                self.name
            );
        }
        let end = out_ptr
            .checked_add(out_len)
            .ok_or_else(|| anyhow!("guest output pointer overflow"))?;
        let mem = self.memory.data(&self.store);
        if end > mem.len() {
            bail!(
                "Wasm adapter `{}` output range {out_ptr}..{end} out of bounds ({})",
                self.name,
                mem.len()
            );
        }
        let s = std::str::from_utf8(&mem[out_ptr..end])
            .context("Wasm adapter returned non-UTF-8 output")?
            .to_string();
        self.free_guest(out_ptr as i32, out_len as i32);
        Ok(Some(s))
    }

    fn free_guest(&mut self, ptr: i32, len: i32) {
        if ptr > 0 && len > 0 {
            if let Some(dealloc) = self.dealloc {
                let _ = self.store.set_fuel(self.fuel_per_call);
                let _ = dealloc.call(&mut self.store, (ptr, len));
            }
        }
    }
}

/// Discover `.wasm` adapter files in deterministic priority order:
/// 1. `AGENT_YES_ADAPTERS_DIR` (if set)
/// 2. `<cwd>/.agent-yes/adapters/`
/// 3. `$AGENT_YES_HOME/adapters/` (or `~/.agent-yes/adapters/`)
pub fn discover_adapter_files(cwd: Option<&str>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(env_dirs) = std::env::var("AGENT_YES_ADAPTERS_DIR") {
        for p in std::env::split_paths(&env_dirs) {
            if !p.as_os_str().is_empty() {
                dirs.push(p);
            }
        }
    }
    if let Some(c) = cwd {
        dirs.push(Path::new(c).join(".agent-yes").join("adapters"));
    }
    if let Some(home) = crate::log_files::global_dir() {
        dirs.push(home.join("adapters"));
    }

    let mut files = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut dir_files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("wasm"))
            .collect();
        dir_files.sort();
        files.extend(dir_files);
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal WAT adapter that matches any line containing `"vendor":"acme"`,
    /// emits a `text` AyEvent, and encodes user messages as `{"say":...}\n`.
    fn sample_wat_adapter() -> Vec<u8> {
        let wat_src = r#"
(module
  (memory (export "memory") 1)
  (global $bump (mut i32) (i32.const 1024))

  ;; Static output strings placed in data segments
  (data (i32.const 16) "acme-wasm")
  (data (i32.const 64) "[{\"type\":\"text\",\"text\":\"from-wasm-adapter\"}]")
  (data (i32.const 192) "{\"cmd\":\"user\"}\n")
  (data (i32.const 256) "{\"cmd\":\"stop\"}\n")
  (data (i32.const 320) "{\"cmd\":\"allow\"}\n")

  (func (export "ay_abi_version") (result i32)
    i32.const 1)

  (func (export "ay_name") (result i64)
    ;; ptr=16, len=9
    (i64.or (i64.shl (i64.const 16) (i64.const 32)) (i64.const 9)))

  (func (export "ay_alloc") (param $len i32) (result i32)
    (local $p i32)
    (local.set $p (global.get $bump))
    (global.set $bump (i32.add (local.get $p) (local.get $len)))
    (local.get $p))

  (func (export "ay_detect") (param $cp i32) (param $cl i32) (param $lp i32) (param $ll i32) (result i32)
    ;; Match when first byte of line is '{' (0x7b) and len > 10
    (if (result i32)
      (i32.and
        (i32.gt_s (local.get $ll) (i32.const 10))
        (i32.eq (i32.load8_u (local.get $lp)) (i32.const 123)))
      (then (i32.const 80))
      (else (i32.const 0))))

  (func (export "ay_parse_line") (param $p i32) (param $l i32) (result i64)
    ;; ptr=64, len=44
    (i64.or (i64.shl (i64.const 64) (i64.const 32)) (i64.const 44)))

  (func (export "ay_encode_user") (param $p i32) (param $l i32) (result i64)
    ;; ptr=192, len=15
    (i64.or (i64.shl (i64.const 192) (i64.const 32)) (i64.const 15)))

  (func (export "ay_encode_interrupt") (result i64)
    ;; ptr=256, len=15
    (i64.or (i64.shl (i64.const 256) (i64.const 32)) (i64.const 15)))

  (func (export "ay_encode_answer") (param $p i32) (param $l i32) (result i64)
    ;; ptr=320, len=16
    (i64.or (i64.shl (i64.const 320) (i64.const 32)) (i64.const 16)))
)
"#;
        wat::parse_str(wat_src).expect("valid WAT")
    }

    #[test]
    fn loads_detects_parses_and_encodes_with_wasmi() {
        let wasm = sample_wat_adapter();
        let mut adapter = WasmAdapter::from_bytes("fallback", &wasm).unwrap();
        assert_eq!(adapter.name(), "acme-wasm");
        assert_eq!(
            adapter.detect("custom", r#"{"vendor":"acme","msg":"hi"}"#, "acme"),
            80
        );
        assert_eq!(adapter.detect("custom", "plain", "acme"), 0);

        let evs = adapter.parse_line(r#"{"vendor":"acme"}"#).unwrap();
        assert_eq!(
            evs,
            vec![AyEvent::Text {
                text: "from-wasm-adapter".into(),
                partial: None,
            }]
        );
        assert_eq!(
            adapter.encode_user("id-1", "hi").as_deref(),
            Some("{\"cmd\":\"user\"}\n")
        );
        assert_eq!(
            adapter.encode_interrupt().as_deref(),
            Some("{\"cmd\":\"stop\"}\n")
        );
        assert_eq!(
            adapter.encode_answer("req-1", "allow").as_deref(),
            Some("{\"cmd\":\"allow\"}\n")
        );
    }

    #[test]
    fn fuel_limit_stops_infinite_loop_adapter_cleanly() {
        let wat_src = r#"
(module
  (memory (export "memory") 1)
  (func (export "ay_abi_version") (result i32) i32.const 1)
  (func (export "ay_alloc") (param i32) (result i32) i32.const 64)
  (func (export "ay_parse_line") (param i32) (param i32) (result i64)
    (loop $inf (br $inf))
    i64.const 0)
)
"#;
        let wasm = wat::parse_str(wat_src).unwrap();
        let mut adapter = WasmAdapter::from_bytes("loop", &wasm).unwrap();
        adapter.set_fuel_per_call(1_000);
        let err = adapter.parse_line("{}").unwrap_err();
        assert!(
            err.to_string().contains("trapped"),
            "expected fuel trap error, got: {err}"
        );
    }

    #[test]
    fn rejects_wrong_abi_version_and_oob_pointers() {
        let bad_abi = wat::parse_str(
            r#"(module
                (memory (export "memory") 1)
                (func (export "ay_abi_version") (result i32) i32.const 99)
                (func (export "ay_alloc") (param i32) (result i32) i32.const 64)
                (func (export "ay_parse_line") (param i32) (param i32) (result i64) i64.const 0)
            )"#,
        )
        .unwrap();
        assert!(WasmAdapter::from_bytes("bad", &bad_abi).is_err());

        let oob = wat::parse_str(
            r#"(module
                (memory (export "memory") 1)
                (func (export "ay_abi_version") (result i32) i32.const 1)
                (func (export "ay_alloc") (param i32) (result i32) i32.const 64)
                (func (export "ay_parse_line") (param i32) (param i32) (result i64)
                  ;; ptr=65500, len=100 -> past 65536-byte single page
                  (i64.or (i64.shl (i64.const 65500) (i64.const 32)) (i64.const 100)))
            )"#,
        )
        .unwrap();
        let mut adapter = WasmAdapter::from_bytes("oob", &oob).unwrap();
        assert!(adapter.parse_line("{}").is_err());
    }
}
