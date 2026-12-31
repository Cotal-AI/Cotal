//! The Linux package updater's decisions, as functions of what was read. They hold no I/O, so they are compiled and tested on
//! every platform; linux_update.rs reads the machine and calls them.
use crate::{update_receipt::Receipt, update_view::UpdateView};
use std::time::SystemTime;

pub(crate) const DNF_UNSUPPORTED: i32 = 69;

/// The first setup problem, if any. Only a clear answer from the worker overrides the existing RPM prerequisite check.
pub(crate) fn setup_problem(format: Option<&str>, exists: impl Fn(&str) -> bool, state_dir: bool, dnf_status: impl FnOnce() -> Option<i32>)
    -> Option<(&'static str, Option<&'static str>)> {
    if let Some(word) = support_word(format, exists) { return Some(("unsupported", Some(word))); }
    if format == Some("rpm") && dnf_status() == Some(DNF_UNSUPPORTED) { return Some(("unsupported", Some("no-dnf"))); }
    (!state_dir).then_some(("setup-incomplete", None))
}

/// The view `snapshot` returns when it cannot read the updater's result record because setup is incomplete or unsupported.
pub(crate) fn setup_view(format: Option<&str>, exists: impl Fn(&str) -> bool, state_dir: bool, dnf_status: impl FnOnce() -> Option<i32>) -> Option<UpdateView> {
    let (phase, reason) = setup_problem(format, exists, state_dir, dnf_status)?;
    let mut view = UpdateView::disabled();
    view.phase = phase;
    view.reason = reason.map(Into::into);
    Some(view)
}

/// What this machine lacks for the updater, as one of the closed unsupported reasons, or None when it has everything.
pub(crate) fn support_word(format: Option<&str>, exists: impl Fn(&str) -> bool) -> Option<&'static str> {
    if exists("/run/ostree-booted") { return Some("image-based"); }
    if !exists("/run/systemd/system") || !exists("/usr/bin/systemctl") { return Some("no-systemd"); }
    if !exists("/usr/lib/polkit-1/polkitd") && !exists("/usr/libexec/polkitd") { return Some("no-polkit"); }
    match format {
        Some("deb") if !exists("/usr/bin/apt-get") => Some("no-apt"),
        Some("rpm") if !exists("/usr/bin/dnf") => Some("no-dnf"),
        Some("deb" | "rpm") => None,
        _ => Some("unknown-format"),
    }
}

/// The reasons the worker writes into a legacy failed receipt: package-update's `fail` passes its word to `receipt failed`, and
/// these are the words its callers pass. interrupted and unreadable-result are never written there: only the reader makes
/// them. busy is left out even if the worker writes it there: it claims nothing changed, which only a run file's
/// changed field can prove.
pub(crate) const LEGACY_FAILURE_REASONS: [&str; 6] = ["signature", "locked", "metadata", "unsupported", "network", "install"];

/// What the worker's receipt means for a window running `current`. `words` are the failure words this receipt may send.
/// `job_running` is asked only for a receipt left at installing.
pub(crate) fn decide(current: &str, receipt: Receipt, words: &[&str], job_running: impl FnOnce() -> bool) -> UpdateView {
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
                view.reason = Some("interrupted".into());
            }
        }
        _ => {
            // A reason the worker writes into a receipt is sent as it is, and the window holds the only list of words it shows.
            // Any other stored reason is sent as none, which the window refuses, so a file cannot assert a reader's own word.
            // The caller names the words it may send: a legacy receipt's are LEGACY_FAILURE_REASONS, and a run file's are the codes
            // a failed run may carry.
            view.phase = "failed";
            view.reason = receipt.reason.as_deref().filter(|reason| words.contains(reason)).map(Into::into);
        }
    }
    view
}

/// Whether a check the person asked for is skipped, by the phase before it.
pub fn check_skips(phase: &str) -> bool { matches!(phase, "unconfigured" | "unsupported" | "setup-incomplete") }

pub enum ApplyAction { Nothing, Install }

/// Whether automatic installs are on, read from the root-owned `automatic-off` marker and nothing else.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy { On, Off, Unknown }

impl Policy {
    pub fn word(self) -> &'static str { match self { Policy::On => "on", Policy::Off => "off", Policy::Unknown => "unknown" } }
}

