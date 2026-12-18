use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=AOT_DECISION_LIB_DIR");
    println!("cargo:rerun-if-env-changed=AOT_DECISION_LIB_NAME");

    let lib_dir = env::var("AOT_DECISION_LIB_DIR").unwrap_or_else(|_| {
        panic!(
            "AOT_DECISION_LIB_DIR must point to the directory produced by              `aot-llm compile --lib static --sidecar --name decision`"
        )
    });
    let lib_name = env::var("AOT_DECISION_LIB_NAME").unwrap_or_else(|_| "decision".to_string());
    let dir_path = PathBuf::from(&lib_dir);
    println!("cargo:rustc-link-search=native={}", dir_path.display());
    println!("cargo:rustc-link-lib=static={lib_name}");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=m");
    }
}
