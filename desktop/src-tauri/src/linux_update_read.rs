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

#[cfg(test)]
mod tests {
    //! Each test seeds one isolated state folder and reads it with both readers. A misleading but valid legacy result is
    //! seeded where it could stand in for this run, so a reader that falls back to it is seen.
    use super::{read_applied, read_policy, read_view};
    use crate::linux_update_decide::apply_request;
    use crate::update_receipt::Receipt;
    use crate::update_view::UpdateView;
    use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, sync::atomic::{AtomicUsize, Ordering}};

    const WINDOW: &str = "0.206.0";
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const C: &str = "cccccccccccccccccccccccccccccccc";
    const R: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

    struct State(PathBuf);
    impl Drop for State {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn state() -> State {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("cotal-linux-read-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("runs")).unwrap();
        State(dir)
    }

    fn put(state: &State, name: &str, text: &str) { fs::write(state.0.join(name), text).unwrap(); }

    #[allow(clippy::too_many_arguments)]
    fn run(id: &str, mode: &str, started: u64, stage: &str, outcome: &str, code: Option<&str>, changed: &str, before: &str, candidate: &str, after: Option<&str>) -> String {
        let text = |value: Option<&str>| value.map_or("null".to_owned(), |v| format!("\"{v}\""));
        format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{id}\",\"mode\":\"{mode}\",\"started\":{started},\
\"state\":\"ended\",\"stage\":\"{stage}\",\"outcome\":\"{outcome}\",\"code\":{},\"changed\":\"{changed}\",\"installedBefore\":\"{before}\",\
\"candidate\":\"{candidate}\",\"installedAfter\":{},\"resolvedBy\":null,\"ended\":{}}}", text(code), text(after), started + 1)
    }

    fn installed_run(id: &str, started: u64, before: &str, after: &str) -> String {
        run(id, "scheduled", started, "install", "installed", None, "yes", before, after, Some(after))
    }

    fn pointer(id: &str) -> String { format!("{{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"{id}\"}}") }

    fn legacy(from: &str, target: &str, phase: &str, reason: Option<&str>) -> String {
        let reason = reason.map_or("null".to_owned(), |r| format!("\"{r}\""));
        format!("{{\"schema\":1,\"from\":\"{from}\",\"target\":\"{target}\",\"phase\":\"{phase}\",\"reopen\":false,\"reason\":{reason}}}")
    }

    /// A misleading legacy success that names the newest version, as if this run had installed it.
    fn seed_legacy_success(state: &State, target: &str) {
        put(state, "receipt.json", &legacy(WINDOW, target, "installed", None));
        put(state, "applied.json", &legacy(WINDOW, target, "installed", None));
    }

    fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut found = BTreeMap::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() { found.extend(files(&path)); } else { found.insert(path.clone(), fs::read(&path).unwrap()); }
        }
        found
    }

    /// Both readers over one folder. The folder is the same after reading: no reader writes, repairs or removes.
    fn read(state: &State) -> (UpdateView, Result<Option<Receipt>, String>) {
        let before = files(&state.0);
        let view = read_view(&state.0, WINDOW, || true, || false);
        let applied = read_applied(&state.0);
        assert_eq!(files(&state.0), before, "the readers changed the state folder");
        (view, applied)
    }

    fn proven(applied: &Result<Option<Receipt>, String>) -> Option<(String, String, String)> {
        match applied {
            Ok(Some(r)) => Some((r.phase.clone(), r.from.clone(), r.target.clone())),
            Ok(None) => None,
            Err(error) => panic!("last proven install read as an error: {error}"),
        }
    }

    fn offers_no_install(state: &State, view: &UpdateView) {
        assert_eq!(apply_request(view.phase, read_policy(&state.0)), None, "phase {} offers an install", view.phase);
    }

    // Controls. These pass against the moved readers and show the move kept the legacy reads. A product that stops
    // reading the legacy files replaces them.

    #[test]
    fn control_an_empty_state_reads_idle_with_no_proven_install() {
        let state = state();
        let (view, applied) = read(&state);
        assert_eq!(view.phase, "idle");
        assert_eq!(proven(&applied), None);
        offers_no_install(&state, &view);
    }

    #[test]
    fn control_a_legacy_success_reads_ready_from_the_legacy_files() {
        let state = state();
        seed_legacy_success(&state, "0.207.0");
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("ready", Some("0.207.0")));
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
    }

    #[test]
    fn control_an_unreadable_legacy_result_reads_failed_and_an_error() {
        let state = state();
        put(&state, "receipt.json", "{");
        put(&state, "applied.json", "{");
        let (view, applied) = read(&state);
        assert_eq!(view.phase, "failed");
        assert!(applied.is_err());
    }

    // Reproductions: the run record against what a person would see.

    #[test]
    fn a_run_only_verified_install_reads_ready_and_is_the_last_proven_install() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-installed.json", &pointer(A));
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("ready", Some("0.207.0")));
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
        offers_no_install(&state, &view);
    }

    #[test]
    fn a_stale_legacy_success_does_not_stand_for_the_verified_run() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy("0.205.0", WINDOW, "installed", None));
        put(&state, "applied.json", &legacy("0.205.0", WINDOW, "installed", None));
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("ready", Some("0.207.0")));
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
    }

    #[test]
    fn a_newer_check_does_not_replace_the_verified_install() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &run(C, "check", 2000, "check", "none", None, "no", "0.207.0", "0.207.0", None));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy("0.205.0", WINDOW, "installed", None));
        put(&state, "applied.json", &legacy("0.205.0", WINDOW, "installed", None));
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("ready", Some("0.207.0")));
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
    }

    #[test]
    fn an_older_refusal_does_not_stand_over_a_later_verified_install() {
        let state = state();
        put(&state, &format!("runs/{R}.json"), &run(R, "install", 1000, "check", "refused", Some("opted-out"), "no", WINDOW, "0.207.0", None));
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 2000, WINDOW, "0.207.0"));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy(WINDOW, "0.207.0", "failed", Some("install")));
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("ready", Some("0.207.0")));
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
    }

    #[test]
    fn a_pointer_to_a_missing_run_is_unreadable_with_no_legacy_fallback() {
        let state = state();
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("failed", None));
        assert!(applied.is_err(), "a broken pointer is an error, never an absent or older install");
        offers_no_install(&state, &view);
    }

    #[test]
    fn a_pointer_to_an_invalid_run_is_unreadable_with_no_legacy_fallback() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), "{");
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("failed", None));
        assert!(applied.is_err(), "a broken pointer is an error, never an absent or older install");
        offers_no_install(&state, &view);
    }

    #[test]
    fn an_install_that_ended_without_its_pointer_proves_no_install_and_is_no_failure() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        seed_legacy_success(&state, "0.207.0");
        let (view, applied) = read(&state);
        assert!(!matches!(view.phase, "ready" | "current" | "failed"), "phase {} claims a result the record does not prove", view.phase);
        assert_eq!(proven(&applied), None);
        offers_no_install(&state, &view);
    }

    #[test]
    fn an_install_that_ended_without_its_pointer_leaves_only_the_earlier_proven_install() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), &installed_run(B, 1000, "0.205.0", WINDOW));
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 2000, WINDOW, "0.207.0"));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        let (view, applied) = read(&state);
        assert!(!matches!(view.phase, "ready" | "current" | "failed"), "phase {} claims a result the record does not prove", view.phase);
        assert_ne!(view.version.as_deref(), Some("0.207.0"));
        assert_eq!(proven(&applied), Some(("installed".into(), "0.205.0".into(), WINDOW.into())));
        offers_no_install(&state, &view);
    }

    /// The legacy files as the pair's worker leaves them after a check found a newer version, on top of an install.
    fn seed_legacy_check_after_install(state: &State) {
        put(state, "receipt.json", &legacy("0.207.0", "0.208.0", "installing", Some("available")));
        put(state, "applied.json", &legacy(WINDOW, "0.207.0", "installed", None));
    }

    #[test]
    fn control_a_later_check_after_a_proven_install_offers_the_newer_version() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &run(C, "check", 3000, "check", "newer-available", None, "no", "0.207.0", "0.208.0", None));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        seed_legacy_check_after_install(&state);
        let (view, applied) = read(&state);
        assert_eq!((view.phase, view.version.as_deref()), ("available", Some("0.208.0")));
        assert_eq!(apply_request(view.phase, read_policy(&state.0)), Some("install"), "a legitimate newer version is offered");
        assert_eq!(proven(&applied), Some(("installed".into(), WINDOW.into(), "0.207.0".into())));
    }

    #[test]
    fn a_later_check_does_not_turn_an_unproven_install_into_an_offer_or_a_claim() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &run(C, "check", 3000, "check", "newer-available", None, "no", "0.207.0", "0.208.0", None));
        put(&state, "last-install.json", &pointer(A));
        seed_legacy_check_after_install(&state);
        let (view, applied) = read(&state);
        offers_no_install(&state, &view);
        assert_ne!(view.version.as_deref(), Some("0.207.0"), "the unproven install is not claimed");
        assert_eq!(proven(&applied), None, "a missing last-installed is not replaced by a positive claim");
    }
}
