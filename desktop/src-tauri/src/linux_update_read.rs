//! The Linux package updater's reads of its state folder, given the folder. linux_update.rs admits the app and passes
//! its fixed folder; nothing here chooses a path.
use crate::linux_update_decide::{decide, policy_word, Policy, StatRead, LEGACY_FAILURE_REASONS};
use crate::linux_update_record::{read_pointer, read_run, read_runs, Pointer, Reconciled, Run, UnitAnswer, FAILED_RUN_CODES};
use crate::update_receipt::{self, Receipt};
use crate::update_view::UpdateView;
use std::{fs, io::ErrorKind, path::Path};

const UNREADABLE: &str = "unreadable-result";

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

/// The view of an admitted, supported install. `admitted` is asked again just before the result is read. A run that has not
/// ended is reconciled through `unit`, asked once about that run's own mode's unit; `job_running` serves the legacy receipt only.
pub(crate) fn read_view(state: &Path, current: &str, admitted: impl FnOnce() -> bool, job_running: impl FnOnce() -> bool,
    unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    let mut view = UpdateView::disabled();
    view.reason = None;
    view.phase = "idle";
    view.policy = Some(read_policy(state).word());
    if !admitted() { return view; }
    if has_record(state) {
        let policy = view.policy;
        let mut view = record_view(state, current, unit);
        view.policy = policy;
        return view;
    }
    let read = update_receipt::read(state.join("receipt.json").as_path());
    let receipt = match read {
        Ok(Some(receipt)) => receipt,
        Ok(None) => return view,
        Err(_) => {
            // The updater's record could not be read, as when a pointer cannot be: the same closed reason, and the same way out.
            view.phase = "failed";
            view.reason = Some(UNREADABLE.into());
            return view;
        }
    };
    let checked_at = fs::metadata(state.join("receipt.json")).and_then(|m| m.modified()).ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    let mut view = decide(current, receipt, &LEGACY_FAILURE_REASONS, job_running);
    view.checked_at = checked_at;
    view
}

/// The last proven install: the run last-installed.json names once the worker keeps a run record, the legacy applied file
/// before it.
pub(crate) fn read_applied(state: &Path) -> Result<Option<Receipt>, String> {
    if !has_record(state) { return update_receipt::read(state.join("applied.json").as_path()); }
    last_installed(state).map(|run| run.map(|run| proven(&run))).map_err(|()| UNREADABLE.into())
}

/// Whether the worker keeps a run record here: either pointer file or any run file. A read that fails counts as a record, so
/// the legacy files never stand in for one that could not be read.
fn has_record(state: &Path) -> bool {
    let present = |name: &str| !matches!(fs::symlink_metadata(state.join(name)), Err(error) if error.kind() == ErrorKind::NotFound);
    if present("last-install.json") || present("last-installed.json") { return true; }
    match fs::read_dir(state.join("runs")) {
        Ok(mut entries) => entries.any(|entry| entry.map_or(true, |entry| entry.file_name().to_str()
            .and_then(|name| name.strip_suffix(".json")).is_some_and(|run| run.len() == 32))),
        Err(error) => error.kind() != ErrorKind::NotFound,
    }
}

/// The run last-installed.json names, which must have ended installed. A pointer that names nothing readable is an error.
fn last_installed(state: &Path) -> Result<Option<Run>, ()> { last_installed_with(state, &read_pointer) }

fn last_installed_with(state: &Path, read: &impl Fn(&Path) -> Pointer) -> Result<Option<Run>, ()> {
    match read(&state.join("last-installed.json")) {
        Pointer::Absent => Ok(None),
        Pointer::Names(run) => read_run(state, &run).ok().filter(Run::installed).map(Some).ok_or(()),
        Pointer::Invalid | Pointer::Unknown => Err(()),
    }
}

fn proven(run: &Run) -> Receipt {
    Receipt { schema: 1, from: run.installed_before.clone().unwrap_or_default(), target: run.installed_after.clone().unwrap_or_default(),
        phase: "installed".into(), reopen: false, relaunch_pending: false, reason: None, code: None, outcome: None, blocking: None,
        continuity: None, handover_until: None }
}

fn unreadable() -> UpdateView { phase_view("failed", None, Some(UNREADABLE)) }

fn phase_view(phase: &'static str, version: Option<String>, reason: Option<&str>) -> UpdateView {
    let mut view = UpdateView::disabled();
    view.phase = phase;
    view.version = version;
    view.reason = reason.map(Into::into);
    view
}

