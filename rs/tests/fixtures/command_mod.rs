//! A tiny cdylib for the CLI tests. No Cargo dependencies.
#![cfg(not(missing))]
use std::{
    ffi::{c_char, c_int, CStr},
    io::{self, Read, Write},
    panic,
};

/// # Safety
/// The caller provides argc valid C strings and a final null pointer, all
/// borrowed for this call. No pointers escape and no panic crosses the ABI.
#[no_mangle]
pub unsafe extern "C" fn ay_mod_main_v1(argc: c_int, argv: *const *const c_char) -> c_int {
    panic::catch_unwind(|| {
        let args = unsafe { std::slice::from_raw_parts(argv, argc as usize + 1) };
        assert!(args.last().unwrap().is_null());
        let mut out = io::stdout().lock();
        write!(out, "{}", env!("REVISION")).unwrap();
        for ptr in &args[..argc as usize] {
            let bytes = unsafe { CStr::from_ptr(*ptr) }.to_bytes();
            write!(out, "|{}:", bytes.len()).unwrap();
            out.write_all(bytes).unwrap();
        }
        writeln!(out).unwrap();
        out.flush().unwrap();
        if argc == 2 {
            match unsafe { CStr::from_ptr(args[1]) }.to_bytes() {
                b"wait" => {
                    std::fs::write("started", std::process::id().to_string()).unwrap();
                    let mut b = [0];
                    io::stdin().read_exact(&mut b).unwrap();
                    writeln!(out, "{}", env!("REVISION")).unwrap();
                    out.flush().unwrap();
                }
                b"exit" => return 23,
                b"callback" => {
                    let result = std::process::Command::new(std::env::current_exe().unwrap())
                        .args(["fleet", "--help"])
                        .output()
                        .unwrap();
                    assert!(result.status.success());
                    assert!(String::from_utf8_lossy(&result.stdout).contains("ay fleet"));
                }
                _ => {}
            }
        }
        0
    })
    .unwrap_or(99)
}
