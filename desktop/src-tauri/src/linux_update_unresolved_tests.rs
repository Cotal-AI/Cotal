//! The window's `unresolved` field, against the worker's gate. The worker refuses an install when last-install.json names a
//! run other than last-installed.json's and that run did not end installed (only a pointer proves an install). The window
//! words the pause from the same predicate and from nothing else: the field is display only, and the worker's gate stays
//! the only enforcement. Three states from the same files: a run stopped before the install command (equal pointers, the
//! latest run never ended), the gated state, and a proven install. The landed reader tests in linux_update_read.rs are not
//! touched.
use crate::linux_update_read::read_view;
use crate::linux_update_record::UnitAnswer;
use crate::update_view::UpdateView;
use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}};

const WINDOW: &str = "0.206.0";
const P: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const U: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/// A folder this test created, removed when the test ends.
struct State(PathBuf);
impl Drop for State {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

fn state() -> State {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("cotal-linux-unresolved-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir_all(dir.join("runs")).unwrap();
    State(dir)
}

fn put(state: &State, name: &str, text: &str) { fs::write(state.0.join(name), text).unwrap(); }

fn pointer(id: &str) -> String { format!("{{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"{id}\"}}") }

/// P: an install that ended installed, 0.205.0 to the window's version.
fn proven(id: &str, started: u64) -> String {
    format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{id}\",\"mode\":\"scheduled\",\"started\":{started},\
\"state\":\"ended\",\"stage\":\"install\",\"outcome\":\"installed\",\"code\":null,\"changed\":\"yes\",\"installedBefore\":\"0.205.0\",\
\"candidate\":\"{WINDOW}\",\"installedAfter\":\"{WINDOW}\",\"resolvedBy\":null,\"ended\":{}}}", started + 1)
}

/// A run that never ended, at `stage`: at install it may have changed the system; before it nothing was installed.
fn running(id: &str, started: u64, stage: &str) -> String {
    let changed = if stage == "install" { "maybe" } else { "no" };
    format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{id}\",\"mode\":\"scheduled\",\"started\":{started},\
\"state\":\"running\",\"stage\":\"{stage}\",\"outcome\":null,\"code\":null,\"changed\":\"{changed}\",\"installedBefore\":\"{WINDOW}\",\
\"candidate\":\"0.207.0\",\"installedAfter\":null,\"resolvedBy\":null,\"ended\":null}}")
}

fn view(state: &State) -> UpdateView { read_view(&state.0, WINDOW, || true, || false, |_| UnitAnswer::Read { active_state: "inactive".into(), invocation_id: String::new() }) }

/// The field as it crosses to the window: present and true, or absent (never false, so an older reader's JSON is unchanged).
fn unresolved(view: &UpdateView) -> Option<bool> {
    serde_json::to_value(view).unwrap().get("unresolved").map(|value| value.as_bool().expect("unresolved is a boolean"))
}

#[test]
fn a_run_stopped_before_the_install_command_is_unconfirmed_but_not_unresolved() {
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "download"));
    put(&state, "last-install.json", &pointer(P));
    put(&state, "last-installed.json", &pointer(P));
    let view = view(&state);
    assert_eq!((view.phase, unresolved(&view)), ("unconfirmed", None), "the gate lets the next install through here");
}

#[test]
fn an_install_the_last_install_pointer_names_and_no_pointer_proves_is_unresolved() {
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(P));
    let view = view(&state);
    assert_eq!((view.phase, unresolved(&view)), ("unconfirmed", Some(true)), "the gate refuses here");
}

#[test]
fn an_install_that_ended_installed_with_a_lagging_last_installed_pointer_is_unresolved() {
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, &format!("runs/{U}.json"), &proven(U, 2000));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(P));
    let view = view(&state);
    assert_eq!((view.phase, unresolved(&view)), ("unconfirmed", Some(true)), "only a pointer proves an install");
}

