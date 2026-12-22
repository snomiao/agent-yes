//! Zero-dependency example precompiled WebAssembly (`wasmi`) stream adapter
//! implementing `agent-yes` Wasm Adapter ABI v1.
//!
//! Build:
//! ```sh
//! rustup target add wasm32-unknown-unknown
//! cargo build --manifest-path examples/wasm-adapter/Cargo.toml \
//!   --target wasm32-unknown-unknown --release
//! mkdir -p ~/.agent-yes/adapters
//! cp examples/wasm-adapter/target/wasm32-unknown-unknown/release/ay_wasm_adapter_example.wasm \
//!   ~/.agent-yes/adapters/acme.wasm
//! ```

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

const ALIGN: usize = 8;

#[no_mangle]
pub extern "C" fn ay_abi_version() -> i32 {
    1
}

#[no_mangle]
pub extern "C" fn ay_alloc(len: i32) -> i32 {
    if len <= 0 {
        return 0;
    }
    let Ok(layout) = Layout::from_size_align(len as usize, ALIGN) else {
        return 0;
    };
    // SAFETY: `len > 0` and `ALIGN` is a valid non-zero power of two.
    let ptr = unsafe { alloc(layout) };
    ptr as i32
}

#[no_mangle]
pub extern "C" fn ay_dealloc(ptr: i32, len: i32) {
    if ptr <= 0 || len <= 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len as usize, ALIGN) {
        // SAFETY: pointer and layout match the allocation made by `ay_alloc`.
        unsafe { dealloc(ptr as *mut u8, layout) };
    }
}

fn pack_string(s: &str) -> i64 {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return 0;
    }
    let ptr = ay_alloc(bytes.len() as i32);
    if ptr <= 0 {
        return 0;
    }
    // SAFETY: `ptr` points to freshly allocated linear memory of `bytes.len()` bytes.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
    }
    (((ptr as u32) as u64) << 32 | (bytes.len() as u32) as u64) as i64
}

fn read_str<'a>(ptr: i32, len: i32) -> &'a str {
    if ptr <= 0 || len <= 0 {
        return "";
    }
    // SAFETY: host writes valid UTF-8 into guest memory allocated via `ay_alloc`.
    let bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len as usize) };
    std::str::from_utf8(bytes).unwrap_or("")
}

#[no_mangle]
pub extern "C" fn ay_name() -> i64 {
    pack_string("acme-example")
}

/// Match any NDJSON stream whose first line contains `"acme_event"`.
#[no_mangle]
pub extern "C" fn ay_detect(_cli_ptr: i32, _cli_len: i32, line_ptr: i32, line_len: i32) -> i32 {
    let line = read_str(line_ptr, line_len);
    if line.contains("\"acme_event\"") {
        85
    } else {
        0
    }
}

/// Minimal string field extractor (`"key":"value"`) to keep the example zero-dependency.
fn extract_json_str<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\":\"");
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

#[no_mangle]
pub extern "C" fn ay_parse_line(ptr: i32, len: i32) -> i64 {
    let line = read_str(ptr, len);
    let kind = extract_json_str(line, "acme_event").unwrap_or("");
    let json = match kind {
        "hello" => {
            let sid = escape_json(extract_json_str(line, "id").unwrap_or("acme-1"));
            format!(r#"[{{"type":"session","sessionId":"{sid}","model":"acme-v1"}}]"#)
        }
        "say" => {
            let body = escape_json(extract_json_str(line, "body").unwrap_or(""));
            format!(r#"[{{"type":"text","text":"{body}"}}]"#)
        }
        "done" => r#"[{"type":"turn_end","turn":1,"stopReason":"done"}]"#.to_string(),
        _ => return 0,
    };
    pack_string(&json)
}

#[no_mangle]
pub extern "C" fn ay_encode_user(ptr: i32, len: i32) -> i64 {
    let input = read_str(ptr, len);
    let text = escape_json(extract_json_str(input, "text").unwrap_or(""));
    pack_string(&format!(
        "{{\"acme_cmd\":\"prompt\",\"body\":\"{text}\"}}\n"
    ))
}

#[no_mangle]
pub extern "C" fn ay_encode_interrupt() -> i64 {
    pack_string("{\"acme_cmd\":\"cancel\"}\n")
}
