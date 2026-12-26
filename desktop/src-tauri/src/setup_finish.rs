//! Finishes a Windows setup whose last step was ended.
//!
//! By then every new file is in place, and the app that opens is the new one, because its executable is copied last. What is missing is
//! the check of those files and the start of the background service. Setup's own step does both and can run twice, so the app runs it
//! once when it opens. The step refuses files that are not complete: then nothing starts, and the window opens to say what to do.

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::CreateMutexW;

/// As long as setup gives the same step (hooks.nsh).
const LIMIT: Duration = Duration::from_secs(360);

/// The mutex a running setup holds. While the app holds it, an installer says that a setup is running, and so does the window.
struct SetupMutex(HANDLE);
unsafe impl Send for SetupMutex {}
impl Drop for SetupMutex {
    fn drop(&mut self) { unsafe { let _ = CloseHandle(self.0); } }
}
impl SetupMutex {
    /// None while a setup holds it.
    fn take() -> Option<Self> {
        unsafe {
            let mutex = Self(CreateMutexW(None, false, w!("Local\\CotalDesktopSetup")).ok()?);
            (GetLastError() != ERROR_ALREADY_EXISTS).then_some(mutex)
        }
    }
}

/// Runs setup's last step in the background if only that is missing. Call it before anything reads setup's result.
pub fn begin(app: &tauri::AppHandle) {
    let version = app.package_info().version.to_string();
    let Some(directory) = std::env::current_exe().ok().and_then(|executable| executable.parent().map(Path::to_path_buf)) else { return };
    let folder = || match crate::setup_state::handover(&directory) {
        Ok(Some(handover)) if handover.target.as_deref() == Some(version.as_str()) => Some(handover.folder),
        _ => None,
    };
    if folder().is_none() { return }
    let Some(mutex) = SetupMutex::take() else { return };
    // Read it again: a setup may have finished between the two.
    let Some(folder) = folder() else { return };
    let app = app.clone();
    std::thread::spawn(move || {
        let finished = run(&directory, &folder, &version);
        drop(mutex);
        if finished { return }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::app::show(&handle));
    });
}

fn run(directory: &Path, folder: &str, version: &str) -> bool {
    let child = Command::new(directory.join(format!("{}.exe", crate::NODE_SIDECAR)))
        .arg(directory.join("setup").join("service-update.mjs"))
        .args(["finish", folder, version])
        .env_clear()
        .envs(std::env::vars_os().filter(|(key, _)| key.to_str().is_some_and(crate::daemon_env_key)))
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return false };
    crate::app::bridge_job::adopt(child.id());
    let end = Instant::now() + LIMIT;
    loop {
        match child.try_wait() {
            // 23: the service was started and has not answered yet.
            Ok(Some(status)) => return matches!(status.code(), Some(0 | 23)),
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(200)),
            _ => { let _ = child.kill(); let _ = child.wait(); return false }
        }
    }
}
