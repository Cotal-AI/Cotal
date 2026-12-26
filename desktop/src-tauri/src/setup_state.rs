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

/// The setup mutex as the update result reader needs it: held while a setup runs, absent once none does,
/// and unknown when the check could not tell. Only "not found" proves absence; any other failure to open
/// it says nothing, so it is never read as the end of a setup.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetupMutex { Held, Absent, Unknown }

/// How an `OpenMutexW` outcome reads: `None` is a handle (held), `Some(code)` the Win32 error it gave.
/// ERROR_FILE_NOT_FOUND (2) is the only error that means no setup holds the mutex.
pub fn mutex_from_open(error: Option<u32>) -> SetupMutex {
    match error {
        None => SetupMutex::Held,
        Some(2) => SetupMutex::Absent,
        Some(_) => SetupMutex::Unknown,
    }
}

/// The setup mutex now, without creating it. Outside Windows no setup takes it, so it is absent.
#[cfg(feature = "desktop")]
pub fn mutex_state() -> SetupMutex {
    #[cfg(not(windows))]
    { SetupMutex::Absent }
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
        match unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, w!("Local\\CotalDesktopSetup")) } {
            Ok(handle) => { unsafe { let _ = CloseHandle(handle); } mutex_from_open(None) }
            // A Win32 error arrives as HRESULT_FROM_WIN32 (0x8007xxxx); any other HRESULT names no Win32 code.
            Err(error) => {
                let hresult = error.code().0 as u32;
                mutex_from_open(Some(if hresult & 0xFFFF_0000 == 0x8007_0000 { hresult & 0xFFFF } else { u32::MAX }))
            }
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

/// Whether a release is an update for this app. A setup that ended before it was finished left the background service off, and the
/// signed installer of the version it was putting in place is what finishes it, so until then the app's own version counts as one too.
pub fn offers(current: &semver::Version, release: &semver::Version, unfinished: bool) -> bool {
    release > current || unfinished && release == current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn its_own_version_is_an_update_only_until_the_setup_is_finished() {
        let version = |text: &str| semver::Version::parse(text).unwrap();
        let offered = |release: &str, unfinished: bool| offers(&version("0.234.0"), &version(release), unfinished);
        assert_eq!(["0.233.0", "0.234.0", "0.235.0"].map(|release| offered(release, true)), [false, true, true]);
        assert_eq!(["0.233.0", "0.234.0", "0.235.0"].map(|release| offered(release, false)), [false, false, true]);
    }

    #[test]
    fn only_not_found_is_absent_and_every_other_open_error_is_unknown() {
        assert_eq!(mutex_from_open(None), SetupMutex::Held);
        assert_eq!(mutex_from_open(Some(2)), SetupMutex::Absent);
        // Access denied, invalid name, and anything else: the check could not tell.
        for code in [5, 123, 6, 0, 1] { assert_eq!(mutex_from_open(Some(code)), SetupMutex::Unknown, "code {code}"); }
    }
}