/// Between the worker's two writes after a verified install: last-install names U, U's run ended installed, and last-installed
/// still names P. Only a unit answer that U is still running (activating, with U's invocation id) reads as installing; every
/// other answer keeps the pause. The unit is asked once, about U's own mode.
#[test]
fn an_installed_run_whose_unit_is_still_running_reads_installing_until_its_pointer_is_written() {
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, &format!("runs/{U}.json"), &proven(U, 2000));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(P));
    let answer = |state: &str, id: &str| UnitAnswer::Read { active_state: state.into(), invocation_id: id.into() };
    let rows = [
        ("activating with U", answer("activating", U), ("installing", Some(WINDOW), None)),
        ("inactive", answer("inactive", ""), ("unconfirmed", None, Some(true))),
        ("activating with another run", answer("activating", P), ("unconfirmed", None, Some(true))),
        ("a failed read", UnitAnswer::Failed, ("unconfirmed", None, Some(true))),
    ];
    for (name, given, expected) in &rows {
        let asked = std::cell::RefCell::new(Vec::new());
        let view = read_view(&state.0, WINDOW, || true, || false, |unit| { asked.borrow_mut().push(unit.to_owned()); given.clone() });
        assert_eq!((view.phase, view.version.as_deref(), unresolved(&view)), *expected, "{name}");
        assert_eq!(asked.into_inner(), ["cotal-package-update@scheduled.service"], "{name}: the unit is asked once, about U's mode");
    }
    println!("{} rows read", rows.len());
    assert_eq!(rows.len(), 4);
}

/// The worker stamps a run's start before it takes its lock, so a check can share the pending install's start. The install that
/// ended installed is found by last-install's id, so the tie does not hide it; a pending run that has not ended still goes
/// through the newest run, where the tie reads unreadable.
#[test]
fn an_installed_run_is_found_by_its_pointer_when_another_run_shares_its_start() {
    const C: &str = "cccccccccccccccccccccccccccccccc";
    const V: &str = "dddddddddddddddddddddddddddddddd";
    let check_none = format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{C}\",\"mode\":\"check\",\"started\":2000,\
\"state\":\"ended\",\"stage\":\"check\",\"outcome\":\"none\",\"code\":null,\"changed\":\"no\",\"installedBefore\":\"{WINDOW}\",\
\"candidate\":\"{WINDOW}\",\"installedAfter\":null,\"resolvedBy\":null,\"ended\":2001}}");
    let answer = |state: &str, id: &str| UnitAnswer::Read { active_state: state.into(), invocation_id: id.into() };
    let unit = ["cotal-package-update@scheduled.service"];
    let rows: [(&str, &str, UnitAnswer, (&str, Option<&str>, Option<bool>, Option<&str>), &[&str]); 3] = [
        ("T1", U, answer("activating", U), ("installing", Some(WINDOW), None, None), &unit),
        ("T2", U, answer("inactive", ""), ("unconfirmed", None, Some(true), None), &unit),
        ("T3", V, answer("activating", V), ("failed", None, None, Some("unreadable-result")), &[]),
    ];
    for (name, pending, given, expected, asked_about) in &rows {
        let state = state();
        put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
        put(&state, &format!("runs/{C}.json"), &check_none);
        if *pending == U { put(&state, &format!("runs/{U}.json"), &proven(U, 2000)); } else { put(&state, &format!("runs/{V}.json"), &running(V, 2000, "install")); }
        put(&state, "last-install.json", &pointer(pending));
        put(&state, "last-installed.json", &pointer(P));
        let asked = std::cell::RefCell::new(Vec::new());
        let view = read_view(&state.0, WINDOW, || true, || false, |unit| { asked.borrow_mut().push(unit.to_owned()); given.clone() });
        assert_eq!((view.phase, view.version.as_deref(), unresolved(&view), view.reason.as_deref()), *expected, "{name}");
        assert_eq!(asked.into_inner(), *asked_about, "{name}: the units asked");
    }
    println!("{} rows read", rows.len());
    assert_eq!(rows.len(), 3);
}

#[test]
fn control_a_proven_install_is_not_unresolved() {
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, "last-install.json", &pointer(P));
    put(&state, "last-installed.json", &pointer(P));
    let view = view(&state);
    assert_ne!(view.phase, "unconfirmed");
    assert_eq!(unresolved(&view), None);
}

