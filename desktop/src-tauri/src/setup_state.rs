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

/// What setup writes down before it stops the background service, and removes once the service is back.
#[derive(Debug, PartialEq, Eq)]
pub struct Handover {
    /// The installation's folder, as setup names it.
    pub folder: String,
    /// Every new file is in place and was checked. Only the service may still have to start.
    pub ready: bool,
    /// The version that setup installs.
    pub target: Option<String>,
}

pub fn read_handover(bytes: &[u8]) -> Result<Handover, String> {
    if bytes.len() > 8192 { return Err("Setup handover is oversized. Run the installer again.".into()); }
    let state: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| "Setup handover is invalid. Run the installer again.")?;
    let folder = state["installPath"].as_str().ok_or("Setup handover has no installation path.")?.to_string();
    if state["schema"] != 1 { return Err("Setup handover version is unsupported. Run the installer again.".into()); }
    Ok(Handover { folder, ready: state["phase"] == "ready", target: state["targetVersion"].as_str().map(str::to_string) })
}

/// The handover of the installation in this folder. None where setup finished, or where another installation's setup did not.
#[cfg(not(windows))]
pub fn handover(_install: &Path) -> Result<Option<Handover>, String> { Ok(None) }
#[cfg(windows)]
pub fn handover(install: &Path) -> Result<Option<Handover>, String> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or("The Windows application data directory is unavailable.")?;
    let file = std::path::PathBuf::from(local).join("CotalSetup/service-update.json");
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Setup handover could not be read. Run the installer again.".into()),
    };
    let handover = read_handover(&bytes)?;
    let installed = std::fs::canonicalize(install).map_err(|_| "Setup installation folder could not be identified. Run the installer again.")?;
    let recorded = std::fs::canonicalize(&handover.folder).map_err(|_| "Setup handover installation folder could not be identified. Run the installer again.")?;
    Ok(recorded.to_string_lossy().eq_ignore_ascii_case(&installed.to_string_lossy()).then_some(handover))
}

pub fn interrupted(install: &Path) -> Result<bool, String> { Ok(handover(install)?.is_some_and(|handover| !handover.ready)) }

/// The version that setup took back because its background service didn't come up on this computer (`leaveOut` in previous-version.mjs).
pub fn read_left_out(bytes: &[u8]) -> Option<String> {
    let record: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    if record["schema"] != 1 { return None; }
    record["version"].as_str().map(str::to_string)
}
#[cfg(windows)]
fn left_out_file() -> Option<std::path::PathBuf> { Some(std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("CotalSetup/left-out.json")) }
/// The version that the app doesn't install by itself any more. Only a Windows setup can take one back.
#[cfg(windows)]
pub fn left_out() -> Option<String> { read_left_out(&std::fs::read(left_out_file()?).ok()?) }
#[cfg(not(windows))]
pub fn left_out() -> Option<String> { None }
/// The person chose to install it all the same. If this fails, setup refuses that version and says how to install it.
#[cfg(windows)]
pub fn stop_leaving_out() { if let Some(file) = left_out_file() { let _ = std::fs::remove_file(file); } }

/// Why the window may start nothing from the installed files now, as the code of its refusal. While a setup or its last step runs, that
/// holds for files that an earlier run had checked too, because they are being checked again.
pub fn closed(running: bool, handover: Result<Option<Handover>, String>) -> Option<&'static str> {
    let ready = match handover { Ok(None) => return None, Ok(Some(handover)) => handover.ready, Err(_) => false };
    if running { Some("SETUP_RUNNING") } else if ready { None } else { Some("SETUP_INTERRUPTED") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_not_found_is_absent_and_every_other_open_error_is_unknown() {
        assert_eq!(mutex_from_open(None), SetupMutex::Held);
        assert_eq!(mutex_from_open(Some(2)), SetupMutex::Absent);
        // Access denied, invalid name, and anything else: the check could not tell.
        for code in [5, 123, 6, 0, 1] { assert_eq!(mutex_from_open(Some(code)), SetupMutex::Unknown, "code {code}"); }
    }

    #[test]
    fn nothing_starts_from_the_files_while_a_setup_runs_or_after_one_that_did_not_check_them() {
        let handover = |ready| Ok(Some(Handover { folder: r"C:\Cotal".into(), ready, target: None }));
        for running in [false, true] { assert_eq!(closed(running, Ok(None)), None, "no setup of this installation is open"); }
        assert_eq!(closed(true, handover(true)), Some("SETUP_RUNNING"), "checked by an earlier run, and checked again now");
        assert_eq!(closed(true, handover(false)), Some("SETUP_RUNNING"));
        assert_eq!(closed(true, Err("unreadable".into())), Some("SETUP_RUNNING"));
        assert_eq!(closed(false, handover(true)), None, "only the service may still have to start");
        assert_eq!(closed(false, handover(false)), Some("SETUP_INTERRUPTED"));
        assert_eq!(closed(false, Err("unreadable".into())), Some("SETUP_INTERRUPTED"));
    }

    #[test]
    fn a_version_is_left_out_only_where_the_record_says_which() {
        assert_eq!(read_left_out(br#"{"schema":1,"version":"1.2.3","from":"1.2.2","at":"2026-12-29T00:00:00.000Z"}"#).as_deref(), Some("1.2.3"));
        for damaged in [r#"{"schema":1,"vers"#, r#"{"schema":2,"version":"1.2.3"}"#, r#"{"schema":1}"#, r#"{"schema":1,"version":5}"#, "null", ""] {
            assert_eq!(read_left_out(damaged.as_bytes()), None, "{damaged}");
        }
    }

    #[test]
    fn a_handover_says_which_folder_and_version_setup_was_at() {
        let handover = |phase: &str| read_handover(format!(r#"{{"schema":1,"installPath":"C:\\Cotal","targetVersion":"1.2.3","phase":"{phase}"}}"#).as_bytes());
        for (phase, ready) in [("preparing", false), ("copying", false), ("ready", true), ("another", false)] {
            assert_eq!(handover(phase), Ok(Handover { folder: r"C:\Cotal".into(), ready, target: Some("1.2.3".into()) }), "{phase}");
        }
        for damaged in [r#"{"schema":1,"installPa"#, r#"{"schema":2,"installPath":"C:\\Cotal","phase":"ready"}"#, r#"{"schema":1,"phase":"ready"}"#, "null", ""] {
            assert!(read_handover(damaged.as_bytes()).is_err(), "{damaged}");
        }
    }
}
