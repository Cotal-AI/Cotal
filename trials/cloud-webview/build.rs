fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/capture.m");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=AppKit");
        cc::Build::new().file("src/capture.m").flag("-fobjc-arc").compile("capture");
    }
    tauri_build::build();
}