/// The view from the run record. The last proven install must read; an install the last-install pointer names that is not
/// the proven one is unconfirmed, whatever ran after it; otherwise the single newest run says what was last seen. Nothing
/// unknown reads as installed, ready, current or available, and the legacy files are not read.
fn record_view(state: &Path, current: &str, unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    record_view_with(state, current, unit, read_pointer)
}

/// record_view with every pointer read on its path made through `read`, so a test can give a pointer the app cannot read even
/// where the test runs as root.
pub(crate) fn record_view_with(state: &Path, current: &str, unit: impl FnOnce(&str) -> UnitAnswer, read: impl Fn(&Path) -> Pointer)
    -> UpdateView {
    // The window shows the pause only when it can see the worker's own reason itself: a pointer file present and not one exact
    // pointer. A pointer the app could not read is unknown and shows the unreadable result below, never a pause; so does a
    // pointer that reads but names a run that does not.
    if ["last-install.json", "last-installed.json"].iter().any(|name| matches!(read(&state.join(name)), Pointer::Invalid)) {
        let mut view = phase_view("unconfirmed", None, None);
        view.unresolved = Some(true);
        return view;
    }
    let Ok(proven) = last_installed_with(state, &read) else { return unreadable() };
    let pending = match read(&state.join("last-install.json")) {
        Pointer::Absent => None,
        Pointer::Names(run) if proven.as_ref().is_some_and(|proven| proven.run == run) => None,
        Pointer::Names(run) => Some(run),
        Pointer::Invalid | Pointer::Unknown => return unreadable(),
    };
    let Ok(runs) = read_runs(state) else { return unreadable() };
    // The worker's own gate: last-install names an install no last-installed pointer proves (only a pointer proves one, even
    // when its run ended installed), so installs pause until an administrator's verified install.
    let paused = |mut view: UpdateView| { if view.phase == "unconfirmed" { view.unresolved = Some(true); } view };
    // A run that ended installed is found by the pointer's id, so another run with the same start cannot hide it.
    let ended_installed = pending.as_ref().and_then(|run| runs.iter().find(|file| &file.run == run && file.ended.is_some() && file.installed()));
    if let Some(installed) = ended_installed { return paused(installed_unpointed_view(installed, unit)); }
    let Ok(latest) = latest(&runs) else { return unreadable() };
    if let Some(run) = pending {
        return paused(match latest.filter(|latest| latest.run == run && latest.ended.is_none()) {
            Some(latest) => unended_view(latest, unit),
            None => phase_view("unconfirmed", None, None),
        });
    }
    let Some(latest) = latest else { return phase_view("idle", None, None) };
    let mut view = latest_view(state, latest, current, unit);
    view.checked_at = latest.ended;
    view
}

/// A run last-install names that has not ended, reconciled against its own mode's unit: in progress is installing, and every
/// other reading, unknown included, is unconfirmed, which the caller marks unresolved, as the worker's gate reads it.
fn unended_view(run: &Run, unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    match run.reconcile(unit) {
        Reconciled::InProgress => phase_view("installing", run.candidate.clone(), None),
        _ => phase_view("unconfirmed", None, None),
    }
}

/// A run last-install names that ended installed while last-installed does not name it yet. The worker records the run ended
/// installed and then writes last-installed, so while its unit is still running this run (reconcile's in-progress rule:
/// activating, with this run's invocation id) it is between those two writes: installing. Every other answer, a failed read
/// included, is unconfirmed, which the caller marks unresolved, as the worker's gate reads it.
fn installed_unpointed_view(run: &Run, unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    match run.reconcile(unit) {
        Reconciled::InProgress => phase_view("installing", run.candidate.clone(), None),
        _ => phase_view("unconfirmed", None, None),
    }
}

/// The newest run by start. Two runs that share the newest start cannot be ordered, so the newest is unknown (Err).
fn latest(runs: &[Run]) -> Result<Option<&Run>, ()> {
    let Some(newest) = runs.iter().map(|run| run.started).max() else { return Ok(None) };
    let mut at = runs.iter().filter(|run| run.started == newest);
    match (at.next(), at.next()) { (Some(run), None) => Ok(Some(run)), _ => Err(()) }
}