#[test]
fn matching_pointers_wait_for_the_ended_install_record() {
    let answer = |state: &str, id: &str| UnitAnswer::Read { active_state: state.into(), invocation_id: id.into() };
    let state = state();
    let file = format!("runs/{U}.json");
    put(&state, &file, &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(U));
    let active = read_view(&state.0, WINDOW, || true, || false, |_| answer("activating", U));
    assert_eq!((active.phase, unresolved(&active)), ("installing", None));
    assert!(crate::linux_update_read::read_applied(&state.0).unwrap().is_none());
    let stopped = view(&state);
    assert_eq!((stopped.phase, unresolved(&stopped)), ("unconfirmed", Some(true)));
    let ended = read_view(&state.0, WINDOW, || true, || false, |_| {
        put(&state, &file, &proven(U, 2000));
        answer("inactive", U)
    });
    assert_eq!((ended.phase, unresolved(&ended)), ("current", None));
}

#[test]
fn administrator_install_can_follow_an_uncommitted_install() {
    const V: &str = "dddddddddddddddddddddddddddddddd";
    let state = state();
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "install"));
    let admin = running(V, 3000, "install").replace("\"scheduled\"", "\"admin-install\"");
    put(&state, &format!("runs/{V}.json"), &admin);
    put(&state, "last-install.json", &pointer(V));
    put(&state, "last-installed.json", &pointer(U));
    let active = read_view(&state.0, WINDOW, || true, || false, |unit| {
        assert_eq!(unit, "cotal-package-update@admin-install.service");
        UnitAnswer::Read { active_state: "activating".into(), invocation_id: V.into() }
    });
    assert_eq!((active.phase, unresolved(&active)), ("installing", None));
    let failed = admin.replace("\"running\"", "\"ended\"").replace("\"outcome\":null", "\"outcome\":\"failed\"")
        .replace("\"code\":null", "\"code\":\"install\"").replace("\"ended\":null", "\"ended\":3001");
    put(&state, &format!("runs/{V}.json"), &failed);
    let paused = view(&state);
    assert_eq!((paused.phase, unresolved(&paused)), ("unconfirmed", Some(true)));
    assert!(crate::linux_update_read::read_applied(&state.0).unwrap().is_none());
}

#[test]
fn finishing_during_the_unit_read_still_checks_the_full_run_set() {
    let state = state();
    let file = format!("runs/{U}.json");
    put(&state, &file, &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(U));
    let view = read_view(&state.0, WINDOW, || true, || false, |_| {
        put(&state, &file, &proven(U, 2000));
        put(&state, &format!("runs/{P}.json"), "{");
        UnitAnswer::Read { active_state: "inactive".into(), invocation_id: U.into() }
    });
    assert_eq!((view.phase, view.reason.as_deref()), ("failed", Some("unreadable-result")));
}

#[test]
fn finishing_during_the_unit_query_does_not_add_a_pause_to_a_newer_run() {
    let state = state();
    let file = format!("runs/{U}.json");
    put(&state, &file, &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(U));
    assert_eq!(unresolved(&view(&state)), Some(true), "the worker still has a pending install");
    let after = read_view(&state.0, WINDOW, || true, || false, |_| {
        put(&state, &file, &proven(U, 2000));
        put(&state, &format!("runs/{P}.json"), &running(P, 3000, "download"));
        UnitAnswer::Read { active_state: "inactive".into(), invocation_id: U.into() }
    });
    assert_eq!((after.phase, unresolved(&after)), ("unconfirmed", None));
}

#[test]
fn only_the_matching_stopped_unit_proves_a_run_stopped_on_reread() {
    for (answer, expected) in [(UnitAnswer::Failed, ("unconfirmed", None)),
        (UnitAnswer::Read { active_state: "inactive".into(), invocation_id: P.into() }, ("unconfirmed", None)),
        (UnitAnswer::Read { active_state: "inactive".into(), invocation_id: U.into() }, ("failed", Some("stopped")))] {
        let state = state();
        put(&state, &format!("runs/{U}.json"), &running(U, 2000, "download"));
        put(&state, "last-install.json", &pointer(U));
        let after = read_view(&state.0, WINDOW, || true, || false, |_| {
            fs::remove_file(state.0.join("last-install.json")).unwrap();
            answer.clone()
        });
        assert_eq!((after.phase, after.reason.as_deref()), expected);
    }
}

