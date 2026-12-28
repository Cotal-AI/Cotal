//! The Linux update views the window receives, made by the real readers and written for the window's own parser. Each case
//! seeds one state folder and reads it with `read_view`, or asks `setup_view` as `snapshot` does. With
//! COTAL_LINUX_VIEWS_OUT set, the views are written there for desktop/test/linux-update-views.cell.ts, which CI runs right
//! after this test in the same job. `expect` is the view the window must accept, or `rejected` for a view it must refuse, and
//! `action` is whether the window offers the administrator install for it.
use crate::linux_update_decide::setup_view;
use crate::linux_update_read::read_view;
use crate::linux_update_record::UnitAnswer;
use crate::update_view::UpdateView;
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}};

const WINDOW: &str = "0.206.0";
const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccc";

/// A folder this test created, removed when the case ends.
struct State(PathBuf);
impl Drop for State {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

fn state() -> State {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("cotal-linux-views-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir_all(dir.join("runs")).unwrap();
    State(dir)
}

/// The view read_view gives a folder holding the given files, with the app admitted, no legacy job running and the unit read
/// failing.
fn read(files: &[(String, String)]) -> UpdateView {
    let state = state();
    for (name, text) in files { fs::write(state.0.join(name), text).unwrap(); }
    read_view(&state.0, WINDOW, || true, || false, |_| UnitAnswer::Failed)
}

/// One ended run file, A, with the fields the record's rules tie to its outcome.
fn ended(outcome: &str, code: Option<&str>, stage: &str, resolved_by: Option<&str>) -> (String, String) {
    run(A, "scheduled", 1000, outcome, code, stage, resolved_by)
}

/// One ended run file. An install that ended installed went from 0.205.0 to the window's version; any other run starts from
/// the window's version, and changed is maybe only at install.
fn run(id: &str, mode: &str, started: u64, outcome: &str, code: Option<&str>, stage: &str, resolved_by: Option<&str>) -> (String, String) {
    let changed = if outcome == "installed" { "yes" } else if stage == "install" { "maybe" } else { "no" };
    run_changed(id, mode, started, outcome, code, stage, resolved_by, changed)
}

/// run with its changed field given, for a failure at install the worker proved changed nothing.
#[allow(clippy::too_many_arguments)]
fn run_changed(id: &str, mode: &str, started: u64, outcome: &str, code: Option<&str>, stage: &str, resolved_by: Option<&str>, changed: &str)
    -> (String, String) {
    let text = |value: Option<&str>| value.map_or("null".to_owned(), |v| format!("\"{v}\""));
    let installed = outcome == "installed";
    let (before, candidate, after) = if installed { ("0.205.0", WINDOW, Some(WINDOW)) } else { (WINDOW, "0.207.0", None) };
    (format!("runs/{id}.json"), format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{id}\",\
\"mode\":\"{mode}\",\"started\":{started},\"state\":\"ended\",\"stage\":\"{stage}\",\"outcome\":\"{outcome}\",\"code\":{},\"changed\":\"{changed}\",\
\"installedBefore\":\"{before}\",\"candidate\":\"{candidate}\",\"installedAfter\":{},\"resolvedBy\":{},\"ended\":{}}}",
        text(code), text(after), text(resolved_by), started + 1))
}

fn pointer(name: &str, id: &str) -> (String, String) {
    (name.into(), format!("{{\"kind\":\"cotal-linux-package-update-pointer\",\"schema\":1,\"run\":\"{id}\"}}"))
}

/// The legacy receipt, the only file whose failure reason the record's closed codes do not bound.
fn legacy(phase: &str, reason: Option<&str>) -> (String, String) {
    let reason = reason.map_or("null".to_owned(), |r| format!("\"{r}\""));
    ("receipt.json".into(), format!("{{\"schema\":1,\"from\":\"{WINDOW}\",\"target\":\"0.207.0\",\"phase\":\"{phase}\",\"reopen\":false,\"reason\":{reason}}}"))
}

/// The view `snapshot` returns on a machine that has the prerequisite files plus `present`, minus `absent`. Each case is one the
/// updater cannot run under, so `setup_view` must give a view.
fn setup(format: Option<&str>, absent: &str, present: &[&str], state_dir: bool) -> UpdateView {
    let files = ["/run/systemd/system", "/usr/bin/systemctl", "/usr/libexec/polkitd", "/usr/bin/apt-get", "/usr/bin/dnf"];
    setup_view(format, |p| (files.contains(&p) || present.contains(&p)) && p != absent, state_dir, || None)
        .expect("a view the updater cannot run under")
}

fn accepted(phase: &str, reason: Option<&str>) -> Value { json!({ "phase": phase, "reason": reason }) }

/// The paused view, as the worker leaves it: last-install names C, an install that ended failed at install, last-installed names
/// A, the install before it, and the newest run, B, is an administrator install the worker refused as unresolved. `off` says
/// whether automatic installs are off (the `automatic-off` marker).
fn paused(off: bool) -> UpdateView {
    let mut files = vec![run(A, "scheduled", 1000, "installed", None, "install", None),
        run(C, "scheduled", 2000, "failed", Some("install"), "install", None),
        run(B, "admin-install", 3000, "refused", Some("unresolved"), "check", None),
        pointer("last-install.json", C), pointer("last-installed.json", A)];
    if off { files.push(("automatic-off".into(), String::new())); }
    read(&files)
}

/// Each case: its name, the view the window must accept or `rejected`, whether the window offers the administrator install for
/// it, and the view the readers made.
fn cases() -> Vec<(String, Value, bool, UpdateView)> {
    let mut cases: Vec<(String, Value, bool, UpdateView)> = Vec::new();
    for (code, stage) in [("signature", "verify"), ("network", "download"), ("metadata", "verify"), ("install", "install"), ("unsupported", "check")] {
        cases.push((format!("failed run, code {code}"), accepted("failed", Some(code)), false, read(&[ended("failed", Some(code), stage, None)])));
    }
    for code in ["busy", "install"] {
        cases.push((format!("failed run, code {code}, changed nothing"), accepted("failed", Some(code)), false,
            read(&[run_changed(A, "scheduled", 1000, "failed", Some(code), "install", None, "no")])));
    }
    // A run that recorded its own end before stage install: its lock wait ran out, or it stopped. A check that did either says it
    // couldn't check.
    cases.push(("failed run, code lock-wait".into(), accepted("failed", Some("lock-wait")), false,
        read(&[run_changed(A, "install", 1000, "failed", Some("lock-wait"), "lock", None, "no")])));
    cases.push(("failed run, code stopped".into(), accepted("failed", Some("stopped")), false,
        read(&[run_changed(A, "install", 1000, "failed", Some("stopped"), "download", None, "no")])));
    cases.push(("failed check run, code stopped, reads as couldn't check".into(), accepted("failed", Some("check-incomplete")), false,
        read(&[run_changed(A, "check", 1000, "failed", Some("stopped"), "check", None, "no")])));
    cases.push(("legacy failed receipt, reason locked".into(), accepted("failed", Some("locked")), false, read(&[legacy("failed", Some("locked"))])));
    for code in ["opted-out", "held"] {
        // The worker refuses as opted-out only in an install run.
        let mode = if code == "opted-out" { "install" } else { "scheduled" };
        cases.push((format!("refused run, {code}"), accepted("failed", Some(code)), false,
            read(&[run(A, mode, 1000, "refused", Some(code), "check", None)])));
    }
    // An administrator install, B, found A's install unproven and was refused while A was finishing. A then recorded its proof, so
    // nothing is pending and the refusal is still the newest run.
    cases.push(("refused run, unresolved, after the earlier install finished".into(), accepted("failed", Some("unresolved")), false,
        read(&[run(A, "scheduled", 1000, "installed", None, "install", None),
            run(B, "admin-install", 1001, "refused", Some("unresolved"), "check", None),
            pointer("last-install.json", A), pointer("last-installed.json", A)])));
    for (setting, off) in [("off", true), ("on", false)] {
        let mut view = paused(off);
        view.install_pause = Some("paused");
        assert_eq!(serde_json::to_value(&view).unwrap()["policy"], json!(setting), "the paused view carries the setting");
        cases.push((format!("refused run, unresolved, behind an unproven install, reads as paused, automatic installs {setting}"),
            json!({ "phase": "unconfirmed", "reason": null, "installPause": "paused" }), true, view));
    }
    for (name, success, output, answer) in [
        ("clear", true, &b"clear\n"[..], "clear"),
        ("running", true, &b"running\n"[..], "running"),
        ("paused", true, &b"paused\n"[..], "paused"),
        ("timeout", false, &b""[..], "unknown"),
        ("worker without paused mode", false, &b""[..], "unknown"),
        ("unrecognized output", true, &b"other\n"[..], "unknown"),
    ] {
        for control in [false, true] {
            let mut view = paused(false);
            let (success, output, answer) = if !control { (success, output, answer) }
                else if answer == "clear" { (true, &b"paused\n"[..], "paused") }
                else { (true, &b"clear\n"[..], "clear") };
            view.install_pause = Some(crate::linux_update_decide::pause_word(success, output));
            cases.push((format!("worker pause answer: {name}, control={control}"),
                json!({ "phase": "unconfirmed", "reason": null, "installPause": answer }), matches!(answer, "paused" | "unknown"), view));
        }
    }
    for (answer, recovery) in [("clear", false), ("running", false), ("paused", true), ("unknown", true)] {
        for (mut view, action) in [(paused(false), recovery), (read(&[("receipt.json".into(), "{".into())]), true)] {
            view.install_pause = Some(answer);
            assert_eq!(crate::linux_update_decide::resolve_starts(&view), action, "{} / {answer}", view.phase);
            let expected = json!({ "phase": view.phase, "reason": view.reason, "installPause": answer });
            cases.push((format!("administrator action: {} / {answer}", view.phase), expected, action, view));
        }
    }
    for answer in ["running", "clear"] {
        let mut view = paused(false);
        view.phase = "installing";
        view.install_pause = Some(answer);
        cases.push((format!("installing with worker answer {answer}"),
            json!({ "phase": "installing", "reason": null, "installPause": answer, "text": "Checking for updates…" }), false, view));
    }
    let unknown = crate::linux_update_decide::pause_word(false, b"");
    let mut available = read(&[ended("newer-available", None, "check", None)]);
    available.install_pause = Some(unknown);
    cases.push(("unanswered pause query with an available update".into(),
        json!({ "phase": "available", "reason": null, "installPause": "unknown", "action": "update", "text": "Cotal 0.207.0 is available." }), false, available));
    let mut unreadable = read(&[("receipt.json".into(), "{".into())]);
    unreadable.install_pause = Some(unknown);
    cases.push(("unanswered pause query with an unreadable run result".into(),
        json!({ "phase": "failed", "reason": "unreadable-result", "installPause": "unknown" }), true, unreadable));
    cases.push(("interrupted run".into(), accepted("failed", Some("interrupted")), false, read(&[ended("interrupted", None, "install", Some(B))])));
    cases.push(("legacy receipt left installing with no job".into(), accepted("failed", Some("interrupted")), false, read(&[legacy("installing", None)])));
    for (word, format, absent, present) in [("image-based", Some("deb"), "", &["/run/ostree-booted"][..]), ("no-systemd", Some("deb"), "/run/systemd/system", &[][..]),
        ("no-polkit", Some("deb"), "/usr/libexec/polkitd", &[][..]), ("no-apt", Some("deb"), "/usr/bin/apt-get", &[][..]),
        ("no-dnf", Some("rpm"), "/usr/bin/dnf", &[][..]), ("unknown-format", None, "", &[][..])] {
        cases.push((format!("snapshot, unsupported {word}"), accepted("unsupported", Some(word)), false, setup(format, absent, present, true)));
    }
    cases.push(("snapshot, state folder missing".into(), accepted("setup-incomplete", None), false, setup(Some("deb"), "", &[], false)));
    let dnf4 = setup_view(Some("rpm"), |path| path != "/run/ostree-booted", true, || Some(69)).unwrap();
    cases.push(("snapshot, RPM updater does not support DNF4".into(), accepted("unsupported", Some("no-dnf")), false, dnf4));
    cases.push(("snapshot, state folder missing and no systemd".into(), accepted("unsupported", Some("no-systemd")), false,
        setup(Some("deb"), "/run/systemd/system", &[], false)));
    cases.push(("control: unreadable result".into(), accepted("failed", Some("unreadable-result")), true, read(&[("receipt.json".into(), "{".into())])));
    cases.push(("control: legacy failed receipt with an unknown code".into(), json!("rejected"), false, read(&[legacy("failed", Some("not-a-code"))])));
    cases.push(("control: legacy failed receipt with no code".into(), json!("rejected"), false, read(&[legacy("failed", None)])));
    for word in ["unreadable-result", "interrupted"] {
        cases.push((format!("control: legacy failed receipt with reason {word}"), json!("rejected"), false,
            read(&[legacy("failed", Some(word))])));
    }
    cases
}

fn write_shared_runs(state: &State, runs: &Value) {
    for run in runs.as_array().unwrap() {
        let id = run["run"].as_str().unwrap();
        fs::write(state.0.join(format!("runs/{id}.json")), serde_json::to_vec(run).unwrap()).unwrap();
    }
}

fn shared_run_results(fixture: &Value) -> Vec<(String, Value, bool, UpdateView)> {
    let mut cases = Vec::new();
    for case in fixture["cases"].as_array().unwrap().iter().filter(|case| case["kind"] == "run-result") {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let state = state();
        write_shared_runs(&state, &input["files"]);
        for (key, file) in [("lastInstall", "last-install.json"), ("lastInstalled", "last-installed.json")] {
            if let Some(value) = input[key].as_str() {
                let text = if value == "broken" { "{".into() } else { pointer(file, value).1 };
                fs::write(state.0.join(file), text).unwrap();
            }
        }
        let asked = std::cell::RefCell::new(Vec::new());
        let own_mode = input["mode"].as_str().unwrap();
        let mut view = read_view(&state.0, WINDOW, || true, || false, |unit| {
            let mode = unit.strip_prefix("cotal-package-update@").unwrap().strip_suffix(".service").unwrap();
            asked.borrow_mut().push(mode.to_owned());
            if mode == own_mode && !input["afterUnitFiles"].is_null() {
                write_shared_runs(&state, &input["afterUnitFiles"]);
            }
            let reply = &input["units"][mode];
            if reply["readFailed"] == true { return UnitAnswer::Failed; }
            UnitAnswer::Read {
                active_state: reply["activeState"].as_str().unwrap_or("inactive").into(),
                invocation_id: reply["invocationId"].as_str().unwrap_or("").into(),
            }
        });
        let expected = &case["expect"]["window"];
        assert_eq!(json!(view.phase), expected["phase"], "{name}");
        assert_eq!(json!(view.reason), expected["reason"], "{name}");
        assert_eq!(view.install_pause, None, "the file view does not decide the pause: {name}");
        let asked = asked.into_inner();
        let waiting = input["files"].as_array().unwrap().iter().any(|file| file["mode"] == own_mode && file["state"] == "waiting");
        // A pending install may take the one query, to distinguish a pause from an installer still finishing.
        if !waiting {
            assert!(asked.len() <= 1, "{name}: {asked:?}");
            assert!(expected["unresolved"] == true || asked.iter().all(|mode| mode == own_mode), "{name}: {asked:?}");
        }
        assert!(input["afterUnitFiles"].is_null() || !asked.is_empty(), "{name}: no unit asked");
        let pause = if name == "probe 4 (rpm): lock waiter killed with an active installer" { "running" }
            else if expected["unresolved"] == true { "paused" } else { "clear" };
        view.install_pause = Some(pause);
        let action = pause == "paused" || expected["reason"] == "unreadable-result";
        let expected = json!({ "phase": view.phase, "reason": view.reason, "installPause": pause });
        cases.push((name.into(), expected, action, view));
    }
    println!("{} shared run results graded by the window reader", cases.len());
    assert_eq!(cases.len(), 31);
    cases
}

#[test]
fn views_for_the_window() {
    let fixture: Value = serde_json::from_str(include_str!("../installers/linux-update/test/result-cases.json")).unwrap();
    let cases: Vec<Value> = cases().into_iter().chain(shared_run_results(&fixture))
        .map(|(case, expect, action, view)| json!({ "case": case, "expect": expect, "action": action, "view": serde_json::to_value(view).expect("the view serialises") }))
        .collect();
    for (phase, words) in [("failed", "failureReasons"), ("unsupported", "unsupportedReasons")] {
        for word in fixture[words].as_array().expect("a word list") {
            assert!(cases.iter().any(|case| case["expect"]["phase"] == phase && case["expect"]["reason"] == *word), "no case expects {phase} {word}");
        }
    }
    println!("{} Linux update views for the window", cases.len());
    let Some(out) = std::env::var_os("COTAL_LINUX_VIEWS_OUT") else { return };
    let doc = json!({ "kind": "cotal-linux-update-views", "count": cases.len(), "cases": cases });
    fs::write(out, serde_json::to_vec_pretty(&doc).unwrap()).expect("could not write the views for the window");
}