/// The newest run, when it has not ended and no pointer names it. In progress is installing. A run its unit is not running
/// that the reconcile reads as never past the updater's lock (DidNotRun) or as stopped before stage install
/// (StoppedBeforeInstall) is read again after the unit's answer, through read_run, the listing's own validated read (its run
/// must equal its file name). Only a file still where the first read found it is shown by how far it got: a check couldn't
/// check for updates, and any other run didn't start, or stopped before installing. Every other reading, and a second read
/// that fails or finds the file moved, is unconfirmed.
fn unended_latest_view(state: &Path, run: &Run, unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    let reason = match run.reconcile(unit) {
        Reconciled::InProgress => return phase_view("installing", run.candidate.clone(), None),
        Reconciled::DidNotRun | Reconciled::StoppedBeforeInstall if run.is_check() => "check-incomplete",
        Reconciled::DidNotRun => "refused",
        Reconciled::StoppedBeforeInstall => "stopped-before-install",
        Reconciled::Unconfirmed | Reconciled::Unknown => return phase_view("unconfirmed", None, None),
    };
    match read_run(state, &run.run) {
        Ok(again) if run.still_at(&again) => phase_view("failed", None, Some(reason)),
        _ => phase_view("unconfirmed", None, None),
    }
}

/// What the newest run means for a window running `current`, by the same decision the legacy result used.
fn latest_view(state: &Path, run: &Run, current: &str, unit: impl FnOnce(&str) -> UnitAnswer) -> UpdateView {
    let as_receipt = |phase: &str, target: Option<&String>, reason: Option<&str>| target.map(|target| Receipt {
        phase: phase.into(), target: target.clone(), reason: reason.map(Into::into), ..proven(run) });
    if run.outcome.is_none() { return unended_latest_view(state, run, unit); }
    let receipt = match (run.outcome.as_deref(), run.code.as_deref()) {
        (Some("none"), _) => as_receipt("installed", run.installed_before.as_ref(), None),
        (Some("installed"), _) => as_receipt("installed", run.installed_after.as_ref(), None),
        (Some("newer-available"), _) => as_receipt("installing", run.candidate.as_ref(), Some("available")),
        // Every refusal reads the same for now: the window says the update didn't start, whichever policy refused it.
        (Some("refused"), _) => return phase_view("failed", None, Some("refused")),
        (Some("interrupted"), _) => return phase_view("failed", None, Some("interrupted")),
        (_, code) => Some(Receipt { phase: "failed".into(), reason: code.map(Into::into), ..proven(run) }),
    };
    match receipt { Some(receipt) => decide(current, receipt, &FAILED_RUN_CODES, || false), None => unreadable() }
}

#[cfg(test)]
mod tests {
    //! Each test seeds one fresh state folder and reads it with both readers. A misleading but valid legacy result is
    //! seeded where it could stand in for the run, so a reader that falls back to it is seen.
    use super::{read_applied, read_policy, read_view};
    use crate::linux_update_record::UnitAnswer;
    use crate::linux_update_decide::apply_request;
    use crate::update_receipt::Receipt;
    use crate::update_view::UpdateView;
    use std::{collections::BTreeMap, fs, io::ErrorKind, path::{Path, PathBuf}, sync::atomic::{AtomicUsize, Ordering}};

    const WINDOW: &str = "0.206.0";
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const C: &str = "cccccccccccccccccccccccccccccccc";
    const R: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const D: &str = "dddddddddddddddddddddddddddddddd";