#[test]
fn an_uncommitted_proof_without_an_attempt_pointer_is_unreadable() {
    let state = state();
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "install"));
    put(&state, "last-installed.json", &pointer(U));
    let damaged = view(&state);
    assert_eq!((damaged.phase, damaged.reason.as_deref()), ("failed", Some("unreadable-result")));
    assert!(crate::linux_update_read::read_applied(&state.0).is_err());
    put(&state, "last-install.json", &pointer(U));
    assert_eq!(unresolved(&view(&state)), Some(true));
    assert!(crate::linux_update_read::read_applied(&state.0).unwrap().is_none());
}

#[test]
fn an_uncommitted_install_is_visible_beside_a_newer_or_tied_check() {
    let state = state();
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    put(&state, "last-installed.json", &pointer(U));
    let shown = || read_view(&state.0, WINDOW, || true, || false, |_| {
        UnitAnswer::Read { active_state: "activating".into(), invocation_id: U.into() }
    });
    assert_eq!(shown().phase, "installing", "control without a waiter");
    for started in [3000, 2000] {
        let waiter = running(P, started, "check").replace("\"scheduled\"", "\"check\"");
        put(&state, &format!("runs/{P}.json"), &waiter);
        let active = shown();
        assert_eq!((active.phase, unresolved(&active)), ("installing", None), "check start {started}");
    }
}

/// The worker pauses when either pointer file does not read as one pointer (a symlink, malformed or not a file), and only the
/// administrator's install passes, so the window offers it. A pointer that reads but names a missing run is the landed reader
/// tests' unreadable result and is not touched here. Controls: equal readable pointers, and a pending install still running.
#[test]
fn a_pointer_file_that_does_not_read_is_unresolved_whichever_pointer_it_is() {
    for name in ["last-install.json", "last-installed.json"] {
        let forms: [(&str, fn(&State, &str)); 3] = [
            ("malformed", |state, name| put(state, name, "{")),
            ("a folder", |state, name| fs::create_dir(state.0.join(name)).unwrap()),
            ("a symlink", |state, name| {
                put(state, "elsewhere.json", &pointer(P));
                #[cfg(unix)] std::os::unix::fs::symlink(state.0.join("elsewhere.json"), state.0.join(name)).unwrap();
                #[cfg(not(unix))] fs::create_dir(state.0.join(name)).unwrap();
            }),
        ];
        for (form, seed) in forms {
            let state = state();
            put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
            put(&state, "last-install.json", &pointer(P));
            put(&state, "last-installed.json", &pointer(P));
            fs::remove_file(state.0.join(name)).unwrap();
            seed(&state, name);
            let view = view(&state);
            assert_eq!((view.phase, unresolved(&view)), ("unconfirmed", Some(true)), "{name} as {form}");
        }
    }
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, "last-install.json", &pointer(P));
    put(&state, "last-installed.json", &pointer(P));
    let equal = view(&state);
    assert_eq!(unresolved(&equal), None, "control: equal readable pointers");
    put(&state, &format!("runs/{U}.json"), &running(U, 2000, "install"));
    put(&state, "last-install.json", &pointer(U));
    let live = read_view(&state.0, WINDOW, || true, || false,
        |_| UnitAnswer::Read { active_state: "activating".into(), invocation_id: U.into() });
    assert_eq!((live.phase, unresolved(&live)), ("installing", None), "control: a pending install whose unit is running");
}

/// Install as administrator starts the administrator install while the updater's own view says installs are paused, and while
/// the app cannot read the updater's record; nothing else starts it.
#[test]
fn the_resolve_command_starts_the_administrator_install_only_while_paused_or_unreadable() {
    let view = |phase: &'static str, reason: Option<&str>, unresolved: Option<bool>| {
        let mut view = UpdateView::disabled();
        view.phase = phase;
        view.reason = reason.map(Into::into);
        view.unresolved = unresolved;
        view
    };
    assert!(crate::linux_update_decide::resolve_starts(&view("unconfirmed", None, Some(true))), "control: paused");
    assert!(crate::linux_update_decide::resolve_starts(&view("failed", Some("unreadable-result"), None)), "unreadable result");
    for phase in ["idle", "current", "available", "installing", "failed", "unconfirmed", "unconfigured"] {
        assert!(!crate::linux_update_decide::resolve_starts(&view(phase, None, None)), "{phase} starts nothing");
    }
    for reason in ["interrupted", "locked", "network", "signature", "metadata", "install", "unsupported"] {
        assert!(!crate::linux_update_decide::resolve_starts(&view("failed", Some(reason), None)), "failed {reason} starts nothing");
    }
}

