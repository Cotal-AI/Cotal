use serde::{Deserialize, Serialize};
use std::{fs, io::{Read, Write}, path::Path, sync::atomic::{AtomicU64, Ordering}, time::{SystemTime, UNIX_EPOCH}};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Receipt {
    pub schema: u8,
    pub from: String,
    pub target: String,
    pub phase: String,
    pub reopen: bool,
    #[serde(default)]
    pub relaunch_pending: bool,
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocking: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuity: Option<serde_json::Value>,
    /// Until when an installed update may still be handing the background service over (epoch ms). Never read from or
    /// kept in the file: the session sets it from the file's modification time when it takes the receipt.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub handover_until: Option<u64>,
}

pub const NOT_CONFIRMED_OUTCOME: &str = "started-unconfirmed";
pub const NOT_CONFIRMED_CODE: u32 = 23;

/// The updater started the new background service and it never answered, for the window to read and to hear.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRecord { pub target: String, pub outcome: String, pub code: u32 }
pub fn not_confirmed(target: &str) -> ServiceRecord {
    ServiceRecord { target: target.to_string(), outcome: NOT_CONFIRMED_OUTCOME.into(), code: NOT_CONFIRMED_CODE }
}

/// What one status read showed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Seen {
    /// The service answered on the target version.
    Answered,
    /// The read was refused because no background service is set up on this computer, so there is none to wait for.
    NotSetUp,
    /// A read was sent and nothing answered: it failed or timed out.
    Silent,
    /// A service answered, on another version. It is still the old one, which may be waiting on purpose for running agents,
    /// so it is not a replacement that failed to answer.
    OtherVersion,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step { ReadAgain, Record, Done }

/// What a status frame showed about the service on `target`. The bridge marks a refusal with `installed: false` only when it
/// found no service on this computer; any other refusal says nothing about that, so it counts as silence.
pub fn seen(frame: &serde_json::Value, target: &str) -> Seen {
    if frame["ok"].as_bool() == Some(true) {
        return if frame["result"]["version"].as_str() == Some(target) { Seen::Answered } else { Seen::OtherVersion };
    }
    let error = &frame["error"];
    if error["code"].as_str() == Some("NOT_RUNNING") && error["detail"]["installed"].as_bool() == Some(false) { Seen::NotSetUp } else { Seen::Silent }
}

/// Whether the deadline has come. No usable deadline counts as come, so a start-up with an unusable time reads once and records.
pub fn deadline_come(now_ms: u64, until_ms: Option<u64>) -> bool {
    until_ms.map_or(true, |until| now_ms >= until)
}

/// What to do after a read. The wait ends at the deadline whatever a single read did.
pub fn after_read(seen: Seen, now_ms: u64, until_ms: Option<u64>) -> Step {
    match seen {
        Seen::Answered | Seen::NotSetUp => Step::Done,
        _ if !deadline_come(now_ms, until_ms) => Step::ReadAgain,
        Seen::Silent => Step::Record,
        Seen::OtherVersion => Step::Done,
    }
}
/// How long after an update result was written the background service may take to answer, and so how long Repair leaves it alone.
pub const HANDOVER_PENDING_MS: u64 = 60_000;
/// How far in the future a result time may be before the clock is taken to have moved and the time is not used.
/// File times can be rounded up by a second or two; five seconds covers that and little more.
pub const CLOCK_TOLERANCE_MS: u64 = 5_000;

/// The deadline for a result written at `modified_ms`, read at `now_ms`. A missing time, or one in the future beyond the
/// tolerance, gives none, so the guard never applies. A time inside the tolerance counts as now, so it never extends the wait.
pub fn handover_until(modified_ms: Option<u64>, now_ms: u64) -> Option<u64> {
    let modified = modified_ms?;
    if modified > now_ms.saturating_add(CLOCK_TOLERANCE_MS) { return None; }
    Some(modified.min(now_ms).saturating_add(HANDOVER_PENDING_MS))
}
fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos(), NEXT.fetch_add(1, Ordering::Relaxed))
}
pub fn read(path: &Path) -> Result<Option<Receipt>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() > 8192 { return Err("Desktop update result is too large.".into()); }
    let receipt: Receipt = serde_json::from_slice(&bytes).map_err(|_| "Desktop update result is invalid.")?;
    if receipt.schema != 1 || !["installing", "installed", "failed"].contains(&receipt.phase.as_str()) {
        return Err("Desktop update result is unsupported.".into());
    }
    Ok(Some(receipt))
}