    /// A folder this test created. Only that folder is ever removed; an existing path is never touched.
    struct State(PathBuf);
    impl Drop for State {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn state() -> State {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        loop {
            let dir = std::env::temp_dir().join(format!("cotal-linux-read-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            match fs::create_dir(&dir) {
                Ok(()) => {
                    let state = State(dir);
                    fs::create_dir(state.0.join("runs")).unwrap();
                    return state;
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("could not create a test state folder: {error}"),
            }
        }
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

    fn newer_check(id: &str, started: u64, installed: &str, candidate: &str) -> String {
        run(id, "check", started, "check", "newer-available", None, "no", installed, candidate, None)
    }

    fn pointer(id: &str) -> String { format!("{{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"{id}\"}}") }

    fn legacy(from: &str, target: &str, phase: &str, reason: Option<&str>) -> String {
        let reason = reason.map_or("null".to_owned(), |r| format!("\"{r}\""));
        format!("{{\"schema\":1,\"from\":\"{from}\",\"target\":\"{target}\",\"phase\":\"{phase}\",\"reopen\":false,\"reason\":{reason}}}")
    }

    /// A misleading legacy success naming the newest version, as if this run had installed it.
    fn seed_legacy_success(state: &State, target: &str) {
        put(state, "receipt.json", &legacy(WINDOW, target, "installed", None));
        put(state, "applied.json", &legacy(WINDOW, target, "installed", None));
    }

    /// The legacy files as the pair's worker leaves them after a check that found a newer version, on top of an install.
    fn seed_legacy_check_after_install(state: &State) {
        put(state, "receipt.json", &legacy("0.207.0", "0.208.0", "installing", Some("available")));
        put(state, "applied.json", &legacy(WINDOW, "0.207.0", "installed", None));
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
        let view = read_view(&state.0, WINDOW, || true, || false, |_| UnitAnswer::Failed);
        let applied = read_applied(&state.0);
        assert_eq!(files(&state.0), before, "the readers changed the state folder");
        (view, applied)
    }

    /// The last proven install as a comparable value: absent, a record, or a read error.
    #[derive(Debug, PartialEq)]
    enum Proven { Absent, Record(String, String, String), Unreadable }

    fn proven(applied: &Result<Option<Receipt>, String>) -> Proven {
        match applied {
            Ok(Some(r)) => Proven::Record(r.phase.clone(), r.from.clone(), r.target.clone()),
            Ok(None) => Proven::Absent,
            Err(_) => Proven::Unreadable,
        }
    }

    fn installed(from: &str, target: &str) -> Proven { Proven::Record("installed".into(), from.into(), target.into()) }

    /// What a person sees, the install the actual decision would offer, and the last proven install, compared at once so
    /// a wrong value in one does not hide the others.
    fn seen(state: &State) -> (&'static str, Option<String>, Option<String>, Option<&'static str>, Proven) {
        let (view, applied) = read(state);
        let offer = apply_request(view.phase, read_policy(&state.0));
        (view.phase, view.version, view.reason, offer, proven(&applied))
    }

    // Baseline only. These pass against the moved readers and show the move kept the legacy reads. They are not the
    // behaviour the run record requires, and a product that stops reading the legacy files replaces them.

    #[test]
    fn baseline_only_an_empty_state_reads_idle_with_no_proven_install() {
        let state = state();
        assert_eq!(seen(&state), ("idle", None, None, None, Proven::Absent));
    }

    #[test]
    fn baseline_only_a_legacy_success_reads_ready_from_the_legacy_files() {
        let state = state();
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("ready", Some("0.207.0".into()), None, None, installed(WINDOW, "0.207.0")));
    }

    #[test]
    fn baseline_only_an_unreadable_legacy_result_reads_failed_and_an_error() {
        let state = state();
        put(&state, "receipt.json", "{");
        put(&state, "applied.json", "{");
        let (phase, _, _, offer, proven) = seen(&state);
        assert_eq!((phase, offer, proven), ("failed", None, Proven::Unreadable));
    }

    // Control on the run record: the earlier install is proven, so a later check's newer version is a legitimate offer.

    #[test]
    fn control_a_later_check_after_a_proven_install_offers_the_newer_version() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &newer_check(C, 3000, "0.207.0", "0.208.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        seed_legacy_check_after_install(&state);
        assert_eq!(seen(&state), ("available", Some("0.208.0".into()), None, Some("install"), installed(WINDOW, "0.207.0")));
    }

    // Reproductions: the run record against what a person would see.

    #[test]
    fn a_run_only_verified_install_reads_ready_and_is_the_last_proven_install() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        assert_eq!(seen(&state), ("ready", Some("0.207.0".into()), None, None, installed(WINDOW, "0.207.0")));
    }

    #[test]
    fn a_stale_legacy_success_does_not_stand_for_the_verified_run() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy("0.205.0", WINDOW, "installed", None));
        put(&state, "applied.json", &legacy("0.205.0", WINDOW, "installed", None));
        assert_eq!(seen(&state), ("ready", Some("0.207.0".into()), None, None, installed(WINDOW, "0.207.0")));
    }

