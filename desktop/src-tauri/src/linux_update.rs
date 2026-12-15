use crate::{update_receipt::{self, Receipt}, updater::UpdateView};
use std::{fs, os::unix::fs::MetadataExt, path::Path, process::{Command, Stdio}, time::SystemTime};

const STATE: &str = "/var/lib/cotal-package-update";
const UNSUPPORTED: &str = "Automatic updates aren't available on this Linux system.";

pub fn packaged() -> bool {
    Path::new("/usr/lib/Cotal/package-update").is_file()
        && fs::read_link("/proc/self/exe").is_ok_and(|p| p == Path::new("/usr/bin/cotal-desktop") || p == Path::new("/usr/bin/cotal-desktop (deleted)"))
}

fn unsupported_reason() -> Option<&'static str> {
    let format = fs::read_to_string("/usr/lib/Cotal/package-format").ok();
    setup_reason(format.as_deref().map(str::trim), |path| Path::new(path).exists(), Path::new(STATE).is_dir())
}

fn setup_reason(format: Option<&str>, exists: impl Fn(&str) -> bool, state_dir: bool) -> Option<&'static str> {
    support_reason(format, exists).or_else(|| {
        (!state_dir).then_some("Automatic updates aren't available because Cotal's updater setup is incomplete. Use the installer to set it up again.")
    })
}

fn support_reason(format: Option<&str>, exists: impl Fn(&str) -> bool) -> Option<&'static str> {
    if exists("/run/ostree-booted") { return Some("Automatic updates aren't available on this image-based Linux system."); }
    if !exists("/run/systemd/system") || !exists("/usr/bin/systemctl") { return Some("Automatic updates need systemd on this Linux system."); }
    if !exists("/usr/lib/polkit-1/polkitd") && !exists("/usr/libexec/polkitd") {
        return Some("Automatic updates need the system authorization service on this Linux system.");
    }
    match format {
        Some("deb") if !exists("/usr/bin/apt-get") => Some("Automatic updates need APT on this Linux system."),
        Some("rpm") if !exists("/usr/bin/dnf") => Some("Automatic updates need DNF on this Linux system."),
        Some("deb" | "rpm") => None,
        _ => Some("Automatic updates aren't available because Cotal couldn't identify its Linux package format."),
    }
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

/// What the worker's receipt means for a window running `current`. `job_running` is asked only for a receipt left at installing.
fn decide(current: &str, receipt: Receipt, job_running: impl FnOnce() -> bool) -> UpdateView {
    let mut view = UpdateView::disabled();
    view.reason = None;
    view.phase = "idle";
    let reason = receipt.reason.as_deref().unwrap_or("");
    if available_on_disk(current, &receipt.from) {
        view.phase = "ready";
        view.version = Some(receipt.from);
        return view;
    }
    match (receipt.phase.as_str(), reason) {
        ("installed", _) if available_on_disk(current, &receipt.target) => {
            view.phase = "ready";
            view.version = Some(receipt.target);
        }
        ("installed", _) => view.phase = "current",
        ("installing", "available") => { view.phase = "available"; view.version = Some(receipt.target); }
        ("installing", _) => {
            if job_running() {
                view.phase = "installing";
                view.version = Some(receipt.target);
            } else {
                view.phase = "failed";
                view.reason = Some("The automatic update was interrupted.".into());
            }
        }
        _ => {
            view.phase = "failed";
            view.reason = Some(match reason {
                "signature" => "The update signature could not be verified. No update was installed.",
                "locked" => "Another software update is running.",
                "network" => "Cotal couldn't reach the update repository.",
                "unsupported" => UNSUPPORTED,
                _ => "Cotal couldn't install the automatic update.",
            }.into());
        }
    }
    view
}

/// Whether a check the person asked for is skipped, by the phase before it.
pub fn check_skips(phase: &str) -> bool { matches!(phase, "unconfigured" | "unsupported" | "ready") }

pub enum ApplyAction { Nothing, Restart, Install }

/// What an explicit apply does, by the phase before it.
pub fn apply_action(phase: &str) -> ApplyAction {
    match phase {
        "ready" => ApplyAction::Restart,
        "available" => ApplyAction::Install,
        _ => ApplyAction::Nothing,
    }
}

fn job_running() -> bool {
    Command::new("/usr/bin/systemctl").args(["--system", "--no-pager", "show", "--property=ActiveState", "--value",
        "cotal-package-update@scheduled.service", "cotal-package-update@install.service"])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).lines().any(|line| matches!(line, "active" | "activating"))
        })
}

pub type ReceiptRevision = Option<(u64, u64, SystemTime)>;

pub fn receipt_revision() -> ReceiptRevision {
    let metadata = fs::metadata(Path::new(STATE).join("receipt.json")).ok()?;
    Some((metadata.dev(), metadata.ino(), metadata.modified().ok()?))
}

pub fn check_result(result: Result<(), String>, after: UpdateView, before: ReceiptRevision, now: ReceiptRevision) -> Result<UpdateView, String> {
    // The worker replaces its receipt atomically, even when it records the same failure again.
    if after.phase != "failed" || now.is_none() || now == before { result?; }
    Ok(after)
}

fn available_on_disk(current: &str, installed: &str) -> bool {
    fn parts(version: &str) -> Option<[u64; 3]> {
        let mut values = version.split('.').map(str::parse::<u64>);
        let result = [values.next()?.ok()?, values.next()?.ok()?, values.next()?.ok()?];
        values.next().is_none().then_some(result)
    }
    matches!((parts(current), parts(installed)), (Some(current), Some(installed)) if installed > current)
}

