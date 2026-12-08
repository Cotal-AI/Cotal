use std::path::Path;

/// Whether a Cotal setup is running now for this user. Setup creates the named mutex
/// `Local\CotalDesktopSetup` at its start and keeps its handle until it exits (hooks.nsh, created unowned),
/// so the mutex exists exactly while a setup runs. Opening it never creates it. A window opened while setup
/// runs sees the handover open too, but that is an update in progress, not an interrupted one.
/// The `windows` crate comes with the `desktop` feature, and only desktop code calls this.
#[cfg(feature = "desktop")]
pub fn running() -> bool {
    #[cfg(not(windows))]
    { false }
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
        match unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, w!("Local\\CotalDesktopSetup")) } {
            Ok(handle) => { unsafe { let _ = CloseHandle(handle); } true }
            Err(_) => false,
        }
    }
}

pub fn interrupted(install: &Path) -> Result<bool, String> {
    #[cfg(not(windows))]
    { let _ = install; Ok(false) }
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA").ok_or("The Windows application data directory is unavailable.")?;
        let file = std::path::PathBuf::from(local).join("CotalSetup/service-update.json");
        let bytes = match std::fs::read(file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err("Setup handover could not be read. Run the installer again.".into()),
        };
        if bytes.len() > 8192 { return Err("Setup handover is oversized. Run the installer again.".into()); }
        let state: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "Setup handover is invalid. Run the installer again.")?;
        let path = state["installPath"].as_str().ok_or("Setup handover has no installation path.")?;
        if state["schema"] != 1 { return Err("Setup handover version is unsupported. Run the installer again.".into()); }
        let installed = std::fs::canonicalize(install).map_err(|_| "Setup installation folder could not be identified. Run the installer again.")?;
        let recorded = std::fs::canonicalize(path).map_err(|_| "Setup handover installation folder could not be identified. Run the installer again.")?;
        Ok(recorded.to_string_lossy().eq_ignore_ascii_case(&installed.to_string_lossy()) && state["phase"] != "ready")
    }
}
