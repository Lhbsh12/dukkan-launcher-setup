fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=keys/dukkan-port-release.pub");
    println!("cargo:rerun-if-changed=keys/manifest-signing.pub");
    println!("cargo:rerun-if-env-changed=DUKKAN_SETUP_API_BASE");
    let api_base = std::env::var("DUKKAN_SETUP_API_BASE")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "https://dukkangames.com".to_owned());
    println!("cargo:rustc-env=DUKKAN_SETUP_API_BASE={api_base}");
    tauri_build::build();
}