/// From a pointer the app cannot read it can say neither paused nor not paused, so the view claims nothing (the unreadable result,
/// not unresolved) and leaves the administrator path open: the worker reads the record as root and decides. A pointer the app
/// reads as Invalid is the worker's own reason to pause, whatever the other one is. The reads are injected, so this holds as
/// root too. Control: the real reads of the same files.
#[test]
fn a_pointer_the_app_cannot_read_claims_nothing_and_leaves_the_administrator_path() {
    use crate::linux_update_decide::resolve_starts;
    use crate::linux_update_read::record_view_with;
    use crate::linux_update_record::{read_pointer, Pointer};
    use std::path::Path;
    let state = state();
    put(&state, &format!("runs/{P}.json"), &proven(P, 1000));
    put(&state, "last-install.json", &pointer(P));
    put(&state, "last-installed.json", &pointer(P));
    let unit = |_: &str| UnitAnswer::Read { active_state: "inactive".into(), invocation_id: String::new() };
    let is = |path: &Path, name: &str| path.file_name() == Some(std::ffi::OsStr::new(name));
    for name in ["last-install.json", "last-installed.json"] {
        let unknown = record_view_with(&state.0, WINDOW, unit, |path: &Path| if is(path, name) { Pointer::Unknown } else { read_pointer(path) });
        assert_eq!((unknown.phase, unknown.reason.as_deref(), unresolved(&unknown)), ("failed", Some("unreadable-result"), None), "{name} unknown");
        assert!(resolve_starts(&unknown), "{name} unknown leaves the administrator path");
    }
    for (unknown, invalid) in [("last-install.json", "last-installed.json"), ("last-installed.json", "last-install.json")] {
        let view = record_view_with(&state.0, WINDOW, unit,
            |path: &Path| if is(path, unknown) { Pointer::Unknown } else if is(path, invalid) { Pointer::Invalid } else { read_pointer(path) });
        assert_eq!((view.phase, unresolved(&view)), ("unconfirmed", Some(true)), "{unknown} unknown, {invalid} invalid: paused");
    }
    let control = record_view_with(&state.0, WINDOW, unit, read_pointer);
    assert_ne!(control.phase, "failed", "control: the real reads");
    assert_eq!(unresolved(&control), None, "control: the real reads");
    assert!(!resolve_starts(&control), "control: the real reads start nothing");
}

/// A legacy result file the app cannot read is the updater's record it cannot read, as a pointer is: the closed unreadable
/// reason, the policy kept, and the administrator path open. Malformed bytes, never file modes, so it asserts as root too.
/// Control: a valid legacy result in the same folder is current and starts nothing.
#[test]
fn a_legacy_result_the_app_cannot_read_is_the_unreadable_record_with_the_administrator_path() {
    use crate::linux_update_decide::resolve_starts;
    let state = state();
    fs::remove_dir(state.0.join("runs")).unwrap();
    put(&state, "receipt.json", "{");
    assert!(crate::update_receipt::read(&state.0.join("receipt.json")).is_err(), "premise: the legacy result does not read");
    let unreadable = view(&state);
    assert_eq!((unreadable.phase, unreadable.reason.as_deref(), unresolved(&unreadable)), ("failed", Some("unreadable-result"), None));
    assert_eq!(unreadable.policy, Some("on"), "the policy is kept");
    assert!(resolve_starts(&unreadable), "the administrator path is open");
    put(&state, "receipt.json", &format!("{{\"schema\":1,\"from\":\"0.205.0\",\"target\":\"{WINDOW}\",\"phase\":\"installed\",\"reopen\":false,\"reason\":null}}"));
    assert!(matches!(crate::update_receipt::read(&state.0.join("receipt.json")), Ok(Some(_))), "control premise: it reads");
    let valid = view(&state);
    assert_eq!((valid.phase, valid.reason.as_deref(), unresolved(&valid)), ("current", None, None), "control: a readable legacy result decides to current");
    assert!(!resolve_starts(&valid), "control: starts nothing");
}

