use crate::{update_receipt::{self, Receipt}, updater::UpdateView};
use crate::linux_update_decide::{decide, policy_word, prompts, request_word, schedule_word, setup_reason, support_word, RequestError, ReceiptRevision, StatRead};
pub use crate::linux_update_decide::{apply_request, check_result, check_skips};
use crate::linux_update_decide::{Policy, Schedule};
use std::io::ErrorKind;
use std::{fs, os::unix::fs::MetadataExt, path::Path, process::{Command, Stdio}};

const STATE: &str = "/var/lib/cotal-package-update";

pub fn packaged() -> bool {
    Path::new("/usr/lib/Cotal/package-update").is_file()
        && fs::read_link("/proc/self/exe").is_ok_and(|p| p == Path::new("/usr/bin/cotal-desktop") || p == Path::new("/usr/bin/cotal-desktop (deleted)"))
}

fn unsupported_reason() -> Option<&'static str> {
    let format = fs::read_to_string("/usr/lib/Cotal/package-format").ok();
    setup_reason(format.as_deref().map(str::trim), |path| Path::new(path).exists(), Path::new(STATE).is_dir())
}

pub fn snapshot(current: &str) -> Result<UpdateView, String> {
    let mut view = UpdateView::disabled();
    if !packaged() { return Ok(view); }
    view.reason = None;
    if let Some(reason) = unsupported_reason() {
        view.phase = "unsupported";
        view.reason = Some(reason.into());
        return Ok(view);
    }
    view.phase = "idle";
    view.policy = Some(policy().word());
    let receipt = match receipt() {
        Ok(Some(receipt)) => receipt,
        Ok(None) => return Ok(view),
        Err(_) => {
            view.phase = "failed";
            view.reason = Some("Cotal couldn't read the automatic update result.".into());
            return Ok(view);
        }
    };
    let checked_at = fs::metadata(format!("{STATE}/receipt.json")).and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    let mut view = decide(current, receipt, job_running);
    view.checked_at = checked_at;
    Ok(view)
}

pub fn receipt_revision() -> ReceiptRevision {
    let metadata = fs::metadata(Path::new(STATE).join("receipt.json")).ok()?;
    Some((metadata.dev(), metadata.ino(), metadata.modified().ok()?))
}

fn job_running() -> bool {
    Command::new("/usr/bin/systemctl").args(["--system", "--no-pager", "show", "--property=ActiveState", "--value",
        "cotal-package-update@scheduled.service", "cotal-package-update@install.service"])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).lines().any(|line| matches!(line, "active" | "activating"))
        })
}

pub fn receipt() -> Result<Option<Receipt>, String> {
    if !packaged() { return Ok(None); }
    update_receipt::read(Path::new(STATE).join("receipt.json").as_path())
}

pub fn applied() -> Result<Option<Receipt>, String> {
    if !packaged() { return Ok(None); }
    update_receipt::read(Path::new(STATE).join("applied.json").as_path())
}

/// Ask the system updater to start `mode`. A failure is one closed word from `requestWords`, never text.
pub async fn request(mode: &'static str) -> Result<(), String> {
    if !packaged() { return Err(request_word(&RequestError::Unpackaged)); }
    if let Some(word) = unsupported_word() { return Err(request_word(&RequestError::Unsupported(word))); }
    let started = tauri::async_runtime::spawn_blocking(move || {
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
    support_word(format.as_deref().map(str::trim), |path| Path::new(path).exists())
        .or_else(|| (!Path::new(STATE).is_dir()).then_some("setup-incomplete"))
}

fn stat(path: &Path, want_dir: bool) -> StatRead {
    match fs::symlink_metadata(path) {
        Ok(meta) if !want_dir || meta.is_dir() => StatRead::Present,
        Ok(_) => StatRead::NotDirectory,
        Err(error) if error.kind() == ErrorKind::NotFound => StatRead::Missing,
        Err(_) => StatRead::Error,
    }
}

/// The machine's automatic-install policy, from the root-owned marker only, read as the worker's own gate reads it.
pub fn policy() -> Policy {
    let state = Path::new(STATE);
    policy_word(stat(state, true), stat(&state.join("automatic-off"), false))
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
