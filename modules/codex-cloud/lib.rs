//! Optional local library build of the bundled Codex Cloud command.
#[path = "../../rs/src/codex_cloud.rs"]
mod codex_cloud;
#[allow(dead_code)]
#[path = "../../rs/src/own_env.rs"]
mod own_env;
use std::{
    ffi::{c_char, c_int, CStr, OsStr},
    os::unix::ffi::OsStrExt,
};

/// # Safety
/// The ay v1 loader supplies argc NUL-terminated strings, including argv[0].
#[no_mangle]
pub unsafe extern "C" fn ay_mod_main_v1(argc: c_int, argv: *const *const c_char) -> c_int {
    if argc < 1 || argv.is_null() {
        return 2;
    }
    std::panic::catch_unwind(|| {
        let args = unsafe { std::slice::from_raw_parts(argv, argc as usize) };
        let words: Vec<_> = args
            .iter()
            .skip(1)
            .map(|p| OsStr::from_bytes(unsafe { CStr::from_ptr(*p) }.to_bytes()))
            .collect();
        match codex_cloud::run(&words) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("ay codex-cloud: {e}");
                2
            }
        }
    })
    .unwrap_or(1)
}
