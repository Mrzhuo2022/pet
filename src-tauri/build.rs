fn main() {
    // Tauri's Windows resource compiler embeds this file in the executable.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}