/// How a pointer's bounded read is read: only complete bytes that are not one exact pointer, or a file that is not a regular
/// file of at most 4096 bytes, are Invalid, the worker's reason to pause. A failed read is Unknown. Control: the worker's bytes.
#[test]
fn a_read_that_fails_is_unknown_and_never_a_pause() {
    use crate::linux_update_record::{pointer_from, Fault, Pointer};
    assert!(matches!(pointer_from(Err(Fault::Failed)), Pointer::Unknown));
    assert!(matches!(pointer_from(Err(Fault::Invalid)), Pointer::Invalid));
    assert!(matches!(pointer_from(Ok(Some(b"{".to_vec()))), Pointer::Invalid));
    assert!(matches!(pointer_from(Ok(None)), Pointer::Absent));
    let worker = format!("{}\n", pointer(P));
    assert!(matches!(pointer_from(Ok(Some(worker.into_bytes()))), Pointer::Names(run) if run == P), "control: the worker's exact pointer");
}

/// The window's way out of the pause asks the system updater for one thing only: the administrator install, which always
/// asks for an administrator. The command is compiled only into the Linux desktop build, which tests do not build, so its
/// declaration is read from the source: it takes nothing from the window but the app handle, and names no mode but
/// admin-install, so no other mode can be reached through it.
#[test]
fn the_resolve_command_asks_only_for_the_administrator_install_and_takes_no_arguments() {
    // A Windows checkout has CRLF line endings.
    let source = include_str!("updater.rs").replace("\r\n", "\n");
    let start = source.find("pub async fn app_update_resolve(").expect("updater.rs declares app_update_resolve");
    let body = &source[start..start + source[start..].find("\n}\n").expect("the command's body ends")];
    let signature = &body[..body.find('{').unwrap()];
    let parameters = &signature[signature.find('(').unwrap() + 1..signature.find(')').unwrap()];
    assert_eq!(parameters, "app: tauri::AppHandle", "only the app handle: {signature}");
    assert!(body.contains("request(\"admin-install\")"), "it asks for the administrator install");
    let gate = body.find("if !crate::linux_update::resolve_starts(&before) { return Ok(before); }").expect("it reads the view and checks it first");
    assert!(gate < body.find("request(\"admin-install\")").unwrap(), "the check comes before the request");
    for other in ["\"install\"", "\"scheduled\"", "\"check\"", "\"enable\"", "\"disable\"", "apply_request"] {
        assert!(!body.contains(other), "it names nothing else: {other}");
    }
    assert!(crate::linux_update_decide::prompts("admin-install"), "the administrator install always asks for an administrator");
}

/// Where Tauri decides who may call an app command: tauri 2.12.5, crates/tauri/src/webview/mod.rs:2051-2080 (on_message). The
/// file in `permissions` gives the app an ACL manifest, so every app command is checked against the capabilities, and it runs
/// only in a window that one of them grants it to. The app's commands are therefore reachable only from its own local window,
/// as long as every fact below holds. Whoever moves Tauri, or changes one of these, re-reads that rule first.
const ACL_RULE: &str = "tauri 2.12.5 crates/tauri/src/webview/mod.rs:2051-2080 (on_message: with an app ACL manifest, an app command runs only in a window that a capability grants it to); re-read it before changing this";

/// The file names in a folder of the crate.
fn file_names(folder: &std::path::Path) -> Vec<String> {
    fs::read_dir(folder).expect("the folder").map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect()
}