    #[test]
    fn a_newer_check_that_found_nothing_does_not_replace_the_verified_install() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &run(C, "check", 2000, "check", "none", None, "no", "0.207.0", "0.207.0", None));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy("0.205.0", WINDOW, "installed", None));
        put(&state, "applied.json", &legacy("0.205.0", WINDOW, "installed", None));
        assert_eq!(seen(&state), ("ready", Some("0.207.0".into()), None, None, installed(WINDOW, "0.207.0")));
    }

    #[test]
    fn an_older_refusal_does_not_stand_over_a_later_verified_install() {
        let state = state();
        put(&state, &format!("runs/{R}.json"), &run(R, "install", 1000, "check", "refused", Some("opted-out"), "no", WINDOW, "0.207.0", None));
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 2000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(A));
        put(&state, "receipt.json", &legacy(WINDOW, "0.207.0", "failed", Some("install")));
        assert_eq!(seen(&state), ("ready", Some("0.207.0".into()), None, None, installed(WINDOW, "0.207.0")));
    }

    // A present last-installed pointer whose run cannot be read is broken: unreadable, never absent and never an older
    // or legacy install.

    #[test]
    fn a_last_installed_pointer_to_a_missing_run_is_unreadable_with_no_legacy_fallback() {
        let state = state();
        put(&state, "last-install.json", &pointer(B));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("failed", None, Some("unreadable-result".into()), None, Proven::Unreadable));
    }

    #[test]
    fn a_last_installed_pointer_to_an_invalid_run_is_unreadable_with_no_legacy_fallback() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), "{");
        put(&state, "last-install.json", &pointer(B));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("failed", None, Some("unreadable-result".into()), None, Proven::Unreadable));
    }

    // The install pointer names A and the last-installed pointer is absent or still names an earlier run: A ended
    // installed but is not proven. It is neither a success nor a failure, nothing is offered, and a later check does not
    // stand in for it.

    #[test]
    fn an_install_without_its_last_installed_pointer_proves_no_install_and_is_no_failure() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        seed_legacy_success(&state, "0.207.0");
        let (phase, version, _, offer, proven) = seen(&state);
        assert_eq!((matches!(phase, "ready" | "current" | "failed"), version, offer, proven), (false, None, None, Proven::Absent),
            "phase {phase} claims a result the record does not prove");
    }

    #[test]
    fn an_install_without_its_last_installed_pointer_leaves_only_the_earlier_proven_install() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), &installed_run(B, 1000, "0.205.0", WINDOW));
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 2000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        let (phase, version, _, offer, proven) = seen(&state);
        assert_eq!((matches!(phase, "ready" | "current" | "failed"), version, offer, proven), (false, None, None, installed("0.205.0", WINDOW)),
            "phase {phase} claims a result the record does not prove");
    }

    #[test]
    fn a_later_check_does_not_turn_an_unproven_install_into_an_offer_or_a_claim() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &newer_check(C, 3000, "0.207.0", "0.208.0"));
        put(&state, "last-install.json", &pointer(A));
        seed_legacy_check_after_install(&state);
        let (_, version, _, offer, proven) = seen(&state);
        assert_eq!((offer, version.as_deref() == Some("0.207.0"), proven), (None, false, Proven::Absent),
            "an unresolved install is neither offered over nor claimed");
    }

    // Design tests: a proposal for how an install without proof is presented, not an approved phase or a changed
    // contract. They name the existing phase word 'unconfirmed' and the existing reason 'unreadable-result', and read
    // through the existing readers only. The receipt's JSON is serde_json's serialization of what read_applied returns.

    fn applied_json(state: &State) -> Option<serde_json::Value> {
        read_applied(&state.0).ok().map(|receipt| serde_json::to_value(receipt).unwrap())
    }

    #[test]
    fn design_an_install_without_its_last_installed_pointer_reads_unconfirmed() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("unconfirmed", None, None, None, Proven::Absent));
        assert_eq!(applied_json(&state), Some(serde_json::Value::Null), "the receipt crosses as JSON null");
    }

    #[test]
    fn design_an_unconfirmed_install_keeps_only_the_earlier_proven_receipt() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), &installed_run(B, 1000, "0.205.0", WINDOW));
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 2000, WINDOW, "0.207.0"));
        put(&state, "last-install.json", &pointer(A));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("unconfirmed", None, None, None, installed("0.205.0", WINDOW)));
    }

    #[test]
    fn design_a_later_newer_check_does_not_bypass_an_unconfirmed_install() {
        let state = state();
        put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, WINDOW, "0.207.0"));
        put(&state, &format!("runs/{C}.json"), &newer_check(C, 3000, "0.207.0", "0.208.0"));
        put(&state, "last-install.json", &pointer(A));
        seed_legacy_check_after_install(&state);
        assert_eq!(seen(&state), ("unconfirmed", None, None, None, Proven::Absent));
    }

    #[test]
    fn design_a_last_installed_pointer_to_a_missing_run_is_unreadable() {
        let state = state();
        put(&state, "last-install.json", &pointer(B));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("failed", None, Some("unreadable-result".into()), None, Proven::Unreadable));
    }

    #[test]
    fn design_a_last_installed_pointer_to_an_invalid_run_is_unreadable() {
        let state = state();
        put(&state, &format!("runs/{B}.json"), "{");
        put(&state, "last-install.json", &pointer(B));
        put(&state, "last-installed.json", &pointer(B));
        seed_legacy_success(&state, "0.207.0");
        assert_eq!(seen(&state), ("failed", None, Some("unreadable-result".into()), None, Proven::Unreadable));
    }

    // Design tests: an ambiguous or unorderable latest run is unknown. No install is offered, nothing current or ready is
    // invented, and the separately proven install stays as it is. They assert only what the projection must not claim,
    // since no word for an unknown latest run is approved. A misleading legacy 'available' is seeded so that a reader
    // that falls back to it offers an install, as the C4 control does where the latest run is known.

    /// The legacy files as if a check had found 0.208.0 on top of B's install.
    fn seed_legacy_available(state: &State) {
        put(state, "receipt.json", &legacy(WINDOW, "0.208.0", "installing", Some("available")));
        put(state, "applied.json", &legacy("0.205.0", WINDOW, "installed", None));
    }

    fn proven_b(state: &State) {
        put(state, &format!("runs/{B}.json"), &installed_run(B, 1000, "0.205.0", WINDOW));
        put(state, "last-install.json", &pointer(B));
        put(state, "last-installed.json", &pointer(B));
    }

    fn assert_unknown_latest(state: &State) {
        let (phase, version, _, offer, proven) = seen(state);
        assert_eq!((matches!(phase, "ready" | "current" | "available"), version, offer, proven), (false, None, None, installed("0.205.0", WINDOW)),
            "phase {phase} claims a latest run the record cannot order");
    }

    #[test]
    fn design_two_latest_checks_started_at_the_same_time_are_unknown() {
        // The two checks disagree and share one start. The run naming 0.208.0 sorts last by name, so a reader that
        // breaks the tie by file name picks it and offers an install.
        let state = state();
        proven_b(&state);
        put(&state, &format!("runs/{C}.json"), &run(C, "check", 3000, "check", "none", None, "no", WINDOW, WINDOW, None));
        put(&state, &format!("runs/{R}.json"), &newer_check(R, 3000, WINDOW, "0.208.0"));
        seed_legacy_available(&state);
        assert_unknown_latest(&state);
    }

    #[test]
    fn design_two_latest_checks_started_at_the_same_time_are_unknown_whichever_name_sorts_last() {
        let state = state();
        proven_b(&state);
        put(&state, &format!("runs/{C}.json"), &newer_check(C, 3000, WINDOW, "0.208.0"));
        put(&state, &format!("runs/{R}.json"), &run(R, "check", 3000, "check", "none", None, "no", WINDOW, WINDOW, None));
        seed_legacy_available(&state);
        assert_unknown_latest(&state);
    }

    #[test]
    fn design_an_unreadable_run_beside_an_older_newer_available_check_makes_the_latest_unknown() {
        // No pointer names the unreadable run, so its start is unknown and it may be the newest.
        let state = state();
        proven_b(&state);
        put(&state, &format!("runs/{C}.json"), &newer_check(C, 2000, WINDOW, "0.208.0"));
        put(&state, &format!("runs/{R}.json"), "{");
        seed_legacy_available(&state);
        assert_unknown_latest(&state);
    }

    /// A failure at install that the worker proved changed nothing, read as the newest run. Both pointers stay on the earlier
    /// proven install A because the worker leaves them as they were when it proves the package manager never started: busy
    /// reads as busy, and install as install. Neither offers the administrator install.
    #[test]
    fn a_busy_run_reads_as_busy_with_no_administrator_install() {
        let rows = [("busy", "busy"), ("install", "install")];
        for (code, reason) in rows {
            let state = state();
            put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, "0.205.0", WINDOW));
            put(&state, &format!("runs/{B}.json"), &run(B, "install", 2000, "install", "failed", Some(code), "no", WINDOW, "0.207.0", None));
            put(&state, "last-install.json", &pointer(A));
            put(&state, "last-installed.json", &pointer(A));
            let (view, _) = read(&state);
            assert_eq!((view.phase, view.reason.as_deref()), ("failed", Some(reason)), "{code}");
            assert!(!crate::linux_update_decide::resolve_starts(&view), "{code}: no administrator install");
        }
        println!("{} rows read", rows.len());
        assert_eq!(rows.len(), 2);
    }

    /// A is proven (last-installed names it); last-install names B, which ended failed busy (or install) with changed no. The
    /// worker pauses here: package-update's unresolved() (:79-84) is true whenever last-install names a run last-installed does
    /// not, whatever that run's file says, and the plain install and the timer's run then refuse unresolved (:361-362, :392-393).
    /// Showing failed busy would hide that pause, so the view is the pause and offers the administrator install.
    #[test]
    fn a_busy_run_named_by_last_install_alone_reads_as_the_pause() {
        let rows = ["busy", "install"];
        for code in rows {
            let state = state();
            put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, "0.205.0", WINDOW));
            put(&state, &format!("runs/{B}.json"), &run(B, "install", 2000, "install", "failed", Some(code), "no", WINDOW, "0.207.0", None));
            put(&state, "last-install.json", &pointer(B));
            put(&state, "last-installed.json", &pointer(A));
            let (view, _) = read(&state);
            assert_eq!((view.phase, view.unresolved), ("unconfirmed", Some(true)), "{code}");
            assert!(crate::linux_update_decide::resolve_starts(&view), "{code}: the administrator install is offered");
        }
        println!("{} rows read", rows.len());
        assert_eq!(rows.len(), 2);
    }

    /// An unended run file: waiting at the lock, or running at `stage`, where changed is maybe only at install.
    fn unended(id: &str, mode: &str, started: u64, state: &str, stage: &str) -> String {
        let changed = if stage == "install" { "maybe" } else { "no" };
        let candidate = if state == "waiting" { "null".to_owned() } else { "\"0.207.0\"".to_owned() };
        format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{id}\",\"mode\":\"{mode}\",\"started\":{started},\
\"state\":\"{state}\",\"stage\":\"{stage}\",\"outcome\":null,\"code\":null,\"changed\":\"{changed}\",\"installedBefore\":\"{WINDOW}\",\
\"candidate\":{candidate},\"installedAfter\":null,\"resolvedBy\":null,\"ended\":null}}")
    }

    /// The newest run B has not ended and no pointer names it, except in the paused row. A is the proven install before it. Each
    /// row gives B's unit answer, and may replace B's file from inside that answer, so the replacement lands after the unit read
    /// and before the second file read. Only a file still where the first read found it, read through the validated read, is
    /// shown by how far it got; a check says it couldn't check for updates. Row 16 reads B while a newer run D of the same unit
    /// is running with no file yet: B is still the newest published run, and the next read, once D's file is there, shows D.
    #[test]
    fn an_unended_run_whose_unit_is_not_running_it_reads_by_how_far_it_got() {
        let answer = |state: &str, id: &str| UnitAnswer::Read { active_state: state.into(), invocation_id: id.into() };
        let inactive = || answer("inactive", "");
        let ended_busy = run(B, "install", 2000, "install", "failed", Some("busy"), "no", WINDOW, "0.207.0", None);
        type Row = (&'static str, &'static str, &'static str, &'static str, UnitAnswer, Option<String>, bool,
            (&'static str, Option<&'static str>, Option<bool>, bool));
        let rows: Vec<Row> = vec![
            ("1 install waiting, unit inactive", "install", "waiting", "lock", inactive(), None, false, ("failed", Some("refused"), None, false)),
            ("2 install stopped at download", "install", "running", "download", inactive(), None, false, ("failed", Some("stopped-before-install"), None, false)),
            ("3 check waiting", "check", "waiting", "lock", inactive(), None, false, ("failed", Some("check-incomplete"), None, false)),
            ("4 check stopped at check", "check", "running", "check", inactive(), None, false, ("failed", Some("check-incomplete"), None, false)),
            ("5 scheduled waiting, unit failed", "scheduled", "waiting", "lock", answer("failed", ""), None, false, ("failed", Some("refused"), None, false)),
            ("6 control: install waiting, still running it", "install", "waiting", "lock", answer("activating", B), None, false, ("installing", None, None, false)),
            ("7 control: check at check, still running it", "check", "running", "check", answer("activating", B), None, false, ("installing", None, None, false)),
            ("8 control: install at install", "install", "running", "install", inactive(), None, false, ("unconfirmed", None, None, false)),
            ("9 control: install waiting, read failed", "install", "waiting", "lock", UnitAnswer::Failed, None, false, ("unconfirmed", None, None, false)),
            ("10 control: check waiting, read failed", "check", "waiting", "lock", UnitAnswer::Failed, None, false, ("unconfirmed", None, None, false)),
            ("11 replaced by another run's record", "install", "waiting", "lock", inactive(), Some(unended(C, "install", 2000, "waiting", "lock")), false, ("unconfirmed", None, None, false)),
            ("12 control: replaced by B's own record", "install", "waiting", "lock", inactive(), Some(unended(B, "install", 2000, "waiting", "lock")), false, ("failed", Some("refused"), None, false)),
            ("13 replaced by B past the lock", "install", "waiting", "lock", inactive(), Some(unended(B, "install", 2000, "running", "download")), false, ("unconfirmed", None, None, false)),
            ("14 replaced by B ended busy", "install", "waiting", "lock", inactive(), Some(ended_busy), false, ("unconfirmed", None, None, false)),
            ("15 control: paused, last-install names B", "install", "running", "verify", inactive(), None, true, ("unconfirmed", None, Some(true), true)),
            ("16 install waiting, a newer run D running with no file yet", "install", "waiting", "lock", answer("activating", D), None, false, ("failed", Some("refused"), None, false)),
        ];
        for (name, mode, file_state, stage, given, replace, paused, expected) in &rows {
            let state = state();
            put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, "0.205.0", WINDOW));
            put(&state, &format!("runs/{B}.json"), &unended(B, mode, 2000, file_state, stage));
            put(&state, "last-install.json", &pointer(if *paused { B } else { A }));
            put(&state, "last-installed.json", &pointer(A));
            let asked = std::cell::RefCell::new(Vec::new());
            let view = read_view(&state.0, WINDOW, || true, || false, |unit| {
                asked.borrow_mut().push(unit.to_owned());
                if let Some(text) = replace { put(&state, &format!("runs/{B}.json"), text); }
                given.clone()
            });
            let starts = crate::linux_update_decide::resolve_starts(&view);
            assert_eq!((view.phase, view.reason.as_deref(), view.unresolved, starts), *expected, "{name}");
            assert_eq!(asked.into_inner(), [format!("cotal-package-update@{mode}.service")], "{name}: B's own unit, asked once");
            // The view is about the newest published run, not whether an update is starting now: once D publishes its file, the
            // next read shows D, installing while its unit runs it.
            if name.starts_with("16 ") {
                put(&state, &format!("runs/{D}.json"), &unended(D, "install", 3000, "waiting", "lock"));
                let asked = std::cell::RefCell::new(Vec::new());
                let next = read_view(&state.0, WINDOW, || true, || false, |unit| { asked.borrow_mut().push(unit.to_owned()); answer("activating", D) });
                assert_eq!((next.phase, next.version.as_deref(), next.reason.as_deref(), next.unresolved), ("installing", None, None, None), "{name}: the next read");
                assert_eq!(asked.into_inner(), ["cotal-package-update@install.service"], "{name}: the next read asks D's unit once");
            }
        }
        println!("{} rows read", rows.len());
        assert_eq!(rows.len(), 16);
    }

    /// A legacy receipt has no changed field, so naming busy proves nothing: it reads with no reason, as an unknown legacy reason
    /// does. Control: the same receipt naming install keeps it.
    #[test]
    fn a_legacy_busy_receipt_is_not_trusted_as_busy() {
        let rows = [("busy", None), ("install", Some("install"))];
        for (reason, want) in rows {
            let state = state();
            put(&state, "receipt.json", &legacy(WINDOW, "0.207.0", "failed", Some(reason)));
            let (view, _) = read(&state);
            assert_eq!((view.phase, view.reason.as_deref()), ("failed", want), "{reason}");
        }
        println!("{} rows read", rows.len());
        assert_eq!(rows.len(), 2);
    }
}