/// One file system read, as far as the policy needs it.
#[derive(Clone, Copy, Debug)]
pub enum StatRead { Present, NotDirectory, Missing, Error }

/// The policy from the state folder's read and the marker's. Only a readable folder with a proven-absent marker is on; any
/// read that failed is unknown, never on.
pub fn policy_word(folder: StatRead, marker: StatRead) -> Policy {
    match (folder, marker) {
        (StatRead::Present, StatRead::Missing) => Policy::On,
        (StatRead::Present, StatRead::Present | StatRead::NotDirectory) => Policy::Off,
        _ => Policy::Unknown,
    }
}

/// Whether the timer schedules updates. It is shown on its own and is never the policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Schedule { Scheduled, NotScheduled, Unread }

impl Schedule {
    pub fn word(self) -> &'static str { match self { Schedule::Scheduled => "scheduled", Schedule::NotScheduled => "not-scheduled", Schedule::Unread => "unread" } }
}

pub fn schedule_word(observed: Option<(bool, &str)>) -> Schedule {
    match observed {
        Some((true, properties)) if timer_schedules_updates(properties) => Schedule::Scheduled,
        Some((true, _)) => Schedule::NotScheduled,
        _ => Schedule::Unread,
    }
}

/// The worker mode an explicit install starts: the administrator's while automatic installs are off, so a local user never
/// installs past a machine's choice, and none while the policy is unread. The CLI picks by the same rows in
/// `result-cases.json`.
pub fn install_mode(policy: Policy) -> Option<&'static str> {
    match policy { Policy::On => Some("install"), Policy::Off => Some("admin-install"), Policy::Unknown => None }
}

/// The request an explicit Update sends, by the phase before it and the policy: none unless an update is available and the
/// policy is known.
pub fn apply_request(phase: &str, policy: Policy) -> Option<&'static str> {
    match apply_action(phase) { ApplyAction::Install => install_mode(policy), ApplyAction::Nothing => None }
}

/// Allow the administrator request for a reported pause, an unreadable run result, or an unconfirmed run with an unknown
/// pause answer. The worker decides whether it can install under its own lock.
pub fn resolve_starts(view: &UpdateView) -> bool {
    view.install_pause == Some("paused")
        || view.phase == "failed" && view.reason.as_deref() == Some("unreadable-result")
        || view.phase == "unconfirmed" && view.install_pause == Some("unknown")
}

pub(crate) fn pause_word(success: bool, output: &[u8]) -> &'static str {
    if !success { return "unknown"; }
    match output.strip_suffix(b"\n").unwrap_or(output) {
        b"clear" => "clear",
        b"running" => "running",
        b"paused" => "paused",
        _ => "unknown",
    }
}

