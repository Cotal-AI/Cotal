//! The Linux package updater's reads of its state folder, given the folder. linux_update.rs admits the app and passes
//! its fixed folder; nothing here chooses a path.
use crate::linux_update_decide::{decide, policy_word, Policy, StatRead, LEGACY_FAILURE_REASONS};
use crate::linux_update_record::{read_pointer, read_run, read_runs, unit_name, Pointer, Reconciled, Run, UnitAnswer, FAILED_RUN_CODES};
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
/// ended is reconciled through `unit`; only a dead lock waiter can need answers from the other modes. `job_running` serves the legacy receipt.
pub(crate) fn read_view(state: &Path, current: &str, admitted: impl FnOnce() -> bool, job_running: impl FnOnce() -> bool,
    unit: impl Fn(&str) -> UnitAnswer) -> UpdateView {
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
    read_applied_with(state, read_pointer)
}

fn read_applied_with(state: &Path, read: impl Fn(&Path) -> Pointer) -> Result<Option<Receipt>, String> {
    if !has_record(state) { return update_receipt::read(state.join("applied.json").as_path()); }
    last_installed(state, &read).map(|run| run.map(|run| proven(&run))).map_err(|()| UNREADABLE.into())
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

/// A pointer can name a verified install before its ended record is committed. Until then there is no applied receipt.
fn last_installed(state: &Path, read: &impl Fn(&Path) -> Pointer) -> Result<Option<Run>, ()> {
    let (proof, attempt) = install_pointers(state, read);
    installed_named_by(state, proof, &attempt)
}

/// Read in reverse publication order so a proof cannot be combined with an attempt older than that proof.
fn install_pointers(state: &Path, read: &impl Fn(&Path) -> Pointer) -> (Pointer, Pointer) {
    let proof = read(&state.join("last-installed.json"));
    (proof, read(&state.join("last-install.json")))
}

fn installed_named_by(state: &Path, pointer: Pointer, attempt: &Pointer) -> Result<Option<Run>, ()> {
    match pointer {
        Pointer::Absent => Ok(None),
        Pointer::Names(run) => match read_run(state, &run) {
            Ok(run) if run.installed() => Ok(Some(run)),
            Ok(run) if run.ended.is_none() && run.at_install() && matches!(attempt, Pointer::Names(_)) => Ok(None),
            _ => Err(()),
        },
        Pointer::Invalid | Pointer::Unknown => Err(()),
    }
}

fn proven(run: &Run) -> Receipt {
    Receipt { schema: 1, from: run.installed_before.clone().unwrap_or_default(), target: run.installed_after.clone().unwrap_or_default(),
        phase: "installed".into(), reopen: false, relaunch_pending: false, reason: None, code: None, outcome: None, blocking: None,
        continuity: None, handover_until: None }
}

fn unreadable() -> UpdateView { phase_view("failed", None, Some(UNREADABLE)) }

fn paused() -> UpdateView {
    let mut view = phase_view("unconfirmed", None, None);
    view.unresolved = Some(true);
    view
}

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
fn record_view(state: &Path, current: &str, unit: impl Fn(&str) -> UnitAnswer) -> UpdateView {
    record_view_with(state, current, unit, read_pointer)
}

/// Inject the pointer reader so tests can give a read failure even when they run as root.
pub(crate) fn record_view_with(state: &Path, current: &str, unit: impl Fn(&str) -> UnitAnswer, read: impl Fn(&Path) -> Pointer)
    -> UpdateView {
    record_view_from(state, current, &unit, &read, None)
}

/// A stopped unit answer only applies to the run and mode it named. A lock waiter gets one more pass after checking the other units.
fn record_view_from(state: &Path, current: &str, unit: &impl Fn(&str) -> UnitAnswer, read: &impl Fn(&Path) -> Pointer,
    reread: Option<(&Run, bool, Option<bool>)>) -> UpdateView {
    // The window shows the pause only when it can see the worker's own reason itself: a pointer file present and not one exact
    // pointer. A pointer the app could not read is unknown and shows the unreadable result below, never a pause; so does a
    // pointer that reads but names a run that does not.
    let (last_installed, last_install) = install_pointers(state, read);
    if matches!(last_install, Pointer::Invalid) || matches!(last_installed, Pointer::Invalid) {
        return paused();
    }
    let matching_pointers = matches!((&last_install, &last_installed), (Pointer::Names(attempt), Pointer::Names(proof)) if attempt == proof);
    let Ok(proven) = installed_named_by(state, last_installed, &last_install) else { return unreadable() };
    let pending = match last_install {
        Pointer::Absent => None,
        Pointer::Names(run) if proven.as_ref().is_some_and(|proven| proven.run == run) => None,
        Pointer::Names(run) => Some(run),
        Pointer::Invalid | Pointer::Unknown => return unreadable(),
    };
    let Ok(runs) = read_runs(state) else { return unreadable() };
    if let Some(id) = pending {
        let run = runs.iter().find(|run| run.run == id);
        if let Some(run) = run.filter(|run| run.ended.is_none() || run.installed()) {
            // Only a matching uncommitted proof identifies the commit window independent of a later waiter.
            if run.ended.is_none() && !matching_pointers {
                let Ok(newest) = latest(&runs) else { return unreadable() };
                if newest.is_some_and(|newest| newest.run != id) { return paused(); }
            }
            if reread.is_none() { return unended_view(state, current, run, unit, read, true); }
        }
        return paused();
    }
    let Ok(latest) = latest(&runs) else {
        return if matches!(reread, Some((_, true, _))) { phase_view("unconfirmed", None, None) } else { unreadable() };
    };
    let Some(latest) = latest else { return phase_view(if reread.is_some() { "unconfirmed" } else { "idle" }, None, None) };
    if let Some((original, _, _)) = reread {
        if latest.run != original.run || latest.mode() != original.mode() || latest.started != original.started {
            return phase_view("unconfirmed", None, None);
        }
    }
    if latest.ended.is_none() {
        return match reread {
            Some((original, true, None)) if latest.waiting() => {
                let other_can_run = ["check", "install", "admin-install", "scheduled"].iter()
                    .any(|mode| *mode != latest.mode() && !unit(&unit_name(mode)).stopped());
                record_view_from(state, current, unit, read, Some((original, true, Some(other_can_run))))
            }
            Some((_, true, other_can_run)) => stopped_view(latest, &runs, other_can_run.unwrap_or(false)),
            Some((_, false, _)) => phase_view("unconfirmed", None, None),
            None => unended_view(state, current, latest, unit, read, false),
        };
    }
    let mut view = latest_view(latest, current);
    view.checked_at = latest.ended;
    view
}

/// A pending install shows as installing only while its own invocation is active.
fn active_view(run: &Run, answer: &UnitAnswer) -> UpdateView {
    match run.reconcile_answer(answer) {
        Reconciled::InProgress => phase_view("installing", run.candidate.clone(), None),
        _ => phase_view("unconfirmed", None, None),
    }
}

fn unended_view(state: &Path, current: &str, run: &Run, unit: &impl Fn(&str) -> UnitAnswer, read: &impl Fn(&Path) -> Pointer,
    pending: bool) -> UpdateView {
    let answer = run.unit_answer(unit);
    let active = active_view(run, &answer);
    let stopped = answer.stopped_run(&run.run);
    if active.phase == "installing" || !pending && !stopped { return active; }
    // The final write can race the unit read. Reread the full record before interpreting the answer.
    record_view_from(state, current, unit, read, Some((run, stopped, None)))
}

fn stopped_view(run: &Run, runs: &[Run], other_can_run: bool) -> UpdateView {
    if run.at_install() || runs.iter().any(|other| other.run != run.run && other.ended.is_none() && other.mode() == run.mode())
        || (run.waiting() && (other_can_run || runs.iter().any(|other| other.run != run.run && other.ended.is_none() && other.at_install()))) {
        return phase_view("unconfirmed", None, None);
    }
    phase_view("failed", None, Some(if run.is_check() { "check-incomplete" } else { "stopped" }))
}

/// The newest run by start. Two runs that share the newest start cannot be ordered, so the newest is unknown (Err).
fn latest(runs: &[Run]) -> Result<Option<&Run>, ()> {
    let Some(newest) = runs.iter().map(|run| run.started).max() else { return Ok(None) };
    let mut at = runs.iter().filter(|run| run.started == newest);
    match (at.next(), at.next()) { (Some(run), None) => Ok(Some(run)), _ => Err(()) }
}

/// What the newest run means for a window running `current`, by the same decision the legacy result used.
fn latest_view(run: &Run, current: &str) -> UpdateView {
    let as_receipt = |phase: &str, target: Option<&String>, reason: Option<&str>| target.map(|target| Receipt {
        phase: phase.into(), target: target.clone(), reason: reason.map(Into::into), ..proven(run) });
    let receipt = match (run.outcome.as_deref(), run.code.as_deref()) {
        (Some("none"), _) => as_receipt("installed", run.installed_before.as_ref(), None),
        (Some("installed"), _) => as_receipt("installed", run.installed_after.as_ref(), None),
        (Some("newer-available"), _) => as_receipt("installing", run.candidate.as_ref(), Some("available")),
        // A refusal sends its own code, which the record closes to opted-out, held and unresolved. An unresolved refusal is read
        // here only when both pointers read now and no install is pending. That doesn't say why the worker refused: the earlier
        // install may still have been running, or a pointer may not have read.
        (Some("refused"), code) => return phase_view("failed", None, code),
        (Some("interrupted"), _) => return phase_view("failed", None, Some("interrupted")),
        // A check that recorded its own end before it finished never reached an install, so it says only that it couldn't check.
        (Some("failed"), Some("lock-wait" | "stopped")) if run.is_check() => return phase_view("failed", None, Some("check-incomplete")),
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

    /// Publish the new attempt and proof after the reader takes its first pointer observation.
    fn during_pointer_read(state: &State, prior: bool, write: bool) -> impl Fn(&Path) -> super::Pointer + '_ {
        use std::cell::Cell;
        if prior {
            put(state, &format!("runs/{A}.json"), &installed_run(A, 1000, "0.205.0", WINDOW));
            put(state, "last-install.json", &pointer(A));
            put(state, "last-installed.json", &pointer(A));
        }
        let first = Cell::new(true);
        move |path| {
            let result = super::read_pointer(path);
            if first.replace(false) && write {
                put(state, &format!("runs/{B}.json"), &unended(B, "admin-install", 2000, "running", "install"));
                put(state, "last-install.json", &pointer(B));
                put(state, "last-installed.json", &pointer(B));
            }
            result
        }
    }

    #[test]
    fn the_first_install_can_publish_both_pointers_during_a_read() {
        for write in [false, true] {
            let state = state();
            let read = during_pointer_read(&state, false, write);
            let view = super::record_view_with(&state.0, WINDOW, |_| UnitAnswer::Read {
                active_state: "activating".into(), invocation_id: B.into(),
            }, read);
            assert_eq!((view.phase, view.unresolved), (if write { "installing" } else { "idle" }, None));

            let state = self::state();
            // A waiting record opts into the run reader before either pointer exists.
            put(&state, &format!("runs/{B}.json"), &unended(B, "admin-install", 2000, "waiting", "lock"));
            let read = during_pointer_read(&state, false, write);
            assert!(super::read_applied_with(&state.0, read).unwrap().is_none());
        }
    }

    #[test]
    fn a_new_install_published_during_a_read_supplies_the_active_unit() {
        for write in [false, true] {
            let state = state();
            let read = during_pointer_read(&state, true, write);
            let asked = std::cell::RefCell::new(Vec::new());
            let view = super::record_view_with(&state.0, WINDOW, |unit| {
                asked.borrow_mut().push(unit.to_owned());
                UnitAnswer::Read { active_state: "activating".into(), invocation_id: B.into() }
            }, read);
            assert_eq!((view.phase, view.unresolved), (if write { "installing" } else { "current" }, None));
            assert_eq!(asked.into_inner(), if write { vec!["cotal-package-update@admin-install.service"] } else { vec![] });

            let state = self::state();
            let read = during_pointer_read(&state, true, write);
            let applied = super::read_applied_with(&state.0, read).unwrap().unwrap();
            assert_eq!(applied.target, WINDOW, "the proof read before publication still names A");
        }
    }

    /// B, the newest run, either recorded its own end before stage install (failed lock-wait or stopped, changed no) or never
    /// ended. A recorded end reads as the record says, and a check's as that it couldn't check, with the unit never asked; a run
    /// that never ended reads as today. A is the proven install before it; row 8 has last-install name B, the worker's pause.
    #[test]
    fn a_run_that_recorded_its_own_end_before_install_reads_as_its_record() {
        let answer = |state: &str, id: &str| UnitAnswer::Read { active_state: state.into(), invocation_id: id.into() };
        let inactive = || answer("inactive", "");
        let ended = |mode: &str, stage: &str, code: &str| run(B, mode, 2000, stage, "failed", Some(code), "no", WINDOW, "0.207.0", None);
        type Row = (&'static str, String, UnitAnswer, bool, (&'static str, Option<&'static str>, Option<bool>, bool), usize);
        let rows: Vec<Row> = vec![
            ("1 install ended lock-wait", ended("install", "lock", "lock-wait"), inactive(), false, ("failed", Some("lock-wait"), None, false), 0),
            ("2 install ended stopped at download", ended("install", "download", "stopped"), inactive(), false, ("failed", Some("stopped"), None, false), 0),
            ("3 check ended stopped at check", ended("check", "check", "stopped"), inactive(), false, ("failed", Some("check-incomplete"), None, false), 0),
            ("4 check ended lock-wait", ended("check", "lock", "lock-wait"), inactive(), false, ("failed", Some("check-incomplete"), None, false), 0),
            ("5 control: install waiting, not ended", unended(B, "install", 2000, "waiting", "lock"), inactive(), false, ("unconfirmed", None, None, false), 1),
            ("6 control: install at download, not ended, unit failed", unended(B, "install", 2000, "running", "download"), answer("failed", ""), false,
                ("unconfirmed", None, None, false), 1),
            ("7 control: install waiting, its unit running it", unended(B, "install", 2000, "waiting", "lock"), answer("activating", B), false,
                ("installing", None, None, false), 1),
            ("8 control: paused, last-install names B, ended stopped at verify", ended("install", "verify", "stopped"), inactive(), true,
                ("unconfirmed", None, Some(true), true), 0),
            ("9 control: install ended failed network", ended("install", "download", "network"), inactive(), false, ("failed", Some("network"), None, false), 0),
        ];
        for (name, b, given, paused, expected, asks) in &rows {
            let state = state();
            put(&state, &format!("runs/{A}.json"), &installed_run(A, 1000, "0.205.0", WINDOW));
            put(&state, &format!("runs/{B}.json"), b);
            put(&state, "last-install.json", &pointer(if *paused { B } else { A }));
            put(&state, "last-installed.json", &pointer(A));
            let asked = std::cell::RefCell::new(Vec::new());
            let view = read_view(&state.0, WINDOW, || true, || false, |unit| { asked.borrow_mut().push(unit.to_owned()); given.clone() });
            let starts = crate::linux_update_decide::resolve_starts(&view);
            assert_eq!((view.phase, view.reason.as_deref(), view.unresolved, starts), *expected, "{name}");
            assert_eq!(asked.into_inner().len(), *asks, "{name}: units asked");
        }
        println!("{} rows read", rows.len());
        assert_eq!(rows.len(), 9);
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
