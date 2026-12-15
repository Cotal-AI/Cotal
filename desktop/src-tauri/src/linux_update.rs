use crate::{update_receipt::{self, Receipt}, updater::UpdateView};
use crate::linux_update_decide::{decide, setup_reason, timer_state, ReceiptRevision, UNSUPPORTED};
pub use crate::linux_update_decide::{apply_action, check_result, check_skips, install_mode, ApplyAction};
use crate::linux_update_decide::prompts;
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

pub async fn request(mode: &'static str) -> Result<(), String> {
    if !packaged() { return Err(UNSUPPORTED.into()); }
    if let Some(reason) = unsupported_reason() { return Err(reason.into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let unit = format!("cotal-package-update@{mode}.service");
        let args: &[&str] = if prompts(mode) { &["--system", "start", unit.as_str()] } else { &["--system", "--no-ask-password", "start", unit.as_str()] };
        Command::new("/usr/bin/systemctl").args(args)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status()
            .map_err(|_| "Cotal couldn't reach the system updater. Check again.".to_string())
            .and_then(|status| if status.success() { Ok(()) } else { Err("The system updater couldn't complete this request. Check again.".into()) })
    }).await.map_err(|_| "The system updater did not answer. Check again.".to_string())?
}

/// Whether automatic installs are on, read as the worker's own gate reads it: the machine's `automatic-off` file.
pub fn automatic_installs() -> bool { !Path::new(STATE).join("automatic-off").exists() }

pub async fn preference(auto: Option<bool>) -> Result<bool, String> {
    if let Some(value) = auto { request(if value { "enable" } else { "disable" }).await?; }
    if !Path::new(STATE).is_dir() || Path::new(STATE).join("automatic-off").exists() { return Ok(false); }
    let observed = tauri::async_runtime::spawn_blocking(|| {
        Command::new("/usr/bin/timeout").args(["2", "/usr/bin/systemctl", "--system", "--no-pager", "show",
            "--property=SubState", "--property=Triggers", "cotal-package-update.timer"])
            .stdin(Stdio::null()).stderr(Stdio::null()).output().ok()
            .map(|out| (out.status.success(), String::from_utf8_lossy(&out.stdout).into_owned()))
    }).await.ok().flatten();
    Ok(timer_state(observed.as_ref().map(|(success, properties)| (*success, properties.as_str()))))
}