/// Why a request to the system updater did not succeed, closed. The window reads only the word it maps to.
pub enum RequestError { Unpackaged, Unsupported(&'static str), Refused, Spawn, Exit, Lost }

/// How `systemctl start` ended. Status 4 says that the system did not take this start: mostly nobody entered an administrator's
/// password, or its rules say no. A start that would undo another job of the unit, as during a shutdown, ends the same way (systemd,
/// `translate_bus_error_to_exit_status` in src/systemctl/systemctl-util.c), so it says nothing about what another run of the unit
/// changes. Any other failure can have come after the unit started.
pub fn start_end(code: Option<i32>) -> Result<(), RequestError> {
    match code { Some(0) => Ok(()), Some(4) => Err(RequestError::Refused), _ => Err(RequestError::Exit) }
}

const UNSUPPORTED_WORDS: [&str; 6] = ["image-based", "no-systemd", "no-polkit", "no-apt", "no-dnf", "unknown-format"];

/// The only thing a request sends back across the bridge. Anything the list does not name is request-unconfirmed.
pub fn request_word(error: &RequestError) -> String {
    match error {
        RequestError::Unpackaged => "unsupported:unpackaged".into(),
        RequestError::Unsupported(reason) if UNSUPPORTED_WORDS.contains(reason) => format!("unsupported:{reason}"),
        RequestError::Refused => "request-refused".into(),
        _ => "request-unconfirmed".into(),
    }
}

/// Whether starting this mode may show the session's authorization prompt. Only the modes the polkit rule answers with an
/// administrator may; every other start keeps refusing to ask.
pub fn prompts(mode: &str) -> bool { matches!(mode, "admin-install" | "enable" | "disable") }

/// The unit that is started for a mode. The system's question for a password names it, so the modes that ask have a unit whose name says
/// what happens. That one starts the mode's own unit and waits for its end.
pub fn unit_to_start(mode: &str) -> String {
    match mode {
        "admin-install" => "cotal-install-the-update.service".into(),
        "enable" => "cotal-turn-on-automatic-updates.service".into(),
        "disable" => "cotal-turn-off-automatic-updates.service".into(),
        _ => format!("cotal-package-update@{mode}.service"),
    }
}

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
    use super::{apply_action, available_on_disk, check_result, check_skips, apply_request, decide, install_mode, LEGACY_FAILURE_REASONS, policy_word, prompts, request_word, schedule_word, support_word, timer_schedules_updates, unit_to_start, Policy, RequestError, Schedule, StatRead, ApplyAction, SystemTime, UpdateView};
    use crate::update_receipt::Receipt;

    #[test]
    fn setup_asks_only_eligible_rpm_and_requires_a_clear_no() {
        use super::{setup_problem, setup_view};
        let rows = [
            ("rpm", false, Some(69), Some("no-dnf"), 1),
            ("rpm", false, Some(0), None, 1),
            ("rpm", false, Some(1), None, 1),
            ("rpm", false, Some(2), None, 1),
            ("rpm", false, Some(124), None, 1),
            ("rpm", false, None, None, 1),
            ("deb", false, Some(69), None, 0),
            ("rpm", true, Some(69), Some("image-based"), 0),
        ];
        let mut asked = 0;
        for (format, image_based, status, reason, calls) in rows {
            let exists = |path: &str| path != "/run/ostree-booted" || image_based;
            let mut count = 0;
            let view = setup_view(Some(format), exists, true, || { count += 1; status });
            assert_eq!(view.as_ref().map(|view| view.phase), reason.map(|_| "unsupported"));
            assert_eq!(view.as_ref().and_then(|view| view.reason.as_deref()), reason);
            assert_eq!(count, calls, "{format} {image_based} {status:?}");
            asked += count;
            let problem = setup_problem(Some(format), exists, true, || status);
            assert_eq!(problem, reason.map(|word| ("unsupported", Some(word))));
            if let Some((_, Some(word))) = problem {
                assert_eq!(request_word(&RequestError::Unsupported(word)), format!("unsupported:{word}"));
            }
        }
        println!("{} DNF support cases; {asked} worker answers read by setup", rows.len());
        assert_eq!((rows.len(), asked), (8, 6));
    }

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
            (Some("deb"), "/run/systemd/system", "no-systemd"),
            (Some("rpm"), "/usr/bin/systemctl", "no-systemd"),
            (Some("deb"), "/usr/libexec/polkitd", "no-polkit"),
            (Some("deb"), "/usr/bin/apt-get", "no-apt"),
            (Some("rpm"), "/usr/bin/dnf", "no-dnf"),
            (None, "", "unknown-format"),
            (Some("other"), "", "unknown-format"),
        ] {
            assert_eq!(support_word(format, |p| files.contains(&p) && p != absent), Some(expected), "{absent}");
        }
        assert_eq!(support_word(Some("rpm"), |_| true), Some("image-based"));
        assert_eq!(support_word(Some("deb"), |p| files.contains(&p)), None);
        assert_eq!(support_word(Some("rpm"), |p| files.contains(&p)), None);
    }

    #[test]
    fn check_now_checks_when_a_newer_version_is_installed() {
        assert!(check_skips("unconfigured") && check_skips("unsupported") && check_skips("setup-incomplete"), "control: nothing to check without the updater");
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
            let view = decide(window, receipt(from, target, phase, reason), &LEGACY_FAILURE_REASONS, || true);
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
        let kinds = ["parse", "reconcile", "attribution", "resolve-deb", "resolve-rpm", "run-result"];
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
        for phase in phases.iter().filter(|phase| !matches!(phase.as_str(), "failed" | "unsupported")) {
            assert!(sentences.contains_key(phase), "{phase} has a sentences entry");
        }
        let failures = doc["failureSentences"].as_object().expect("failureSentences");
        for reason in words("failureReasons") {
            assert!(failures.contains_key(&reason), "{reason} has a failureSentences entry");
        }
        let unsupported = doc["unsupportedSentences"].as_object().expect("unsupportedSentences");
        for reason in words("unsupportedReasons") {
            assert!(unsupported[&reason].is_string(), "{reason} has an unsupportedSentences entry");
        }
        let paused = doc["pausedSentences"].as_object().expect("pausedSentences");
        for policy in [Policy::On, Policy::Off, Policy::Unknown] {
            assert!(paused[policy.word()].is_string(), "{} has a pausedSentences entry", policy.word());
        }
        for sentence in [sentences, failures, unsupported, paused].into_iter().flat_map(|table| table.values()).filter_map(|value| value.as_str()) {
            assert!(!sentence.contains('\''), "a sentence uses the typographic apostrophe: {sentence}");
        }
    }

    /// An explicit update needs an administrator while automatic installs are off, and asks for nothing while the policy is
    /// unread; the window and the CLI pick alike.
    #[test]
    fn an_explicit_update_picks_the_unit_by_the_policy_word() {
        assert_eq!(install_mode(Policy::On), Some("install"), "control: with automatic installs on, the plain install");
        assert_eq!(install_mode(Policy::Off), Some("admin-install"));
        assert_eq!(install_mode(Policy::Unknown), None, "an unread policy starts no install");
    }

    #[test]
    fn the_install_mode_matches_the_shared_rows_the_cli_reads() {
        let doc: serde_json::Value = serde_json::from_str(RESULT_CASES).expect("result-cases.json parses");
        let rows = doc["installMode"].as_array().expect("installMode");
        let mut seen = Vec::new();
        for row in rows {
            let word = row["policy"].as_str().expect("policy");
            let policy = match word { "on" => Policy::On, "off" => Policy::Off, "unknown" => Policy::Unknown, other => panic!("policy {other}") };
            assert_eq!(policy.word(), word);
            assert_eq!(install_mode(policy), row["mode"].as_str(), "policy {word}");
            seen.push(word);
        }
        seen.sort_unstable();
        assert_eq!(seen, ["off", "on", "unknown"], "every policy has its row");
    }

    /// The reviewer's bridge rule: a request answers with a word from the shared list, never with text, and anything the list
    /// does not name crosses as request-unconfirmed.
    #[test]
    fn every_request_error_crosses_as_a_closed_word() {
        // RequestError carries static words, so the fixture they come from lives for the whole run.
        static DOC: std::sync::LazyLock<serde_json::Value> =
            std::sync::LazyLock::new(|| serde_json::from_str(RESULT_CASES).expect("result-cases.json parses"));
        let doc = &*DOC;
        let words: Vec<&str> = doc["requestWords"].as_array().expect("requestWords").iter().map(|word| word.as_str().expect("a word")).collect();
        let reasons: Vec<&str> = doc["unsupportedReasons"].as_array().expect("unsupportedReasons").iter().map(|word| word.as_str().expect("a word")).collect();
        let mut cases: Vec<(RequestError, String)> = vec![
            (RequestError::Unpackaged, "unsupported:unpackaged".into()),
            (RequestError::Refused, "request-refused".into()),
            (RequestError::Spawn, "request-unconfirmed".into()),
            (RequestError::Exit, "request-unconfirmed".into()),
            (RequestError::Lost, "request-unconfirmed".into()),
            (RequestError::Unsupported("a-reason-no-list-names"), "request-unconfirmed".into()),
        ];
        for &reason in &reasons { cases.push((RequestError::Unsupported(reason), format!("unsupported:{reason}"))); }
        for (error, expected) in cases {
            let word = request_word(&error);
            assert_eq!(word, expected);
            assert!(words.contains(&word.as_str()), "{word} is in requestWords");
            assert!(!word.contains(' ') && !word.contains('/') && !word.chars().any(|c| c.is_ascii_digit()), "{word} carries no text, path or code");
        }
    }

    /// Only the status that `systemctl` gives for a start the system did not take says that this start did not happen. A failed run,
    /// a missing unit and an end without a status do not.
    #[test]
    fn only_a_start_that_was_not_taken_is_a_refusal() {
        assert!(super::start_end(Some(0)).is_ok(), "control: the start went through");
        for (code, word) in [(Some(4), "request-refused"), (Some(1), "request-unconfirmed"), (Some(5), "request-unconfirmed"), (Some(143), "request-unconfirmed"), (None, "request-unconfirmed")] {
            assert_eq!(super::start_end(code).err().map(|error| request_word(&error)).as_deref(), Some(word), "{code:?}");
        }
    }

    /// The policy is the root-owned marker and nothing else. Only a proven absence reads on; any read that fails is unknown.
    #[test]
    fn the_policy_is_read_from_the_marker_only_and_an_unreadable_read_is_unknown() {
        use StatRead::{Error, Missing, NotDirectory, Present};
        for (folder, marker, expected) in [
            (Present, Missing, Policy::On),
            (Present, Present, Policy::Off),
            (Present, NotDirectory, Policy::Off),
            (Present, Error, Policy::Unknown),
            (Missing, Missing, Policy::Unknown),
            (Missing, Present, Policy::Unknown),
            (Error, Missing, Policy::Unknown),
            (Error, Error, Policy::Unknown),
            (NotDirectory, Missing, Policy::Unknown),
        ] {
            assert_eq!(policy_word(folder, marker), expected, "folder {folder:?}, marker {marker:?}");
        }
    }

    /// Whether the timer schedules updates is shown on its own and is never the policy.
    #[test]
    fn schedule_health_is_its_own_word() {
        let active = "SubState=waiting\nTriggers=cotal-package-update@scheduled.service\n";
        assert_eq!(schedule_word(Some((true, active))), Schedule::Scheduled);
        assert_eq!(schedule_word(Some((true, "SubState=dead\nTriggers=cotal-package-update@scheduled.service\n"))), Schedule::NotScheduled);
        assert_eq!(schedule_word(Some((false, active))), Schedule::Unread);
        assert_eq!(schedule_word(None), Schedule::Unread);
        assert_eq!([Schedule::Scheduled.word(), Schedule::NotScheduled.word(), Schedule::Unread.word()], ["scheduled", "not-scheduled", "unread"]);
    }

    /// An explicit Update starts the unit the policy names, and sends nothing while the policy is unknown.
    #[test]
    fn an_update_under_an_unknown_policy_sends_no_request() {
        assert_eq!(apply_request("available", Policy::On), Some("install"));
        assert_eq!(apply_request("available", Policy::Off), Some("admin-install"));
        assert_eq!(apply_request("available", Policy::Unknown), None);
        for phase in ["current", "ready", "installing", "failed", "idle", "unsupported", "setup-incomplete"] {
            for policy in [Policy::On, Policy::Off, Policy::Unknown] { assert_eq!(apply_request(phase, policy), None, "{phase}"); }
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

    #[test]
    fn a_start_that_asks_uses_a_unit_with_a_name_a_person_can_read() {
        for (mode, file) in [
            ("admin-install", include_str!("../installers/linux-update/cotal-install-the-update.service")),
            ("enable", include_str!("../installers/linux-update/cotal-turn-on-automatic-updates.service")),
            ("disable", include_str!("../installers/linux-update/cotal-turn-off-automatic-updates.service")),
        ] {
            assert!(prompts(mode) && !unit_to_start(mode).contains('@'), "{mode}");
            let starts = format!("ExecStart=/usr/bin/systemctl start cotal-package-update@{mode}.service");
            assert_eq!(file.lines().filter(|line| line.starts_with("Exec")).collect::<Vec<_>>(), [starts.as_str()], "{mode}");
        }
        for mode in ["check", "install"] { assert_eq!(unit_to_start(mode), format!("cotal-package-update@{mode}.service")); }
    }
}

fn timer_schedules_updates(properties: &str) -> bool {
    properties.lines().any(|line| matches!(line, "SubState=waiting" | "SubState=running"))
        && properties.lines().any(|line| line == "Triggers=cotal-package-update@scheduled.service")
}
