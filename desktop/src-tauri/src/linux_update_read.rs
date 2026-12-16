//! The Linux package updater's reads of its state folder, given the folder. linux_update.rs admits the app and passes
//! its fixed folder; nothing here chooses a path.
use crate::linux_update_decide::{decide, policy_word, Policy, StatRead};
use crate::update_receipt::{self, Receipt};
use crate::update_view::UpdateView;
use std::{fs, io::ErrorKind, path::Path};

fn stat(path: &Path, want_dir: bool) -> StatRead {
    match fs::symlink_metadata(path) {
        Ok(meta) if !want_dir || meta.is_dir() => StatRead::Present,
        Ok(_) => StatRead::NotDirectory,
        Err(error) if error.kind() == ErrorKind::NotFound => StatRead::Missing,
        Err(_) => StatRead::Error,
    }
}

/// The automatic-install policy, from the root-owned marker only, read as the worker's own gate reads it.
pub(crate) fn read_policy(state: &Path) -> Policy {
    policy_word(stat(state, true), stat(&state.join("automatic-off"), false))
}

/// The view of an admitted, supported install. `admitted` is asked again just before the result is read.
pub(crate) fn read_view(state: &Path, current: &str, admitted: impl FnOnce() -> bool, job_running: impl FnOnce() -> bool) -> UpdateView {
    let mut view = UpdateView::disabled();
    view.reason = None;
    view.phase = "idle";
    view.policy = Some(read_policy(state).word());
    let read = if admitted() { update_receipt::read(state.join("receipt.json").as_path()) } else { Ok(None) };
    let receipt = match read {
        Ok(Some(receipt)) => receipt,
        Ok(None) => return view,
        Err(_) => {
            view.phase = "failed";
            view.reason = Some("Cotal couldn't read the automatic update result.".into());
            return view;
        }
    };
    let checked_at = fs::metadata(state.join("receipt.json")).and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    let mut view = decide(current, receipt, job_running);
    view.checked_at = checked_at;
    view
}

/// The last applied result in the folder.
pub(crate) fn read_applied(state: &Path) -> Result<Option<Receipt>, String> {
    update_receipt::read(state.join("applied.json").as_path())
}
