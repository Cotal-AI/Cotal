//! Finishes a Windows setup whose last step was ended.
//!
//! By then every new file is in place, and the app that opens is the new one, because its executable is copied last. What is missing is
//! the check of those files and the start of the background service. Setup's own step does both and can run twice, so the app runs it
//! once when it opens. The step refuses files that are not complete: then nothing starts, and the window opens to say what to do.

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use crate::app_activity::ReadJob;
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

/// Runs setup's last step in the background if only that is missing, and says whether it does. Call it before anything reads setup's
/// result or starts something from the installed files: from here on the mutex keeps the window from that until the step is over.
pub fn begin(app: &tauri::AppHandle) -> bool {
    let version = app.package_info().version.to_string();
    let Some(directory) = std::env::current_exe().ok().and_then(|executable| executable.parent().map(Path::to_path_buf)) else { return false };
    let folder = || match crate::setup_state::handover(&directory) {
        Ok(Some(handover)) if handover.target.as_deref() == Some(version.as_str()) => Some(handover.folder),
        _ => None,
    };
    if folder().is_none() { return false }
    let Some(mutex) = SetupMutex::take() else { return false };
    // Read it again: a setup may have finished between the two.
    let Some(folder) = folder() else { return false };
    let app = app.clone();
    std::thread::spawn(move || {
        let finished = run(&directory, &folder, &version);
        drop(mutex);
        if finished { return }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::app::show(&handle));
    });
    true
}

/// True when setup is over: the step wrote that the service is back, or only slow to start, and the handover is gone. Its exit code doesn't
/// tell, because what ends a program can give it a 0. A refusal writes its result too.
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
    // The step starts Windows PowerShell, so both are in one job, which ends with the app. The caller gives the mutex back afterwards, so
    // neither may still run then. The service is no part of it, because Task Scheduler starts it.
    let Some(job) = crate::app::bridge_job::installer(child.id()) else { let _ = child.kill(); let _ = child.wait(); return false };
    let end = Instant::now() + LIMIT;
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < end { std::thread::sleep(Duration::from_millis(200)); }
    let _ = job.terminate();
    while !job.empty() { std::thread::sleep(Duration::from_millis(25)); }
    let result = std::env::var_os("LOCALAPPDATA").and_then(|local| std::fs::read(Path::new(&local).join("CotalSetup").join("result.json")).ok());
    let result = result.and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    result.is_some_and(|result| matches!(result["code"].as_u64(), Some(0 | 23))) && matches!(crate::setup_state::handover(directory), Ok(None))
}
