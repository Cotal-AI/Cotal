//! The Linux package updater's decisions, as functions of what was read. They hold no I/O, so they are compiled and tested on
//! every platform; linux_update.rs reads the machine and calls them.
use crate::{update_receipt::Receipt, update_view::UpdateView};
use std::time::SystemTime;

pub(crate) const UNSUPPORTED: &str = "Automatic updates aren't available on this Linux system.";

pub(crate) fn setup_reason(format: Option<&str>, exists: impl Fn(&str) -> bool, state_dir: bool) -> Option<&'static str> {
    support_reason(format, exists).or_else(|| {
        (!state_dir).then_some("Automatic updates aren't available because Cotal's updater setup is incomplete.")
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

/// What the worker's receipt means for a window running `current`. `job_running` is asked only for a receipt left at installing.
pub(crate) fn decide(current: &str, receipt: Receipt, job_running: impl FnOnce() -> bool) -> UpdateView {
    let mut view = UpdateView::disabled();
    view.reason = None;
    view.phase = "idle";
    let reason = receipt.reason.as_deref().unwrap_or("");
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
pub fn check_skips(phase: &str) -> bool { matches!(phase, "unconfigured" | "unsupported") }

pub enum ApplyAction { Nothing, Install }

/// The worker mode an explicit install starts: the administrator's while automatic installs are off, so a local user never
/// installs past a machine's choice. The CLI picks by the same rows in `result-cases.json`.
pub fn install_mode(automatic: bool) -> &'static str { if automatic { "install" } else { "admin-install" } }

/// Whether starting this mode may show the session's authorization prompt. Only the modes the polkit rule answers with an
/// administrator may; every other start keeps refusing to ask.
pub fn prompts(mode: &str) -> bool { matches!(mode, "admin-install" | "enable" | "disable") }

/// What an explicit apply does, by the phase before it. A version already installed is reported as it is: an update never
/// relaunches the app.
pub fn apply_action(phase: &str) -> ApplyAction {
    match phase {
        "available" => ApplyAction::Install,
        _ => ApplyAction::Nothing,
    }
}

pub type ReceiptRevision = Option<(u64, u64, SystemTime)>;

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
    use super::{apply_action, available_on_disk, check_result, check_skips, decide, install_mode, prompts, support_reason, timer_schedules_updates, ApplyAction, SystemTime, UpdateView};
    use crate::update_receipt::Receipt;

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

    #[test]
    fn check_now_checks_when_a_newer_version_is_installed() {
        assert!(check_skips("unconfigured") && check_skips("unsupported"), "control: nothing to check without the updater");
        assert!(!check_skips("ready"), "a window older than the installed package still checks for a newer release");
    }

    #[test]
    fn an_explicit_apply_never_restarts_the_app() {
        assert!(matches!(apply_action("available"), ApplyAction::Install), "control: an available version is installed");
        assert!(matches!(apply_action("ready"), ApplyAction::Nothing), "an installed version is reported, not relaunched");
    }

    #[test]
    fn only_a_newer_installed_version_offers_restart() {
        assert!(available_on_disk("0.190.9", "0.190.10"));
        for version in ["0.190.9", "0.190.8", "0.0.0", "0.190.10.1", "unknown"] {
            assert!(!available_on_disk("0.190.9", version));
        }
    }

    fn receipt(from: &str, target: &str, phase: &str, reason: Option<&str>) -> Receipt {
        Receipt { schema: 1, from: from.into(), target: target.into(), phase: phase.into(), reopen: false, relaunch_pending: false,
            reason: reason.map(Into::into), code: None, outcome: None, blocking: None, continuity: None, handover_until: None }
    }

    /// The window runs A, B or C; the receipt says what the worker last did. An older window must not mask a newer result,
    /// an install in progress or a failure as the version that was on disk before it. A job is running in every case.
    #[test]
    fn a_window_older_than_the_installed_package_reads_the_latest_result() {
        let (a, b, c, z) = ("0.205.1", "0.206.0", "0.207.0", "0.0.0");
        let mut cases: Vec<(&str, &str, &str, &str, Option<&str>, &str, Option<&str>)> = vec![
            (a, a, b, "installed", None, "ready", Some(b)),
            (a, b, c, "installed", None, "ready", Some(c)),
            (b, b, c, "installed", None, "ready", Some(c)),
            (c, b, c, "installed", None, "current", None),
            (a, b, b, "installed", None, "ready", Some(b)),
            (b, b, b, "installed", None, "current", None),
        ];
        for window in [a, b] {
            cases.push((window, b, c, "installing", Some("available"), "available", Some(c)));
            cases.push((window, b, c, "installing", None, "installing", Some(c)));
            for reason in ["signature", "network"] {
                cases.push((window, b, c, "failed", Some(reason), "failed", None));
                cases.push((window, b, z, "failed", Some(reason), "failed", None));
            }
        }
        for reason in ["signature", "network"] { cases.push((a, z, z, "failed", Some(reason), "failed", None)); }
        assert_eq!(cases.len(), 20);
        let wrong: Vec<String> = cases.iter().filter_map(|&(window, from, target, phase, reason, want, version)| {
            let view = decide(window, receipt(from, target, phase, reason), || true);
            (view.phase != want || view.version.as_deref() != version).then(|| format!(
                "window {window}, {from}->{target} {phase} {reason:?}: {} {:?}, expected {want} {version:?}", view.phase, view.version))
        }).collect();
        assert!(wrong.is_empty(), "{} of 20 read wrong:\n{}", wrong.len(), wrong.join("\n"));
    }

    const RESULT_CASES: &str = include_str!("../installers/linux-update/test/result-cases.json");

    /// The cases the window and `cotal update --self` share. Each names what it reads and what is expected, and every run id
    /// in a well-formed file is 32 lowercase hex digits.
    #[test]
    fn the_shared_result_cases_are_well_formed() {
        let doc: serde_json::Value = serde_json::from_str(RESULT_CASES).expect("result-cases.json parses");
        assert_eq!(doc["kind"], "cotal-linux-package-update-cases");
        assert_eq!(doc["schema"], 1);
        let cases = doc["cases"].as_array().expect("cases");
        assert!(!cases.is_empty());
        let kinds = ["parse", "reconcile", "attribution", "resolve-deb", "resolve-rpm"];
        let mut names = std::collections::HashSet::new();
        for case in cases {
            let name = case["name"].as_str().expect("each case is named");
            assert!(names.insert(name), "duplicate case {name}");
            assert!(kinds.contains(&case["kind"].as_str().unwrap_or("")), "{name}: unknown kind");
            assert!(case["input"].is_object() && case["expect"].is_object(), "{name}: input and expect");
        }
        let words = |key: &str| -> Vec<String> {
            doc[key].as_array().unwrap_or_else(|| panic!("{key} is a list")).iter()
                .map(|word| word.as_str().unwrap_or_else(|| panic!("{key} holds words")).to_owned()).collect()
        };
        let phases = words("linuxPhases");
        for list in ["linuxPhases", "unsupportedReasons", "failureReasons"] {
            let list = words(list);
            assert_eq!(list.iter().collect::<std::collections::HashSet<_>>().len(), list.len(), "no word twice");
        }
        let sentences = doc["sentences"].as_object().expect("sentences");
        for phase in phases.iter().filter(|phase| !matches!(phase.as_str(), "failed")) {
            assert!(sentences.contains_key(phase), "{phase} has a sentences entry");
        }
        let failures = doc["failureSentences"].as_object().expect("failureSentences");
        for reason in words("failureReasons") {
            assert!(failures.contains_key(&reason), "{reason} has a failureSentences entry");
        }
        for sentence in sentences.values().chain(failures.values()).filter_map(|value| value.as_str()) {
            assert!(!sentence.contains('\''), "a sentence uses the typographic apostrophe: {sentence}");
        }
    }

    /// An explicit update needs an administrator while automatic installs are off, and the window and the CLI pick alike.
    #[test]
    fn an_explicit_update_while_automatic_installs_are_off_asks_an_administrator() {
        assert_eq!(install_mode(true), "install", "control: with automatic installs on, the plain install");
        assert_eq!(install_mode(false), "admin-install");
    }

    #[test]
    fn the_install_mode_matches_the_shared_rows_the_cli_reads() {
        let doc: serde_json::Value = serde_json::from_str(RESULT_CASES).expect("result-cases.json parses");
        let rows = doc["installMode"].as_array().expect("installMode");
        assert_eq!(rows.len(), 2);
        for row in rows {
            let automatic = row["automatic"].as_bool().expect("automatic");
            assert_eq!(Some(install_mode(automatic)), row["mode"].as_str(), "automatic {automatic}");
        }
    }

    /// Only a start that needs an administrator may show the session's prompt; with no agent it is refused and installs
    /// nothing. Every other start keeps refusing to ask.
    #[test]
    fn only_the_administrator_units_may_prompt() {
        let doc: serde_json::Value = serde_json::from_str(RESULT_CASES).expect("result-cases.json parses");
        let administrator: Vec<&str> = doc["administratorUnits"].as_array().expect("administratorUnits").iter()
            .map(|mode| mode.as_str().expect("a mode")).collect();
        for mode in ["check", "install", "enable", "disable", "admin-install"] {
            assert_eq!(prompts(mode), administrator.contains(&mode), "{mode}");
        }
        assert!(!prompts("scheduled"), "the timer's unit never prompts");
    }
}

/// Whether the timer read says automatic updates run. `observed` is the read's success and output, or None when it never answered.
pub(crate) fn timer_state(observed: Option<(bool, &str)>) -> bool {
    observed.is_some_and(|(success, properties)| success && timer_schedules_updates(properties))
}

fn timer_schedules_updates(properties: &str) -> bool {
    properties.lines().any(|line| matches!(line, "SubState=waiting" | "SubState=running"))
        && properties.lines().any(|line| line == "Triggers=cotal-package-update@scheduled.service")
}
