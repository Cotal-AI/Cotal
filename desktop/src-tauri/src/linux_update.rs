use crate::{update_receipt::Receipt, updater::UpdateView};
use crate::linux_update_decide::{prompts, request_word, schedule_word, setup_problem, setup_view, RequestError, ReceiptRevision, DNF_UNSUPPORTED};
pub use crate::linux_update_decide::{apply_request, check_result, check_skips, resolve_starts};
use crate::linux_update_decide::{Policy, Schedule};
use crate::linux_update_read::{read_applied, read_policy, read_view};
use crate::linux_update_record::UnitAnswer;
use std::{fs, os::unix::fs::MetadataExt, path::Path, process::{Command, Stdio}, sync::Mutex};

const STATE: &str = "/var/lib/cotal-package-update";
const WORKER: &str = "/usr/lib/Cotal/package-update";

pub fn packaged() -> bool {
    Path::new(WORKER).is_file()
        && fs::read_link("/proc/self/exe").is_ok_and(|p| p == Path::new("/usr/bin/cotal-desktop") || p == Path::new("/usr/bin/cotal-desktop (deleted)"))
}

/// A stopped lock waiter can need several bounded systemd reads, so the snapshot runs on a blocking worker.
pub async fn snapshot(current: &str) -> Result<UpdateView, String> {
    let current = current.to_owned();
    tauri::async_runtime::spawn_blocking(move || snapshot_view(&current)).await.map_err(|error| error.to_string())
}

fn snapshot_view(current: &str) -> UpdateView {
    if !packaged() { return UpdateView::disabled(); }
    let format = fs::read_to_string("/usr/lib/Cotal/package-format").ok();
    if let Some(view) = setup_view(format.as_deref().map(str::trim), |path| Path::new(path).exists(), Path::new(STATE).is_dir(), dnf_status) {
        return view;
    }
    std::thread::scope(|scope| {
        let pause = scope.spawn(install_pause);
        let mut view = read_view(Path::new(STATE), current, packaged, job_running, unit_answer);
        view.install_pause = Some(pause.join().unwrap_or("unknown"));
        view
    })
}

fn install_pause() -> &'static str {
    use std::io::Read;
    // The worker sets PATH and locale itself; inherit no shell startup variables or exported functions.
    let child = Command::new("/usr/bin/timeout").args(["--signal=KILL", "20", "/bin/bash", WORKER, "paused"])
        .env_clear()
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
    let Ok(mut child) = child else { return "unknown"; };
    let mut output = Vec::new();
    let read = child.stdout.take().map(|stdout| stdout.take(9).read_to_end(&mut output));
    let status = child.wait();
    super::linux_update_decide::pause_word(read.is_some_and(|read| read.is_ok()) && status.is_ok_and(|status| status.success()), &output)
}

pub fn receipt_revision() -> ReceiptRevision {
    let metadata = fs::metadata(Path::new(STATE).join("receipt.json")).ok()?;
    Some((metadata.dev(), metadata.ino(), metadata.modified().ok()?))
}

/// One unit's `ActiveState` and `InvocationID`, read together and bounded to two seconds. A failed or timed-out read, or an answer
/// without both properties, is `Failed`.
fn unit_answer(unit: &str) -> UnitAnswer {
    let out = Command::new("/usr/bin/timeout").args(["--signal=KILL", "2", "/usr/bin/systemctl", "--system", "--no-pager", "show",
        "--property=ActiveState", "--property=InvocationID", unit]).stdin(Stdio::null()).stderr(Stdio::null()).output();
    let Ok(out) = out else { return UnitAnswer::Failed };
    if !out.status.success() { return UnitAnswer::Failed; }
    let text = String::from_utf8_lossy(&out.stdout);
    let value = |key: &str| text.lines().find_map(|line| line.strip_prefix(key).and_then(|rest| rest.strip_prefix('=')).map(str::to_owned));
    match (value("ActiveState"), value("InvocationID")) {
        (Some(active_state), Some(invocation_id)) if !active_state.is_empty() => UnitAnswer::Read { active_state, invocation_id },
        _ => UnitAnswer::Failed,
    }
}

/// The legacy receipt's running test, for a receipt left at installing by a worker that keeps no run record.
fn job_running() -> bool {
    Command::new("/usr/bin/systemctl").args(["--system", "--no-pager", "show", "--property=ActiveState", "--value",
        "cotal-package-update@scheduled.service", "cotal-package-update@install.service"])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).lines().any(|line| matches!(line, "active" | "activating"))
        })
}

pub fn applied() -> Result<Option<Receipt>, String> {
    if !packaged() { return Ok(None); }
    read_applied(Path::new(STATE))
}

/// Ask the system updater to start `mode`. A failure is one closed word from `requestWords`, never text.
pub async fn request(mode: &'static str) -> Result<(), String> {
    if !packaged() { return Err(request_word(&RequestError::Unpackaged)); }
    let started = tauri::async_runtime::spawn_blocking(move || {
        if let Some(word) = unsupported_word() { return Err(RequestError::Unsupported(word)); }
        let unit = format!("cotal-package-update@{mode}.service");
        let args: &[&str] = if prompts(mode) { &["--system", "start", unit.as_str()] } else { &["--system", "--no-ask-password", "start", unit.as_str()] };
        match Command::new("/usr/bin/systemctl").args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() {
            Ok(status) if status.success() => Ok(()),
            Ok(_) => Err(RequestError::Exit),
            Err(_) => Err(RequestError::Spawn),
        }
    }).await.unwrap_or(Err(RequestError::Lost));
    started.map_err(|error| request_word(&error))
}

fn unsupported_word() -> Option<&'static str> {
    let format = fs::read_to_string("/usr/lib/Cotal/package-format").ok();
    setup_problem(format.as_deref().map(str::trim), |path| Path::new(path).exists(), Path::new(STATE).is_dir(), dnf_status)
        .map(|(phase, reason)| reason.unwrap_or(phase))
}

/// Share a definitive answer for the process lifetime. Holding the lock through the bounded read keeps concurrent snapshots
/// from spawning two copies. Unknown answers are retried by the next caller.
fn dnf_status() -> Option<i32> {
    static STATUS: Mutex<Option<i32>> = Mutex::new(None);
    let mut cached = STATUS.lock().ok()?;
    if cached.is_some() { return *cached; }
    // TERM gives the worker a chance to remove its scratch directory before a hard timeout.
    let status = Command::new("/usr/bin/timeout").args(["--kill-after=2", "5", "/bin/bash", WORKER, "supported"])
        .env_remove("INVOCATION_ID").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().ok()?.code();
    if matches!(status, Some(0 | DNF_UNSUPPORTED)) { *cached = status; }
    status
}

/// The machine's automatic-install policy, from the root-owned marker only, read as the worker's own gate reads it.
pub fn policy() -> Policy {
    read_policy(Path::new(STATE))
}

/// Change the policy when asked, then read it and the timer's health apart.
pub async fn preference(auto: Option<bool>) -> Result<(Policy, Schedule), String> {
    if let Some(value) = auto { request(if value { "enable" } else { "disable" }).await?; }
    let observed = tauri::async_runtime::spawn_blocking(|| {
        Command::new("/usr/bin/timeout").args(["2", "/usr/bin/systemctl", "--system", "--no-pager", "show",
            "--property=SubState", "--property=Triggers", "cotal-package-update.timer"])
            .stdin(Stdio::null()).stderr(Stdio::null()).output().ok()
            .map(|out| (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned()))
    }).await.ok().flatten();
    Ok((policy(), schedule_word(observed.as_ref().map(|(success, properties)| (*success, properties.as_str())))))
}
