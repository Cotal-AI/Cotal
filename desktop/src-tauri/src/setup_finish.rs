//! Finishes a Windows setup whose last step was ended.
//!
//! By then every new file is in place, and the app that opens is the new one, because its executable is copied last. What is missing is
//! the check of those files and the start of the background service. Setup's own step does both and can run twice, so the app runs it
//! once when it opens. The step refuses files that are not complete: then nothing starts, and the window opens to say what to do.
//!
//! An update keeps the version before until it is over (previous-version.mjs). Where that one is there, it finishes the setup instead,
//! because it is known to run: the app hands over to it, and after a restart of the computer Windows starts it.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use crate::app_activity::ReadJob;
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::CreateMutexW;

/// Less than setup gives the same step (hooks.nsh): run from the app's own `setup` folder it never goes back to the version before.
const LIMIT: Duration = Duration::from_secs(360);
/// As long as setup gives it, because this one can go back.
const RESUME_LIMIT: Duration = Duration::from_secs(960);
const APP: &str = "cotal-desktop.exe";
/// `FOLDER` in previous-version.mjs.
const KEPT: &str = "cotal-previous";
const OPENED: &str = "--setup-finished";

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

fn directory() -> Option<PathBuf> { std::env::current_exe().ok()?.parent().map(Path::to_path_buf) }
fn setup_file(name: &str) -> Option<PathBuf> { Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("CotalSetup").join(name)) }
fn setup_result() -> Option<serde_json::Value> { serde_json::from_slice(&std::fs::read(setup_file("result.json")?).ok()?).ok() }

/// An ordinary start of the app after a setup that was cut off: the version before finishes it and opens the app again. Setup that ended by
/// itself has left its result, and then the app says why and offers to try again.
pub fn hand_over() -> bool {
    if !std::env::args().skip(1).all(|arg| arg == "--background") { return false }
    let Some(install) = directory() else { return false };
    let before = install.join(KEPT).join(APP);
    let cut_off = before.is_file() && setup_file("previous.json").is_some_and(|file| file.is_file())
        && !setup_file("result.json").is_some_and(|file| file.is_file())
        && !crate::setup_state::running() && matches!(crate::setup_state::handover(&install), Ok(Some(_)));
    cut_off && Command::new(before).args(["--finish-setup", "--open"]).args(std::env::args().skip(1)).spawn().is_ok()
}

/// Runs in the version before, from the folder where setup set it aside. `--open` opens the app afterwards, whatever became of the setup.
pub fn resume() {
    let Some(before) = directory() else { return };
    let Some(install) = before.parent().filter(|_| before.ends_with(KEPT)) else { return };
    if let Some(mutex) = SetupMutex::take() {
        if let Ok(Some(handover)) = crate::setup_state::handover(install) {
            if let Some(target) = &handover.target {
                step(&before, "resume", &handover.folder, target, RESUME_LIMIT);
                tell(target);
            }
        }
        drop(mutex);
    }
    let mut rest = std::env::args().skip(2);
    if rest.next().as_deref() != Some("--open") { return }
    // Another run of this step, or a setup, may be at work.
    let end = Instant::now() + RESUME_LIMIT;
    while crate::setup_state::running() && Instant::now() < end { std::thread::sleep(Duration::from_millis(500)); }
    let _ = Command::new(install.join(APP)).arg(OPENED).args(rest).spawn();
}

/// The next window says how this setup ended, as after an update that the app started. A setup that somebody started by hand says so itself,
/// but this one was cut off, and it left no record that a window would read.
fn tell(target: &str) {
    let Some(file) = std::env::var_os("APPDATA").map(|folder| PathBuf::from(folder).join(crate::presence::APP_ID).join("desktop-apply.json")) else { return };
    if file.exists() { return }
    let Some(from) = setup_result().and_then(|result| result["fromVersion"].as_str().map(str::to_string)) else { return };
    let receipt = crate::update_receipt::Receipt { schema: 1, from, target: target.into(), phase: "installing".into(), reopen: false, relaunch_pending: false, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
    let _ = crate::update_receipt::write(&file, &receipt);
}

/// Runs setup's last step in the background if only that is missing, and says whether it does. Call it before anything reads setup's
/// result or starts something from the installed files: from here on the mutex keeps the window from that until the step is over.
pub fn begin(app: &tauri::AppHandle) -> bool {
    let version = app.package_info().version.to_string();
    let Some(directory) = directory() else { return false };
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
    if !step(directory, "finish", folder, version, LIMIT) { return false }
    setup_result().is_some_and(|result| matches!(result["code"].as_u64(), Some(0 | 23))) && matches!(crate::setup_state::handover(directory), Ok(None))
}

/// Runs one step of the helper that lies in `directory` and waits until nothing of it runs any more. False when it couldn't start.
fn step(directory: &Path, mode: &str, folder: &str, version: &str, limit: Duration) -> bool {
    let child = Command::new(directory.join(format!("{}.exe", crate::NODE_SIDECAR)))
        .arg(directory.join("setup").join("service-update.mjs"))
        .args([mode, folder, version])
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
    let end = Instant::now() + limit;
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < end { std::thread::sleep(Duration::from_millis(200)); }
    let _ = job.terminate();
    while !job.empty() { std::thread::sleep(Duration::from_millis(25)); }
    true
}
