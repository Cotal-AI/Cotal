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
    setup_view(format, |p| (files.contains(&p) || present.contains(&p)) && p != absent, state_dir).expect("a view the updater cannot run under")
}

fn accepted(phase: &str, reason: Option<&str>) -> Value { json!({ "phase": phase, "reason": reason }) }

/// The paused view, as the worker leaves it: last-install names C, an install that ended failed at install, last-installed names
/// A, the install before it, and the newest run, B, is an administrator install the worker refused as unresolved. Automatic
/// installs are off (the `automatic-off` marker).
fn paused() -> UpdateView {
    read(&[run(A, "scheduled", 1000, "installed", None, "install", None), run(C, "scheduled", 2000, "failed", Some("install"), "install", None),
        run(B, "admin-install", 3000, "refused", Some("unresolved"), "check", None),
        pointer("last-install.json", C), pointer("last-installed.json", A), ("automatic-off".into(), String::new())])
}

/// A run file that has not ended, B, newest after an install A proven by both pointers, read with its unit answering inactive.
fn unended(mode: &str, file_state: &str, stage: &str) -> UpdateView {
    let folder = state();
    let candidate = if file_state == "waiting" { "null" } else { "\"0.207.0\"" };
    let files = [run(A, "scheduled", 1000, "installed", None, "install", None), pointer("last-install.json", A), pointer("last-installed.json", A),
        (format!("runs/{B}.json"), format!("{{\"kind\":\"cotal-linux-package-update-run\",\"schema\":1,\"run\":\"{B}\",\"mode\":\"{mode}\",\
\"started\":2000,\"state\":\"{file_state}\",\"stage\":\"{stage}\",\"outcome\":null,\"code\":null,\"changed\":\"no\",\"installedBefore\":\"{WINDOW}\",\
\"candidate\":{candidate},\"installedAfter\":null,\"resolvedBy\":null,\"ended\":null}}"))];
    for (name, text) in &files { fs::write(folder.0.join(name), text).unwrap(); }
    read_view(&folder.0, WINDOW, || true, || false, |_| UnitAnswer::Read { active_state: "inactive".into(), invocation_id: String::new() })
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
    cases.push(("legacy failed receipt, reason locked".into(), accepted("failed", Some("locked")), false, read(&[legacy("failed", Some("locked"))])));
    for code in ["opted-out", "held"] {
        cases.push((format!("refused run, {code}, reads as the update didn't start"), accepted("failed", Some("refused")), false,
            read(&[ended("refused", Some(code), "check", None)])));
    }
    cases.push(("refused run, unresolved, behind an unproven install, reads as paused".into(),
        json!({ "phase": "unconfirmed", "reason": null, "unresolved": true }), true, paused()));
    cases.push(("install left waiting at the lock, its unit not running it".into(), accepted("failed", Some("refused")), false, unended("install", "waiting", "lock")));
    cases.push(("install stopped at download, its unit not running it".into(), accepted("failed", Some("stopped-before-install")), false,
        unended("install", "running", "download")));
    cases.push(("check left waiting at the lock, its unit not running it".into(), accepted("failed", Some("check-incomplete")), false, unended("check", "waiting", "lock")));
    cases.push(("check stopped at check, its unit not running it".into(), accepted("failed", Some("check-incomplete")), false, unended("check", "running", "check")));
    cases.push(("interrupted run".into(), accepted("failed", Some("interrupted")), false, read(&[ended("interrupted", None, "install", Some(B))])));
    cases.push(("legacy receipt left installing with no job".into(), accepted("failed", Some("interrupted")), false, read(&[legacy("installing", None)])));
    for (word, format, absent, present) in [("image-based", Some("deb"), "", &["/run/ostree-booted"][..]), ("no-systemd", Some("deb"), "/run/systemd/system", &[][..]),
        ("no-polkit", Some("deb"), "/usr/libexec/polkitd", &[][..]), ("no-apt", Some("deb"), "/usr/bin/apt-get", &[][..]),
        ("no-dnf", Some("rpm"), "/usr/bin/dnf", &[][..]), ("unknown-format", None, "", &[][..])] {
        cases.push((format!("snapshot, unsupported {word}"), accepted("unsupported", Some(word)), false, setup(format, absent, present, true)));
    }
    cases.push(("snapshot, state folder missing".into(), accepted("setup-incomplete", None), false, setup(Some("deb"), "", &[], false)));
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

#[test]
fn views_for_the_window() {
    let cases: Vec<Value> = cases().into_iter()
        .map(|(case, expect, action, view)| json!({ "case": case, "expect": expect, "action": action, "view": serde_json::to_value(view).expect("the view serialises") }))
        .collect();
    let fixture: Value = serde_json::from_str(include_str!("../installers/linux-update/test/result-cases.json")).unwrap();
    for (phase, words) in [("failed", "failureReasons"), ("unsupported", "unsupportedReasons")] {
        for word in fixture[words].as_array().expect("a word list") {
            assert!(cases.iter().any(|case| case["expect"] == json!({ "phase": phase, "reason": word })), "no case expects {phase} {word}");
        }
    }
    println!("{} Linux update views for the window", cases.len());
    let Some(out) = std::env::var_os("COTAL_LINUX_VIEWS_OUT") else { return };
    let doc = json!({ "kind": "cotal-linux-update-views", "count": cases.len(), "cases": cases });
    fs::write(out, serde_json::to_vec_pretty(&doc).unwrap()).expect("could not write the views for the window");
}
