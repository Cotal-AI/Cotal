//! How this Linux install was packaged (#11267), so Check now's download button names the right file.
//! Each package carries its own marker, written at build time: the deb installs
//! `/usr/lib/Cotal/package-format` containing `deb`, the rpm the same path containing `rpm`
//! (tauri.linux.conf.json). Nothing asks dpkg or rpm at run time.

/// The marker's file name inside the app's resource directory (`/usr/lib/Cotal`).
pub const MARKER: &str = "package-format";

/// A Linux package format the release publishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Package { Deb, Rpm }

impl Package {
    pub fn name(self) -> &'static str { match self { Package::Deb => "deb", Package::Rpm => "rpm" } }
}

/// The format a marker names. Anything else (missing, empty, another word, extra text) names none, and
/// the window then offers the release page instead of a guessed file.
pub fn package_marker(contents: &str) -> Option<Package> {
    match contents.trim_end_matches(['\n', '\r']) { "deb" => Some(Package::Deb), "rpm" => Some(Package::Rpm), _ => None }
}

/// The format this copy was installed as, from its bundled marker. None off Linux, for a copy run from
/// a build folder, or for an AppImage.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn linux_package_format(app: tauri::AppHandle) -> Option<&'static str> {
    use tauri::Manager;
    if !cfg!(target_os = "linux") { return None; }
    let marker = app.path().resource_dir().ok()?.join(MARKER);
    // The marker is three bytes; anything far larger is not one.
    let metadata = std::fs::metadata(&marker).ok()?;
    if !metadata.is_file() || metadata.len() > 64 { return None; }
    package_marker(&std::fs::read_to_string(marker).ok()?).map(Package::name)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_marker_names_the_format_or_none() {
        assert_eq!(package_marker("deb\n"), Some(Package::Deb));
        assert_eq!(package_marker("rpm"), Some(Package::Rpm));
        for other in ["", "\n", "DEB", "deb rpm", " deb", "appimage", "deb\n\nx"] { assert_eq!(package_marker(other), None, "{other:?}"); }
        assert_eq!(Package::Deb.name(), "deb");
        assert_eq!(Package::Rpm.name(), "rpm");
    }
    #[test]
    fn each_package_carries_its_own_marker() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let config: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(root.join("tauri.linux.conf.json")).unwrap()).unwrap();
        for format in ["deb", "rpm"] {
            let source = config["bundle"]["linux"][format]["files"][format!("/usr/lib/Cotal/{MARKER}")].as_str().unwrap_or_else(|| panic!("{format} has no marker"));
            let contents = std::fs::read_to_string(root.join(source)).unwrap();
            assert_eq!(package_marker(&contents).map(Package::name), Some(format), "the {format} marker names {format}");
        }
    }
}