#[test]
fn every_app_command_is_granted_to_the_apps_own_local_window_alone() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    // A Windows checkout has CRLF line endings.
    let lock = fs::read_to_string(root.join("Cargo.lock")).expect("Cargo.lock").replace("\r\n", "\n");
    let tauri = lock.split("\n[[package]]\n").find(|entry| entry.starts_with("name = \"tauri\"\n")).expect("tauri in Cargo.lock");
    assert!(tauri.contains("\nversion = \"2.12.5\"\n"), "the Tauri version moved: {ACL_RULE}");
    // Plain build() takes the app's permissions from the `permissions` folder.
    assert!(include_str!("../build.rs").contains("tauri_build::build()"), "the build reads permissions another way: {ACL_RULE}");

    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let windows = config["app"]["windows"].as_array().expect("app.windows");
    assert_eq!(windows.len(), 1, "one window: {ACL_RULE}");
    assert_eq!(windows[0]["label"], "main", "the window is main: {ACL_RULE}");
    assert!(windows[0].get("url").is_none(), "main loads the bundled app: {ACL_RULE}");
    for name in ["tauri.linux.conf.json", "tauri.macos.conf.json", "tauri.windows.conf.json"] {
        let path = root.join(name);
        let Ok(text) = fs::read_to_string(&path) else { continue };
        let platform: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(platform["app"].get("windows").is_none() && platform["app"].get("security").is_none(), "{name} overrides windows or security: {ACL_RULE}");
    }
    let csp = config["app"]["security"]["csp"].as_str().expect("a CSP");
    let directives: Vec<&str> = csp.split(';').map(str::trim).collect();
    assert!(directives.contains(&"frame-src 'none'"), "the CSP keeps frame-src 'none': {ACL_RULE}");
    assert!(directives.contains(&"default-src 'self'"), "the CSP keeps default-src 'self': {ACL_RULE}");
    assert!(config["app"]["security"].get("capabilities").is_none(), "no inline capability: {ACL_RULE}");

    assert_eq!(file_names(&root.join("capabilities")), ["default.json"], "one capability: {ACL_RULE}");
    let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    assert!(capability.get("remote").is_none() && capability.get("webviews").is_none(), "it grants a remote origin or a webview: {ACL_RULE}");
    assert_eq!(capability["windows"], serde_json::json!(["main"]), "it is for main alone: {ACL_RULE}");
    let grants = capability["permissions"].as_array().expect("permissions");
    assert!(grants.contains(&serde_json::json!("main-window-commands")), "it grants the app's commands: {ACL_RULE}");

    let mut sources = Vec::new();
    for entry in fs::read_dir(root.join("src")).expect("src") {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|ext| ext == "rs") && path.file_name() != Some(std::ffi::OsStr::new("linux_update_unresolved_tests.rs")) {
            sources.push((path.clone(), fs::read_to_string(&path).unwrap()));
        }
    }
    for (path, text) in &sources {
        for builder in ["WebviewWindowBuilder", "WebviewBuilder", "add_child", "WebviewUrl::External", "WebviewWindow::builder"] {
            assert!(!text.contains(builder), "{} creates another webview ({builder}): {ACL_RULE}", path.display());
        }
    }
    let app = include_str!("app.rs");
    let handler = &app[app.find("tauri::generate_handler![").expect("generate_handler")..];
    let handler = &handler[..handler.find("])").expect("the handler list ends")];
    let mut registered: Vec<&str> = handler["tauri::generate_handler![".len()..].split(',').filter_map(|path| path.trim().rsplit("::").next()).filter(|name| !name.is_empty()).collect();
    registered.sort();
    assert_eq!(file_names(&root.join("permissions")), ["main-window.toml"], "one permission file: {ACL_RULE}");
    let permission = include_str!("../permissions/main-window.toml");
    assert_eq!(permission.matches("[[permission]]").count(), 1, "one permission: {ACL_RULE}");
    let listed = permission.split("commands.allow = [").nth(1).and_then(|rest| rest.split(']').next()).expect("the command list");
    let listed: Vec<&str> = listed.split(',').map(|name| name.trim().trim_matches('"')).filter(|name| !name.is_empty()).collect();
    assert!(registered.contains(&"app_update_resolve") && registered.len() > 20, "the handler list was read: {registered:?}");
    assert_eq!(listed, registered, "permissions/main-window.toml lists the registered commands in order, no more and no fewer");
}