#[cfg(test)]
mod tests {
    use super::{apply_action, available_on_disk, check_result, check_skips, setup_reason, support_reason, timer_schedules_updates, ApplyAction, SystemTime, UpdateView};

    #[test]
    fn failed_check_reports_request_error_unless_the_worker_wrote_a_new_failure() {
        let mut view = UpdateView::disabled();
        view.phase = "failed";
        view.reason = Some("Repository connection failed.".into());
        let old = Some((1, 2, SystemTime::UNIX_EPOCH));
        let new = Some((1, 3, SystemTime::UNIX_EPOCH));
        for revision in [old, None] {
            assert_eq!(check_result(Err("Request was refused.".into()), view.clone(), old, revision).err().as_deref(), Some("Request was refused."));
        }
        let after = check_result(Err("Worker failed.".into()), view, old, new).ok().unwrap();
        assert_eq!(after.reason.as_deref(), Some("Repository connection failed."));
    }

    #[test]
    fn timer_must_be_active_and_trigger_the_cotal_worker() {
        let active = "SubState=waiting\nTriggers=cotal-package-update@scheduled.service\n";
        assert!(timer_schedules_updates(active));
        assert!(timer_schedules_updates(&active.replace("waiting", "running")));
        for output in ["", "SubState=dead\nTriggers=cotal-package-update@scheduled.service\n", "SubState=elapsed\nTriggers=cotal-package-update@scheduled.service\n", "SubState=waiting\nTriggers=other.service\n"] {
            assert!(!timer_schedules_updates(output));
        }
    }

    #[test]
    fn reports_each_missing_package_updater_prerequisite() {
        let files = ["/run/systemd/system", "/usr/bin/systemctl", "/usr/libexec/polkitd", "/usr/bin/apt-get", "/usr/bin/dnf"];
        for (format, absent, expected) in [
            (Some("deb"), "/run/systemd/system", "systemd"),
            (Some("rpm"), "/usr/bin/systemctl", "systemd"),
            (Some("deb"), "/usr/libexec/polkitd", "authorization service"),
            (Some("deb"), "/usr/bin/apt-get", "APT"),
            (Some("rpm"), "/usr/bin/dnf", "DNF"),
            (None, "", "package format"),
            (Some("other"), "", "package format"),
        ] {
            let reason = support_reason(format, |p| files.contains(&p) && p != absent).unwrap();
            assert!(reason.contains(expected), "{reason}");
        }
        assert!(support_reason(Some("rpm"), |_| true).unwrap().contains("image-based"));
        assert_eq!(support_reason(Some("deb"), |p| files.contains(&p)), None);
        assert_eq!(support_reason(Some("rpm"), |p| files.contains(&p)), None);
    }

    const PREREQUISITES: [&str; 5] = ["/run/systemd/system", "/usr/bin/systemctl", "/usr/libexec/polkitd", "/usr/bin/apt-get", "/usr/bin/dnf"];

    #[test]
    fn a_missing_state_folder_on_a_supported_system_is_not_an_unsupported_system() {
        for format in ["deb", "rpm"] {
            assert_eq!(setup_reason(Some(format), |p| PREREQUISITES.contains(&p), true), None, "control: {format} with its state folder");
            let reason = setup_reason(Some(format), |p| PREREQUISITES.contains(&p), false);
            assert_eq!(reason, None, "{format}: incomplete setup was reported as an unsupported system: {reason:?}");
        }
    }

    #[test]
    fn check_now_checks_when_a_newer_version_is_installed() {
        assert!(check_skips("unconfigured") && check_skips("unsupported"), "control: nothing to check without the updater");
        assert!(!check_skips("ready"), "a window older than the installed package still checks for a newer release");
    }

    #[test]
    fn an_explicit_apply_never_restarts_the_app() {
        assert!(matches!(apply_action("available"), ApplyAction::Install), "control: an available version is installed");
        assert!(!matches!(apply_action("ready"), ApplyAction::Restart), "an installed version is reported, not relaunched");
    }

    #[test]
    fn only_a_newer_installed_version_offers_restart() {
        assert!(available_on_disk("0.190.9", "0.190.10"));
        for version in ["0.190.9", "0.190.8", "0.0.0", "0.190.10.1", "unknown"] {
            assert!(!available_on_disk("0.190.9", version));
        }
    }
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
        Command::new("/usr/bin/systemctl").args(["--system", "--no-ask-password", "start", &format!("cotal-package-update@{mode}.service")])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status()
            .map_err(|_| "Cotal couldn't reach the system updater. Check again.".to_string())
            .and_then(|status| if status.success() { Ok(()) } else { Err("The system updater couldn't complete this request. Check again.".into()) })
    }).await.map_err(|_| "The system updater did not answer. Check again.".to_string())?
}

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

/// Whether the timer read says automatic updates run. `observed` is the read's success and output, or None when it never answered.
fn timer_state(observed: Option<(bool, &str)>) -> bool {
    observed.is_some_and(|(success, properties)| success && timer_schedules_updates(properties))
}

fn timer_schedules_updates(properties: &str) -> bool {
    properties.lines().any(|line| matches!(line, "SubState=waiting" | "SubState=running"))
        && properties.lines().any(|line| line == "Triggers=cotal-package-update@scheduled.service")
}