/// A durable result belongs to one app session, including an invalid result from another version.
pub fn take_session(path: &Path) -> Result<Option<Receipt>, String> {
    match read(path) {
        Ok(Some(mut receipt)) => {
            let modified = fs::metadata(path).and_then(|meta| meta.modified()).ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|elapsed| elapsed.as_millis() as u64);
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
            receipt.handover_until = if receipt.phase == "failed" { None } else { handover_until(modified, now) };
            // Preserve the original file time for CLI Repair after the one-shot app receipt is taken.
            let handover = path.with_file_name("desktop-handover.json");
            if receipt.phase == "installed" {
                fs::rename(path, handover).map_err(|error| format!("Desktop update result could not be cleared: {error}"))?;
            } else {
                // A failed or unfinished update supersedes any previous hand-over.
                clear_handover(path)?;
                fs::remove_file(path).map_err(|error| format!("Desktop update result could not be cleared: {error}"))?;
            }
            Ok(Some(receipt))
        }
        Ok(None) => Ok(None),
        Err(reason) => {
            clear_handover(path)?;
            fs::rename(path, path.with_extension(format!("{}.invalid", unique())))
                .map_err(|error| format!("{reason} Could not move it aside: {error}"))?;
            Err(reason)
        }
    }
}
fn clear_handover(path: &Path) -> Result<(), String> {
    match fs::remove_file(path.with_file_name("desktop-handover.json")) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Desktop update result could not be cleared: {error}")),
    }
}
pub fn clear_failed(path: &Path) -> Result<(), String> {
    if read(path)?.is_some_and(|receipt| receipt.phase == "failed" && !stopped_partway(&receipt)) {
        clear_handover(path)?;
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Setup stopped partway through replacing files (code 25): the background service is off until the
/// update is finished, so the app must never stay hidden in this state.
pub fn stopped_partway(receipt: &Receipt) -> bool {
    receipt.reason.as_deref().is_some_and(|reason| reason.starts_with("Setup code 25:"))
}

/// An "installing" record read at start-up means the app stopped between writing it and writing the result. The running
/// version, in the updater's own semver order, says how far the install got: the target installed, an older target is
/// superseded by a newer build and is dropped, and anything else did not finish.
pub fn finish_unrecorded(mut receipt: Receipt, app_version: &str) -> Option<Receipt> {
    if receipt.phase != "installing" { return Some(receipt); }
    let order = semver::Version::parse(&receipt.target).and_then(|target| Ok(target.cmp(&semver::Version::parse(app_version)?)));
    match order {
        Ok(std::cmp::Ordering::Equal) => receipt.phase = "installed".into(),
        Ok(std::cmp::Ordering::Less) => return None,
        _ => { receipt.phase = "failed".into(); receipt.relaunch_pending = false; receipt.handover_until = None; }
    }
    Some(receipt)
}

/// Reconciles an out-of-process Windows NSIS setup result with the pending session receipt.
pub fn reconcile_setup(mut receipt: Receipt, app_version: &str, setup_result: Result<Option<&serde_json::Value>, &str>) -> (Receipt, Option<String>) {
    if receipt.phase != "installing" {
        // A stopped-partway receipt is written back in the original durable schema.
        // The matching installer result remains on disk until a new install starts.
        if stopped_partway(&receipt) {
            if let Ok(Some(result)) = setup_result {
                let same = result["schema"].as_u64() == Some(1) && result["toVersion"].as_str() == Some(receipt.target.as_str());
                if same && result["code"].as_i64() == Some(25) { read_setup_fields(&mut receipt, result); }
                // After a restart of the computer the version before took it back, without another update from this app.
                if same && result["code"].as_i64() == Some(26) {
                    read_setup_fields(&mut receipt, result);
                    receipt.reason = Some(format!("Setup code 26: {}", result["message"].as_str().unwrap_or("The version before is installed again.").trim()));
                }
            }
        }
        return (receipt, None);
    }
    let result = match setup_result {
        Err(error) => {
            let reason = error.to_string();
            receipt.phase = "failed".into();
            if !stopped_partway(&receipt) { receipt.reason = Some(reason.clone()); }
            return (receipt, Some(reason));
        }
        Ok(Some(result)) if result["schema"].as_u64() == Some(1) && result["toVersion"].as_str() == Some(receipt.target.as_str()) => result,
        Ok(_) => {
            let reason = format!("The installer did not report a result for {}", receipt.target);
            receipt.phase = "failed".into();
            if !stopped_partway(&receipt) { receipt.reason = Some(reason.clone()); }
            return (receipt, Some(reason));
        }
    };
    let code = result["code"].as_i64().unwrap_or(-1);
    let outcome = result["outcome"].as_str().unwrap_or("");
    let message = result["message"].as_str().unwrap_or("Setup did not complete.").trim();
    read_setup_fields(&mut receipt, result);
    if outcome == "updated" && code == 0 && app_version == receipt.target {
        receipt.phase = "installed".into();
        receipt.reason = None;
        // Setup found no background service, so there is none to wait for.
        if result["service"].as_str() == Some("none") { receipt.outcome = Some("updated-app-only".into()); }
        return (receipt, None);
    }
    if matches!(outcome, "started-unconfirmed" | "updated-with-loss") && code == 23 && app_version == receipt.target {
        let reason = format!("Setup code 23: {message}");
        receipt.phase = "installed".into();
        receipt.reason = if outcome == "started-unconfirmed" { Some(message.to_string()) } else { None };
        return (receipt, if outcome == "updated-with-loss" { None } else { Some(reason) });
    }
    let reason = if code == 20 {
        if outcome == "agents-unreadable" { "This update is waiting because Cotal couldn't check which agents are running. Nothing is stopped.".into() }
        else if result["activeAgents"].as_u64() == Some(1) { "1 agent is running from this installation.".into() }
        else if let Some(count) = result["activeAgents"].as_u64() { format!("{count} agents are running from this installation.") }
        else { "An agent is running from this installation.".into() }
    } else { format!("Setup code {code}: {message}") };
    receipt.phase = "failed".into();
    // Setup that went back to the version before (26) finished what an earlier one had left partway.
    if !stopped_partway(&receipt) || matches!(code, 25 | 26) { receipt.reason = Some(reason.clone()); }
    // It is still partway, and this try says what was in its way, such as a program to close.
    else if matches!(code, 21 | 24) { receipt.reason = Some(format!("Setup code 25: {message}")); }
    (receipt, Some(reason))
}

fn read_setup_fields(receipt: &mut Receipt, result: &serde_json::Value) {
    receipt.code = Some(result["code"].as_i64().unwrap_or(-1));
    receipt.outcome = Some(result["outcome"].as_str().unwrap_or("").to_string());
    receipt.blocking = result.get("blocking").filter(|value| value.is_array()).cloned();
    if let Some(continuity) = result.get("continuity").filter(|value| value.is_object()) {
        receipt.continuity = Some(continuity.clone());
    }
}

/// The programs setup refused over that are still open now, as "name (pid)". `start` reads a process's start time, so another
/// process that has the same id by now does not count.
pub fn still_open(receipt: &Receipt, start: impl Fn(u32) -> Option<String>) -> Vec<String> {
    if receipt.phase != "failed" { return Vec::new(); }
    let rows = receipt.blocking.as_ref().and_then(|value| value.as_array());
    rows.into_iter().flatten().filter_map(|row| {
        if row["kind"].as_str() != Some("program") { return None; }
        let (name, birth) = (row["name"].as_str()?, row["birth"].as_str()?);
        let pid = u32::try_from(row["pid"].as_u64()?).ok()?;
        (start(pid)? == birth).then(|| format!("{name} ({pid})"))
    }).collect()
}

#[derive(Debug, PartialEq, Eq)]
pub enum AgentInventoryWait {
    Unreadable(&'static str),
    Occupied(String),
}

/// Checks the daemon's own status frame for held seats before an automatic Windows update handoff.
/// `status.agents` projects `Manager.hostedAgents()` (`[...this.agents.values()]`), the same `this.agents`
/// map counted by `Manager.hostedSeatCount()` (`this.agents.size`) in `managers-prepare-restart`.
pub fn active_agents_reason(frame: &serde_json::Value) -> Result<Option<AgentInventoryWait>, String> {
    if frame["ok"].as_bool() == Some(false) {
        if frame["error"]["code"].as_str() == Some("NOT_RUNNING") { return Ok(None); }
        return Err(frame["error"]["message"].as_str().unwrap_or("The background service status could not be read.").to_string());
    }
    if frame["ok"].as_bool() != Some(true) {
        return Err("The background service status is unavailable.".into());
    }
    let rows = frame["result"]["agents"].as_array().ok_or("The background service agent inventory is unavailable.")?;
    let mut names = Vec::new();
    for row in rows {
        if row["state"].as_str() != Some("read") {
            return Ok(Some(AgentInventoryWait::Unreadable("This update is waiting because Cotal couldn't check which agents are running. Nothing is stopped.")));
        }
        let agents = row["agents"].as_array().ok_or("The background service agent list is invalid.")?;
        for agent in agents {
            let name = agent["name"].as_str().unwrap_or("").trim();
            names.push(if name.is_empty() { "(unnamed)".to_string() } else { name.to_string() });
        }
    }
    if names.is_empty() {
        Ok(None)
    } else {
        Ok(Some(AgentInventoryWait::Occupied(if names.len() == 1 {
            format!("{} still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.", names[0])
        } else {
            format!("{} agents ({}) still use files that this update replaces, so the update installs when they finish. Nothing is stopped.", names.len(), names.join(", "))
        })))
    }
}
pub fn write(path: &Path, receipt: &Receipt) -> Result<(), String> {
    // Keep the durable schema readable by an older app that setup may reopen.
    // The enriched Receipt is still serialized to the current window over IPC.
    let durable = serde_json::json!({
        "schema": receipt.schema,
        "from": receipt.from,
        "target": receipt.target,
        "phase": receipt.phase,
        "reopen": receipt.reopen,
        "relaunchPending": receipt.relaunch_pending,
        "reason": receipt.reason,
    });
    fs::create_dir_all(path.parent().ok_or("Desktop result directory is unavailable.")?).map_err(|error| error.to_string())?;
    let temporary = path.with_extension(format!("{}.new", unique()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temporary).map_err(|error| error.to_string())?;
    file.write_all(&serde_json::to_vec(&durable).map_err(|error| error.to_string())?).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
    drop(file);
    fs::rename(temporary, path).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_setup_names_only_the_programs_that_are_still_open() {
        let installing = Receipt { schema: 1, from: "0.198.0".into(), target: "0.199.0".into(), phase: "installing".into(), reopen: false, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        let program = |pid: u32, birth: &str| serde_json::json!({"kind":"program","name":"node.exe","pid":pid,"birth":birth});
        let refused = serde_json::json!({"schema":1,"outcome":"refused","code":21,"message":"Close programs using this installation before retrying.","toVersion":"0.199.0",
            "blocking":[program(1, "10"), program(2, "20"), program(3, "30"), {"kind":"agent","name":"alpha","space":"work"}, {"kind":"program","name":"node.exe","pid":1}]});
        let (receipt, _) = reconcile_setup(installing, "0.198.0", Ok(Some(&refused)));
        // 1 still runs, 2 has ended and 3 is another process by now.
        let start = |pid: u32| match pid { 1 => Some("10".to_string()), 3 => Some("31".to_string()), _ => None };
        assert_eq!(still_open(&receipt, start), ["node.exe (1)"]);
        assert!(still_open(&receipt, |_| None).is_empty());
        assert!(still_open(&Receipt { phase: "installed".into(), ..receipt }, start).is_empty());
    }

    // The exact durable field list accepted by the v0.198.0 reader.
    #[derive(Deserialize, Serialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct PreviousReceipt {
        schema: u8,
        from: String,
        target: String,
        phase: String,
        reopen: bool,
        #[serde(default)]
        relaunch_pending: bool,
        reason: Option<String>,
    }

    #[test]
    fn enriched_session_receipt_writes_only_fields_the_previous_app_accepts() {
        let root = std::env::temp_dir().join(format!("cotal-receipt-compat-{}", unique()));
        fs::create_dir(&root).unwrap();
        let path = root.join("desktop-apply.json");
        let receipt = Receipt { schema: 1, from: "0.198.0".into(), target: "0.199.0".into(), phase: "failed".into(), reopen: true, relaunch_pending: true, reason: Some("Setup code 25: Setup stopped partway.".into()), code: Some(25), outcome: Some("refused".into()), blocking: Some(serde_json::json!([])), continuity: Some(serde_json::json!({"state":"pending"})), handover_until: Some(123) };
        write(&path, &receipt).unwrap();
        let bytes = fs::read(&path).unwrap();
        let previous: PreviousReceipt = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(previous.reason, receipt.reason);
        assert_eq!(serde_json::to_value(previous).unwrap(), serde_json::from_slice::<serde_json::Value>(&bytes).unwrap());
        let session = serde_json::to_value(&receipt).unwrap();
        assert_eq!(session["code"], 25);
        assert_eq!(session["outcome"], "refused");
        assert_eq!(session["continuity"]["state"], "pending");
        assert_eq!(session["handoverUntil"], 123);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_repersisted_interrupted_setup_keeps_install_again_recovery_on_reload() {
        let root = std::env::temp_dir().join(format!("cotal-receipt-recovery-{}", unique()));
        fs::create_dir(&root).unwrap();
        let path = root.join("desktop-apply.json");
        let receipt = Receipt { schema: 1, from: "0.198.0".into(), target: "0.199.0".into(), phase: "installing".into(), reopen: true, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        let setup = serde_json::json!({"schema":1,"outcome":"refused","code":25,"message":"Setup could not replace a file and stopped partway.","toVersion":"0.199.0","blocking":[],"continuity":{"state":"pending"}});
        let (reconciled, _) = reconcile_setup(receipt, "0.198.0", Ok(Some(&setup)));
        assert!(stopped_partway(&reconciled));
        write(&path, &reconciled).unwrap();
        let previous: PreviousReceipt = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(previous.phase, "failed");
        let restored = take_session(&path).unwrap().unwrap();
        assert!(stopped_partway(&restored), "the restored reason selects Install again");
        assert_eq!(restored.reason, reconciled.reason);
        let (hydrated, _) = reconcile_setup(restored, "0.198.0", Ok(Some(&setup)));
        assert!(stopped_partway(&hydrated));
        assert_eq!(hydrated.code, Some(25));
        assert_eq!(hydrated.outcome, reconciled.outcome);
        assert_eq!(hydrated.blocking, reconciled.blocking);
        assert_eq!(hydrated.continuity, reconciled.continuity);
        assert_eq!(hydrated.reason, reconciled.reason);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn the_wait_ends_at_the_deadline_whatever_a_single_read_did() {
        let until = Some(1_000);
        assert_eq!(after_read(Seen::Answered, 5_000, until), Step::Done, "an answer ends it, even late");
        assert_eq!(after_read(Seen::Silent, 999, until), Step::ReadAgain);
        assert_eq!(after_read(Seen::Silent, 1_000, until), Step::Record);
        assert_eq!(after_read(Seen::Silent, 9_000, until), Step::Record);
    }
    #[test]
    fn an_old_service_that_still_answers_is_not_recorded_as_a_replacement_that_did_not() {
        assert_eq!(after_read(Seen::OtherVersion, 999, Some(1_000)), Step::ReadAgain);
        assert_eq!(after_read(Seen::OtherVersion, 1_000, Some(1_000)), Step::Done);
        assert_eq!(after_read(Seen::OtherVersion, 0, None), Step::Done);
    }
    #[test]
    fn a_computer_with_no_service_set_up_ends_the_wait_with_no_record() {
        let refused = |code: &str, detail: serde_json::Value| serde_json::json!({"v":1,"event":"result","ok":false,"error":{"code":code,"message":"not running","detail":detail}});
        assert_eq!(seen(&refused("NOT_RUNNING", serde_json::json!({"installed":false})), "0.198.0"), Seen::NotSetUp);
        for (now, until) in [(0, Some(1_000)), (9_000, Some(1_000)), (0, None)] {
            assert_eq!(after_read(Seen::NotSetUp, now, until), Step::Done, "at {now} with {until:?}");
        }
        for frame in [
            refused("NOT_RUNNING", serde_json::json!({"installed":true})),
            refused("NOT_RUNNING", serde_json::json!({"installed":true,"stopped":"by-you"})),
            refused("NOT_RUNNING", serde_json::Value::Null),
            refused("NOT_ANSWERING", serde_json::json!({"installed":false})),
            serde_json::json!({}),
        ] {
            assert_eq!(seen(&frame, "0.198.0"), Seen::Silent, "{frame}");
        }
        let answer = serde_json::json!({"ok":true,"result":{"version":"0.198.0"}});
        assert_eq!(seen(&answer, "0.198.0"), Seen::Answered);
        assert_eq!(seen(&answer, "0.198.1"), Seen::OtherVersion);
    }
    #[test]
    fn an_unusable_deadline_reads_once_and_records_at_once() {
        assert!(deadline_come(0, None));
        assert_eq!(after_read(Seen::Silent, 0, None), Step::Record);
        assert_eq!(after_read(Seen::Answered, 0, None), Step::Done);
    }
    #[test]
    fn the_not_confirmed_record_names_its_outcome_and_code_as_fields() {
        let record = not_confirmed("0.198.0");
        assert_eq!(serde_json::to_value(&record).unwrap(), serde_json::json!({"target":"0.198.0","outcome":"started-unconfirmed","code":23}));
    }
    #[test]
    fn the_session_receipt_carries_the_not_confirmed_record_as_the_window_halfs_fields_and_the_file_does_not() {
        let mut receipt: Receipt = serde_json::from_slice(br#"{"schema":1,"from":"a","target":"b","phase":"installed","reopen":true,"relaunchPending":true,"reason":null}"#).unwrap();
        receipt.outcome = Some(NOT_CONFIRMED_OUTCOME.into()); receipt.code = Some(i64::from(NOT_CONFIRMED_CODE));
        let value = serde_json::to_value(&receipt).unwrap();
        assert_eq!(value["outcome"], "started-unconfirmed");
        assert_eq!(value["code"], 23);
        let path = std::env::temp_dir().join(format!("cotal-record-file-{}", unique()));
        fs::create_dir(&path).unwrap();
        let file = path.join("desktop-apply.json");
        write(&file, &receipt).unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert!(!text.contains("started-unconfirmed") && !text.contains("\"code\""), "the durable file keeps its old fields only");
        fs::remove_dir_all(&path).unwrap();
    }
    #[test]
    fn the_handover_deadline_is_the_result_time_plus_the_constant_and_never_later_than_that_from_now() {
        let now = 1_800_000_000_000;
        assert_eq!(handover_until(Some(now - 10_000), now), Some(now - 10_000 + HANDOVER_PENDING_MS));
        assert_eq!(handover_until(Some(now), now), Some(now + HANDOVER_PENDING_MS));
        assert_eq!(handover_until(Some(now + CLOCK_TOLERANCE_MS), now), Some(now + HANDOVER_PENDING_MS), "a time inside the tolerance counts as now");
        assert_eq!(handover_until(Some(now + CLOCK_TOLERANCE_MS + 1), now), None, "a time beyond the tolerance is a moved clock");
        assert_eq!(handover_until(None, now), None);
        assert!(handover_until(Some(now - 3 * 86_400_000), now).unwrap() < now, "a days-old result has an expired deadline");
    }
    #[test]
    fn a_session_receipt_carries_its_deadline_but_the_file_never_does() {
        let root = std::env::temp_dir().join(format!("cotal-receipt-deadline-{}", unique()));
        fs::create_dir(&root).unwrap();
        let path = root.join("receipt.json");
        let receipt = Receipt { schema: 1, from: "0.164.8".into(), target: "0.164.9".into(), phase: "installed".into(), reopen: true, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        write(&path, &receipt).unwrap();
        let taken = take_session(&path).unwrap().unwrap();
        assert!(taken.handover_until.is_some_and(|until| until > 5), "set from the file time, not from the file contents");
        fs::write(&path, br#"{"schema":1,"from":"a","target":"b","phase":"installed","reopen":true,"relaunchPending":true,"reason":null,"handoverUntil":5}"#).unwrap();
        assert!(take_session(&path).is_err(), "a file that names the deadline is not a receipt");
        fs::remove_dir_all(&root).unwrap();
    }
    #[test]
    fn result_is_consumed_once_and_bad_result_moved_aside() {
        let root = std::env::temp_dir().join(format!("cotal-result-{}", unique()));
        fs::create_dir(&root).unwrap();
        let path = root.join("desktop-apply.json");
        let receipt = Receipt { schema: 1, from: "0.164.8".into(), target: "0.164.9".into(), phase: "installed".into(), reopen: true, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        write(&path, &receipt).unwrap();
        let original_time = fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(take_session(&path).unwrap().unwrap().target, "0.164.9");
        assert!(take_session(&path).unwrap().is_none());
        let handover = path.with_file_name("desktop-handover.json");
        assert_eq!(read(&handover).unwrap().unwrap().target, "0.164.9");
        assert_eq!(fs::metadata(&handover).unwrap().modified().unwrap(), original_time);
        assert!(take_session(&path).unwrap().is_none(), "the retained hand-over is never a second app session receipt");
        for phase in ["installing", "failed"] {
            write(&path, &receipt).unwrap();
            take_session(&path).unwrap();
            let mut unsuccessful = receipt.clone();
            unsuccessful.phase = phase.into();
            unsuccessful.reason = Some("test process name and pid".into());
            write(&path, &unsuccessful).unwrap();
            assert_eq!(take_session(&path).unwrap().unwrap().phase, phase);
            assert!(!path.exists());
            assert!(!handover.exists());
            assert!(take_session(&path).unwrap().is_none());
        }
        write(&path, &receipt).unwrap();
        take_session(&path).unwrap();
        fs::write(&path, r#"{"schema":999,"future":true}"#).unwrap();
        assert!(take_session(&path).is_err());
        assert!(!handover.exists(), "an invalid newer receipt supersedes the old hand-over");
        assert!(take_session(&path).unwrap().is_none());
        assert_eq!(fs::read_dir(&root).unwrap().filter(|file| file.as_ref().unwrap().path().extension().unwrap() == "invalid").count(), 1);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn a_current_check_retires_failed_result_but_not_success() {
        let root = std::env::temp_dir().join(format!("cotal-result-{}", unique()));
        fs::create_dir(&root).unwrap();
        let path = root.join("desktop-apply.json");
        let mut receipt = Receipt { schema: 1, from: "0.164.8".into(), target: "0.164.9".into(), phase: "failed".into(), reopen: false, relaunch_pending: false, reason: Some("test".into()), code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        receipt.phase = "installed".into();
        write(&path, &receipt).unwrap();
        take_session(&path).unwrap();
        let handover = path.with_file_name("desktop-handover.json");
        assert!(handover.exists());
        receipt.phase = "failed".into();
        write(&path, &receipt).unwrap(); clear_failed(&path).unwrap(); assert!(!path.exists());
        assert!(!handover.exists(), "clearing a newer failure cannot revive the old hand-over");
        receipt.phase = "installed".into(); write(&path, &receipt).unwrap(); clear_failed(&path).unwrap(); assert!(path.exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn windows_setup_result_reconciles_installed_and_refused_receipts() {
        let base = Receipt { schema: 1, from: "0.164.8".into(), target: "0.164.9".into(), phase: "installing".into(), reopen: false, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
        let updated = serde_json::json!({"schema":1,"outcome":"updated","code":0,"message":"Cotal 0.164.9 is installed and its background service is running.","toVersion":"0.164.9"});
        let (installed, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(Some(&updated)));
        assert_eq!(installed.phase, "installed");
        assert!(installed.reason.is_none());
        assert!(reason.is_none());
        let app_only = serde_json::json!({"schema":1,"outcome":"updated","code":0,"service":"none","toVersion":"0.164.9"});
        let (installed_app_only, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(Some(&app_only)));
        assert_eq!(installed_app_only.phase, "installed");
        assert_eq!(installed_app_only.outcome.as_deref(), Some("updated-app-only"));
        assert_eq!(installed_app_only.code, Some(0));
        assert!(reason.is_none());
        let unconfirmed = serde_json::json!({"schema":1,"outcome":"started-unconfirmed","code":23,"message":"Cotal 0.164.9 is installed and service startup was requested, but readiness was not confirmed within 60 seconds. Check cotal daemon status.","toVersion":"0.164.9"});
        let (code23, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(Some(&unconfirmed)));
        assert_eq!(code23.phase, "installed");
        assert_eq!(code23.outcome.as_deref(), Some("started-unconfirmed"));
        let message = unconfirmed["message"].as_str().unwrap();
        assert_eq!(code23.reason.as_deref(), Some(message));
        assert_eq!(code23.code, Some(23));
        assert!(installed.outcome.as_deref() == Some("updated") && installed.code == Some(0), "a confirmed update carries its own outcome, not the record");
        assert_eq!(reason.as_deref(), Some(format!("Setup code 23: {message}").as_str()));
        let loss = serde_json::json!({"schema":1,"outcome":"updated-with-loss","code":23,"toVersion":"0.164.9","continuity":{"state":"lost","lost":[{"kind":"agent","name":"writer","space":"team","now":"absent"}]}});
        let (lost, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(Some(&loss)));
        assert_eq!(lost.phase, "installed");
        assert_eq!(lost.outcome.as_deref(), Some("updated-with-loss"));
        assert_eq!(lost.continuity.as_ref().unwrap()["state"], "lost");
        assert!(reason.is_none());
        let occupied = serde_json::json!({"schema":1,"outcome":"refused","code":20,"activeAgents":1,"message":"1 agent(s) are running. Stop them and choose Retry.","toVersion":"0.164.9"});
        let (refused, reason) = reconcile_setup(base.clone(), "0.164.8", Ok(Some(&occupied)));
        assert_eq!(refused.phase, "failed");
        assert!(refused.relaunch_pending);
        assert!(!refused.reopen);
        assert_eq!(refused.code, Some(20));
        assert_eq!(refused.outcome.as_deref(), Some("refused"));
        assert_eq!(reason.as_deref(), Some("1 agent is running from this installation."));
        assert_eq!(refused.reason, reason);
        let (missing_on_target, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(None));
        assert_eq!(missing_on_target.phase, "failed");
        assert_eq!(reason.as_deref(), Some("The installer did not report a result for 0.164.9"));
        let wrong_target = serde_json::json!({"schema":1,"outcome":"updated","code":0,"message":"Cotal 0.164.8 is installed.","toVersion":"0.164.8"});
        let (mismatched, reason) = reconcile_setup(base.clone(), "0.164.9", Ok(Some(&wrong_target)));
        assert_eq!(mismatched.phase, "failed");
        assert_eq!(reason.as_deref(), Some("The installer did not report a result for 0.164.9"));
        let (parse_err, reason) = reconcile_setup(base.clone(), "0.164.9", Err("Setup result is invalid JSON: expected value at line 1 column 1"));
        assert_eq!(parse_err.phase, "failed");
        assert_eq!(reason.as_deref(), Some("Setup result is invalid JSON: expected value at line 1 column 1"));
        // Cotal was still closing when setup was ready to replace files: nothing changed, and the
        // previous version relaunched. The app turns this code into one Try again.
        let closing = serde_json::json!({"schema":1,"outcome":"refused","code":24,"message":"Programs from this installation were still running when setup was ready to replace its files: node.exe (5724). No files were replaced. The previous version is still installed and its background service is running.","toVersion":"0.164.9"});
        let (still_closing, reason) = reconcile_setup(base.clone(), "0.164.8", Ok(Some(&closing)));
        assert_eq!(still_closing.phase, "failed");
        assert!(reason.as_deref().is_some_and(|reason| reason.starts_with("Setup code 24: ")));
        // A copy that stopped partway is never reported as installed.
        let partway = serde_json::json!({"schema":1,"outcome":"refused","code":25,"message":"Setup could not replace a file and stopped partway. Run the installer again to finish.","toVersion":"0.164.9"});
        let (stopped, reason) = reconcile_setup(base, "0.164.9", Ok(Some(&partway)));
        assert_eq!(stopped.phase, "failed");
        assert!(reason.as_deref().is_some_and(|reason| reason.starts_with("Setup code 25: ")));
        let mut retry = stopped;
        retry.phase = "installing".into();
        // No answer from the next try leaves what is known. A refused one says which program was in its way.
        let (silent, _) = reconcile_setup(retry.clone(), "0.164.8", Ok(None));
        assert_eq!(silent.reason, retry.reason);
        for code in [24, 21] {
            let message = format!("Close programs using this installation before retrying: node.exe (57{code}).");
            let refused = serde_json::json!({"schema":1,"outcome":"refused","code":code,"message":message,"toVersion":"0.164.9"});
            let (after, reason) = reconcile_setup(retry.clone(), "0.164.8", Ok(Some(&refused)));
            assert!(stopped_partway(&after));
            assert_eq!(after.reason.as_deref(), Some(format!("Setup code 25: {message}").as_str()));
            assert_eq!(reason.as_deref(), Some(format!("Setup code {code}: {message}").as_str()));
            retry = Receipt { phase: "installing".into(), ..after };
        }
        // The version before is back, after the next try or after a restart of the computer: its files are whole again and its service runs.
        let back = serde_json::json!({"schema":1,"outcome":"went-back","code":26,"message":"The update to Cotal 0.164.9 did not work, so Cotal 0.164.8 is installed again and its background service is running. What happened: Its background service ended twice right after its start.","fromVersion":"0.164.8","toVersion":"0.164.9"});
        for phase in ["installing", "failed"] {
            retry.phase = phase.into();
            let (retry, _) = reconcile_setup(retry.clone(), "0.164.8", Ok(Some(&back)));
            assert!(!stopped_partway(&retry), "{phase}");
            assert_eq!((retry.phase.as_str(), retry.code, retry.from.as_str()), ("failed", Some(26), "0.164.8"));
            assert!(retry.reason.unwrap().starts_with("Setup code 26: The update to Cotal 0.164.9 did not work"));
        }
    }
    #[test]
    fn an_unrecorded_install_is_read_from_the_running_version() {
        let base = Receipt { schema: 1, from: "0.164.8".into(), target: "0.164.9".into(), phase: "installing".into(), reopen: true, relaunch_pending: true, reason: None, code: None, outcome: None, blocking: None, continuity: None, handover_until: Some(60_000) };
        let installed = finish_unrecorded(base.clone(), "0.164.9").expect("the target is running");
        assert_eq!(installed.phase, "installed");
        assert!(installed.relaunch_pending && installed.reopen && installed.reason.is_none());
        assert_eq!(installed.handover_until, Some(60_000), "the service wait keeps the record's deadline");
        let unfinished = finish_unrecorded(base.clone(), "0.164.8").expect("the old version is running");
        assert_eq!(unfinished.phase, "failed");
        assert!(!unfinished.relaunch_pending && unfinished.reason.is_none() && unfinished.handover_until.is_none());
        assert_eq!(unfinished.target, "0.164.9");
        assert!(finish_unrecorded(base.clone(), "0.164.10").is_none(), "a newer build installed by hand supersedes the record");
        assert!(finish_unrecorded(Receipt { target: "0.164.9-rc.1".into(), ..base.clone() }, "0.164.9").is_none(), "a prerelease orders before its release");
        assert_eq!(finish_unrecorded(Receipt { target: "not-a-version".into(), ..base.clone() }, "0.164.9").unwrap().phase, "failed");
        for phase in ["installed", "failed"] {
            let kept = finish_unrecorded(Receipt { phase: phase.into(), ..base.clone() }, "0.164.10").expect("a written result stays");
            assert_eq!(kept.phase, phase);
            assert!(kept.relaunch_pending);
        }
    }
    #[test]
    fn active_agents_reason_blocks_automatic_handoff_when_agents_run_or_are_unreadable() {
        let not_running = serde_json::json!({"ok":false,"error":{"code":"NOT_RUNNING","message":"not running"}});
        assert_eq!(active_agents_reason(&not_running).unwrap(), None);
        let idle = serde_json::json!({"ok":true,"result":{"agents":[{"space":"team","state":"read","agents":[]}]}});
        assert_eq!(active_agents_reason(&idle).unwrap(), None);
        let exited_still_held = serde_json::json!({"ok":true,"result":{"agents":[{"space":"team","state":"read","agents":[{"name":"held_seat","state":"exited"}]}]}});
        assert_eq!(active_agents_reason(&exited_still_held).unwrap(), Some(AgentInventoryWait::Occupied("held_seat still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.".into())));
        let busy = serde_json::json!({"ok":true,"result":{"agents":[{"space":"team","state":"read","agents":[{"name":"upgrade_fixture","state":"running"}]}]}});
        assert_eq!(active_agents_reason(&busy).unwrap(), Some(AgentInventoryWait::Occupied("upgrade_fixture still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.".into())));
        let unreadable = serde_json::json!({"ok":true,"result":{"agents":[{"space":"team","state":"unreadable"}]}});
        assert_eq!(active_agents_reason(&unreadable).unwrap(), Some(AgentInventoryWait::Unreadable("This update is waiting because Cotal couldn't check which agents are running. Nothing is stopped.")));
    }
}
