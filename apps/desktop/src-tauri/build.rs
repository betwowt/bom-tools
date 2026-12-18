fn main() {
    println!("cargo:rerun-if-changed=../../backend/lcsc-review-server.exe");
    println!("cargo:rerun-if-changed=../picker-bar.js");
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["open_lcsc_browser"]),
        ),
    )
    .expect("failed to run tauri-build");
}
