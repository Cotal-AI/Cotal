use crate::{update_receipt::{self, Receipt}, updater::UpdateView};
use std::{fs, path::Path, process::{Command, Stdio}};

const STATE: &str = "/var/lib/cotal-package-update";
const UNSUPPORTED: &str = "Automatic updates aren't available on this Linux system.";

pub fn packaged() -> bool {
    Path::new("/usr/lib/Cotal/package-update").is_file()
        && fs::read_link("/proc/self/exe").is_ok_and(|p| p == Path::new("/usr/bin/cotal-desktop") || p == Path::new("/usr/bin/cotal-desktop (deleted)"))
}

fn supported() -> bool {
    !Path::new("/run/ostree-booted").exists() && Path::new("/run/systemd/system").is_dir()
        && ["/usr/lib/polkit-1/polkitd", "/usr/libexec/polkitd"].iter().any(|path| Path::new(path).is_file())
        && match fs::read_to_string("/usr/lib/Cotal/package-format").ok().as_deref().map(str::trim) {
            Some("deb") => Path::new("/usr/bin/apt-get").is_file(),
            Some("rpm") => Path::new("/usr/bin/dnf").is_file(),
            _ => false,
        }
}

pub fn snapshot(current: &str) -> Result<UpdateView, String> {
    let mut view = UpdateView::disabled();
    if !packaged() { return Ok(view); }
    view.reason = None;
    if !supported() {
        view.phase = "unsupported";
        view.reason = Some(UNSUPPORTED.into());
        return Ok(view);
    }
    view.phase = "idle";
    let Some(receipt) = receipt()? else { return Ok(view); };
    view.checked_at = fs::metadata(format!("{STATE}/receipt.json")).and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    let reason = receipt.reason.as_deref().unwrap_or("");
    if available_on_disk(current, &receipt.from) {
        view.phase = "ready";
        view.version = Some(receipt.from);
        return Ok(view);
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
                view.reason = Some("The desktop update was interrupted. Check again.".into());
            }
        }
        _ => {
            view.phase = "failed";
            view.reason = Some(match reason {
                "signature" => "The update signature could not be verified. No update was installed. Check again after Cotal restores the signed repository.",
                "locked" => "Another software update is running. Wait for it to finish, then check again.",
                "network" => "Cotal couldn't reach the update repository. Check your connection, then try again.",
                "unsupported" => UNSUPPORTED,
                _ => "Cotal couldn't install the update. Check again.",
            }.into());
        }
    }
    Ok(view)
}

fn job_running() -> bool {
    Command::new("/usr/bin/systemctl").args(["--system", "--no-pager", "show", "--property=ActiveState", "--value",
        "cotal-package-update@scheduled.service", "cotal-package-update@install.service"])
        .stdin(Stdio::null()).stderr(Stdio::null()).output().is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).lines().any(|line| matches!(line, "active" | "activating"))
        })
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
    use super::available_on_disk;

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
    if !packaged() || !supported() { return Err(UNSUPPORTED.into()); }
    tauri::async_runtime::spawn_blocking(move || {
        Command::new("/usr/bin/systemctl").args(["--system", "--no-ask-password", "start", &format!("cotal-package-update@{mode}.service")])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status()
            .map_err(|_| "Cotal couldn't reach the system updater. Check again.".to_string())
            .and_then(|status| if status.success() { Ok(()) } else { Err("The system updater couldn't complete this request. Check again.".into()) })
    }).await.map_err(|_| "The system updater did not answer. Check again.".to_string())?
}

pub async fn preference(auto: Option<bool>) -> Result<bool, String> {
    if let Some(value) = auto { request(if value { "enable" } else { "disable" }).await?; }
    Ok(!Path::new(STATE).join("automatic-off").exists())
}
