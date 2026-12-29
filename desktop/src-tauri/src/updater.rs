pub use crate::update_view::UpdateView;

#[cfg(all(feature = "updater-e2e", not(debug_assertions)))]
compile_error!("The updater-e2e feature requires debug assertions");

#[cfg(all(feature = "updater-e2e", debug_assertions))]
const ENDPOINT: &str = env!("COTAL_UPDATER_TEST_ENDPOINT");
#[cfg(not(all(feature = "updater-e2e", debug_assertions)))]
const ENDPOINT: &str = "https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json";

/// Whether this build carries the updater: a configured macOS or Windows build.
pub const fn can_update() -> bool { cfg!(all(cotal_updater, not(target_os = "linux"))) }

pub fn compiled_config() -> serde_json::Value {
    serde_json::json!({"schema":1,"endpoints":[ENDPOINT],"test":cfg!(feature = "updater-e2e")})
}

#[cfg(all(not(cotal_updater), not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_check() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub async fn app_update_download() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub fn app_update_cancel() -> bool { false }

#[cfg(all(not(cotal_updater), not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_apply() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(all(not(cotal_updater), not(target_os = "linux")))]
#[tauri::command]
pub fn app_update_receipt() -> Result<Option<serde_json::Value>, String> { Ok(None) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub fn app_update_service_record() -> Result<Option<serde_json::Value>, String> { Ok(None) }

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle, manual: bool) -> Result<UpdateView, String> {
    use crate::linux_update::{check_result, check_skips, receipt_revision, request, snapshot};
    let version = app.package_info().version.to_string();
    let before = snapshot(&version).await?;
    if !manual || check_skips(before.phase) { return Ok(before); }
    let revision = receipt_revision();
    let result = request("check").await;
    let after = snapshot(&version).await?;
    check_result(result, after, revision, receipt_revision())
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn app_update_apply(app: tauri::AppHandle, explicit: bool) -> Result<UpdateView, String> {
    use crate::linux_update::{apply_request, policy, request, snapshot};
    let version = app.package_info().version.to_string();
    let before = snapshot(&version).await?;
    if !explicit { return Ok(before); }
    // An unread policy sends nothing; the view carries it, and the window says it couldn't confirm the switch.
    if matches!(before.install_pause, Some("paused" | "running")) { return Ok(before); }
    let Some(mode) = apply_request(before.phase, policy()) else { return Ok(before) };
    let result = request(mode).await;
    let after = snapshot(&version).await?;
    if after.phase != "failed" { result?; }
    Ok(after)
}

/// Request the administrator install for a pause, an unreadable result, or an unconfirmed run with an unknown pause answer.
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn app_update_resolve(app: tauri::AppHandle) -> Result<UpdateView, String> {
    let version = app.package_info().version.to_string();
    let before = crate::linux_update::snapshot(&version).await?;
    if !crate::linux_update::resolve_starts(&before) { return Ok(before); }
    let result = crate::linux_update::request("admin-install").await;
    let after = crate::linux_update::snapshot(&version).await?;
    if after.phase != "failed" { result?; }
    Ok(after)
}

/// Only the Linux package's system updater can pause; elsewhere there is nothing to resolve.
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub fn app_update_resolve() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn app_update_receipt() -> Result<Option<crate::update_receipt::Receipt>, String> {
    crate::linux_update::applied()
}

// The Linux receipt command and Tauri's conversion of its result into the invoke response, on a disposable machine
// prepared for one case at a time. Each test is ignored, reads only, and runs only when the environment names its
// case; the command reads the fixed paths it reads in production. They do not exercise the invoke handler or the
// webview transport.
#[cfg(all(test, feature = "desktop", target_os = "linux"))]
mod linux_receipt_response_tests {
    use tauri::ipc::{InvokeError, InvokeResponse, InvokeResponseBody};

    /// The disposable machine names the one case it was prepared for. Nothing is read before this holds.
    fn prepared_for(case: &str) {
        let named = std::env::var("COTAL_DISPOSABLE_LINUX_RECEIPT_CASE").unwrap_or_default();
        assert_eq!(named, case, "not a disposable machine prepared for this case; nothing was read");
    }

    fn response() -> InvokeResponse {
        super::app_update_receipt().map_err(InvokeError::from).into()
    }

    fn json(response: InvokeResponse) -> serde_json::Value {
        match response {
            InvokeResponse::Ok(InvokeResponseBody::Json(text)) => serde_json::from_str(&text).expect("the response body is JSON"),
            other => panic!("expected a JSON response, got {other:?}"),
        }
    }

    fn rejection(response: InvokeResponse) -> serde_json::Value {
        match response {
            InvokeResponse::Err(InvokeError(value)) => value,
            other => panic!("expected a rejection, got {other:?}"),
        }
    }

    #[test]
    #[ignore = "disposable Linux machine only"]
    fn packaged_valid_installed_receipt_resolves_to_the_bare_receipt() {
        prepared_for("packaged-valid");
        assert!(crate::linux_update::packaged(), "this case runs as the packaged app");
        assert_eq!(json(response()), serde_json::json!({
            "schema": 1, "from": "0.206.0", "target": "0.207.0", "phase": "installed", "reopen": false,
            "relaunchPending": false, "reason": null,
        }));
    }

    #[test]
    #[ignore = "disposable Linux machine only"]
    fn packaged_absent_receipt_resolves_to_null() {
        prepared_for("packaged-absent");
        assert!(crate::linux_update::packaged(), "this case runs as the packaged app");
        assert_eq!(json(response()), serde_json::Value::Null);
    }

    #[test]
    #[ignore = "disposable Linux machine only"]
    fn packaged_malformed_receipt_rejects_as_invalid() {
        prepared_for("packaged-malformed");
        assert!(crate::linux_update::packaged(), "this case runs as the packaged app");
        assert_eq!(rejection(response()), serde_json::json!("Desktop update result is invalid."));
    }

    #[test]
    #[ignore = "disposable Linux machine only"]
    fn packaged_oversized_receipt_rejects_as_too_large() {
        prepared_for("packaged-oversized");
        assert!(crate::linux_update::packaged(), "this case runs as the packaged app");
        assert_eq!(rejection(response()), serde_json::json!("Desktop update result is too large."));
    }

    #[test]
    #[ignore = "disposable Linux machine only"]
    fn unadmitted_process_with_a_valid_receipt_resolves_to_null() {
        prepared_for("unadmitted-valid");
        assert!(!crate::linux_update::packaged(), "this case runs as a process the package gate refuses");
        assert_eq!(json(response()), serde_json::Value::Null);
    }
}

#[cfg(all(test, not(cotal_updater), not(target_os = "linux")))]
mod disabled_tests {
    #[test]
    fn no_key_commands_cannot_produce_a_candidate_or_download() {
        let view = tauri::async_runtime::block_on(super::app_update_check()).unwrap();
        assert_eq!(view.phase, "unconfigured");
        assert!(view.version.is_none());
        assert!(view.checked_at.is_none());
        assert!(view.reason.unwrap().contains("installer"));
        let downloaded = tauri::async_runtime::block_on(super::app_update_download()).unwrap();
        assert_eq!(downloaded.phase, "unconfigured");
        assert!(downloaded.version.is_none());
        assert!(downloaded.downloaded.is_none());
        let applied = tauri::async_runtime::block_on(super::app_update_apply()).unwrap();
        assert_eq!(applied.phase, "unconfigured");
        assert!(super::app_update_receipt().unwrap().is_none());
    }
}

/// The update result as the window receives it. A record taken when the process opened, with no setup holding
/// the mutex then, is a start-up outcome. Otherwise the result is owed: while a setup holds the mutex the window
/// is told so, while the check cannot tell it is told that (never completion), and once no setup holds it the
/// record is taken once, as a late outcome. An outcome is kept and handed out unchanged to every ask in this
/// process until a new install starts; a setup that holds the mutex again ends it, and that setup's end is a new
/// attempt. Nothing here records whether a window showed an outcome: only the window knows that.
#[cfg(any(test, all(cotal_updater, not(target_os = "linux"))))]
pub(crate) mod delivery {
    use crate::setup_state::SetupMutex;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Taken { Startup, Late }

    /// What one take of the record found.
    #[derive(Clone, Debug, PartialEq)]
    pub enum Found<R> { Record(R), Nothing, Unreadable }

    #[derive(Clone, Debug, PartialEq)]
    pub struct Outcome<R> { pub attempt: String, pub taken: Taken, pub found: Found<R> }

    #[derive(Clone, Debug, PartialEq)]
    pub enum Answer<R> { Held, Unknown, Outcome(Outcome<R>) }

    enum State<R> { Owed, Kept(Outcome<R>) }

    /// Held under one lock with the take and with every clear of the record on disk, so neither can act on a
    /// state the other has already changed.
    pub struct Delivery<R> { nonce: String, attempts: u64, state: State<R> }

    impl<R: Clone> Delivery<R> {
        /// The process opens. `found` is the start-up take when no setup held the mutex, `None` when it is owed.
        pub fn open(nonce: String, found: Option<Found<R>>) -> Self {
            let mut delivery = Self { nonce, attempts: 0, state: State::Owed };
            if let Some(found) = found {
                let outcome = delivery.outcome(Taken::Startup, found);
                delivery.state = State::Kept(outcome);
            }
            delivery
        }
        fn outcome(&mut self, taken: Taken, found: Found<R>) -> Outcome<R> {
            self.attempts += 1;
            Outcome { attempt: format!("{}-{}", self.nonce, self.attempts), taken, found }
        }
        /// One ask from a window. Only an absent mutex while the result is owed reads the disk, and then once.
        pub fn ask(&mut self, mutex: SetupMutex, take: impl FnOnce() -> Found<R>) -> Answer<R> {
            if mutex == SetupMutex::Held { self.state = State::Owed; return Answer::Held; }
            if let State::Kept(outcome) = &self.state { return Answer::Outcome(outcome.clone()); }
            if mutex == SetupMutex::Unknown { return Answer::Unknown; }
            let found = take();
            let outcome = self.outcome(Taken::Late, found);
            self.state = State::Kept(outcome.clone());
            Answer::Outcome(outcome)
        }
        /// Whether the record on disk is still owed to a window, so no clear may touch it.
        pub fn owed(&self) -> bool { matches!(self.state, State::Owed) }
        /// Clears the record on disk only when it is not owed.
        pub fn clear_unless_owed(&self, clear: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
            if self.owed() { Ok(()) } else { clear() }
        }
        /// A new install starts: the kept outcome belonged to an attempt that is over, so it is replaced by a new
        /// attempt with nothing to report, and the record the install writes is not owed to a window.
        pub fn install_started(&mut self) {
            if !self.owed() {
                let outcome = self.outcome(Taken::Late, Found::Nothing);
                self.state = State::Kept(outcome);
            }
        }
    }

    impl<R: serde::Serialize> Answer<R> {
        /// `{ "deferred": "held" | "unknown" }` or `{ "attempt", "taken": "startup" | "late", "result": receipt |
        /// null | { "unreadable": true } }`.
        pub fn to_json(&self) -> serde_json::Value {
            match self {
                Answer::Held => serde_json::json!({ "deferred": "held" }),
                Answer::Unknown => serde_json::json!({ "deferred": "unknown" }),
                Answer::Outcome(outcome) => serde_json::json!({
                    "attempt": outcome.attempt,
                    "taken": match outcome.taken { Taken::Startup => "startup", Taken::Late => "late" },
                    "result": match &outcome.found {
                        Found::Record(record) => serde_json::to_value(record).unwrap_or(serde_json::Value::Null),
                        Found::Nothing => serde_json::Value::Null,
                        Found::Unreadable => serde_json::json!({ "unreadable": true }),
                    },
                }),
            }
        }
    }
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
mod configured {
    use super::UpdateView;
    use crate::update_view::{Cache, UpdateReasonCode};
    use crate::update_check_time::{cached_reason, cached_success, last_success};
    use crate::{app_activity::Activity, read_limit::limited, request_slots::{begin_automatic, Begin, RequestSlots}, running_requests::{unless_stopped, RunningRequests}, DesktopRequest};
    use std::{fs, io::{Read, Write}, sync::Mutex, time::{Duration, SystemTime, UNIX_EPOCH}};
    use tauri::{AppHandle, Emitter, Manager};
    use tauri_plugin_updater::{Error, Update, UpdaterBuilder, UpdaterExt};
    use tokio::sync::Mutex as AsyncMutex;

    use super::ENDPOINT;
    use super::delivery::{Delivery, Found};
    use crate::setup_state::SetupMutex;
    use crate::update_run::{self, Run};
    const DOWNLOAD_STALL_LIMIT: Duration = Duration::from_secs(30);
    /// Stands after "Version X is available." for the version that setup took back here.
    const LEFT_OUT: &str = "It didn't work on this computer before, so Cotal doesn't install it by itself.";
    fn left_out(version: &str) -> bool { crate::setup_state::left_out().as_deref() == Some(version) }
    /// The one download, among the requests the person can stop.
    const DOWNLOAD: u32 = 0;

    fn updater_builder(app: &AppHandle) -> Result<UpdaterBuilder, Error> {
        Ok(app.updater_builder().endpoints(vec![ENDPOINT.parse()?])?
            .configure_client(|client| client.connect_timeout(DOWNLOAD_STALL_LIMIT).read_timeout(DOWNLOAD_STALL_LIMIT)))
    }
    /// What a person reads when the updater library's check fails. The library's own words name its parser and the address.
    fn check_failure(error: &Error) -> String {
        eprintln!("Desktop update check failed: {error}");
        match error {
            Error::Reqwest(cause) if !cause.is_decode() => "Cotal couldn't reach the update server. Nothing was installed.",
            Error::Reqwest(_) | Error::Serialization(_) => "Cotal couldn't read the update information for this release. Nothing was installed.",
            _ => "Cotal couldn't check for an update. Nothing was installed.",
        }.into()
    }
    /// What a person reads when the library's install fails. It unpacks a Mac archive before it moves any app, so a damaged
    /// one is a read error here. Only `PreviousAppNotRestored` leaves the app away from its place.
    fn install_failure(error: &Error) -> String {
        use std::io::ErrorKind;
        eprintln!("Desktop update install failed: {error}");
        match error {
            Error::InvalidUpdaterFormat | Error::BinaryNotFoundInArchive => "The downloaded update isn't a valid installer. Nothing was installed.".into(),
            Error::PreviousAppNotRestored(kept) => format!("The update couldn't be installed, and the previous app couldn't be put back. It is now at {}.", kept.display()),
            Error::Io(cause) => match cause.kind() {
                ErrorKind::InvalidInput | ErrorKind::InvalidData | ErrorKind::UnexpectedEof => "The downloaded update isn't a valid installer. Nothing was installed.",
                ErrorKind::StorageFull => "There isn't enough disk space to install the update. Nothing was installed.",
                ErrorKind::PermissionDenied => "Cotal didn't get permission to replace the app. Nothing was installed.",
                _ => "Cotal couldn't install the update. Nothing was installed.",
            }.into(),
            _ => "Cotal couldn't install the update. Nothing was installed.".into(),
        }
    }
    struct Pending { view: UpdateView, update: Option<Update>, bytes: Option<Vec<u8>> }
    /// What the start-up wait needs from the receipt it took: the target, and the deadline the guard also uses.
    struct Watch { target: String, until: Option<u64> }
    pub struct Updates {
        gate: AsyncMutex<()>, pending: Mutex<Pending>, receipt: Mutex<Option<Result<Receipt, String>>>, watch: Mutex<Option<Watch>>, service: Mutex<Option<ServiceRecord>>,
        /// The result as windows receive it; `receipt` above stays what `reopen` reads: the start-up take, or what `read_ahead` found.
        delivery: Mutex<Delivery<Receipt>>,
        /// The update this process runs for every caller, while it holds the record in `desktop-update-run.json`.
        run: Mutex<Option<Run>>,
        stoppable: RunningRequests,
        #[cfg(all(windows, feature = "updater-e2e"))]
        receipt_reads: std::sync::atomic::AtomicU64,
    }
    impl Default for Updates {
        fn default() -> Self {
            Self { gate: AsyncMutex::new(()), pending: Mutex::new(Pending {
                view: UpdateView { phase: "idle", reason: None, ..UpdateView::disabled() }, update: None, bytes: None,
            }), receipt: Mutex::new(None), watch: Mutex::new(None), service: Mutex::new(None),
                delivery: Mutex::new(Delivery::open(nonce(), None)),
                run: Mutex::new(None),
                stoppable: RunningRequests::default(),
                #[cfg(all(windows, feature = "updater-e2e"))]
                receipt_reads: std::sync::atomic::AtomicU64::new(0),
            }
        }
    }
    fn read_cache(app: &AppHandle) -> Result<Updates, String> {
        let state = Updates::default();
        let path = app.path().app_config_dir().map_err(|error| error.to_string())?.join("desktop-update.json");
        let file = match fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(state),
            Err(error) => return Err(error.to_string()),
        };
        let mut bytes = Vec::new();
        file.take(262_145).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
        if bytes.len() > 262_144 { return Err("Desktop update cache is too large.".into()); }
        let cache: Cache = serde_json::from_slice(&bytes).map_err(|_| "Desktop update cache is invalid.")?;
        if !matches!(cache.v, 1 | 2) || cache.checked_at > now() { return Err("Desktop update cache is unsupported.".into()); }
        let updater = updater_builder(app).and_then(|builder| builder.build()).map_err(|error| check_failure(&error))?;
        let restored = cache.release.map(|release| updater.restore_update(release)).transpose().map_err(|error| check_failure(&error))?.flatten();
        with_pending(&state, |pending| {
            pending.view.phase = match cache.phase.as_str() {
                "current" if restored.is_none() => "current",
                "available" | "ready" if restored.is_some() => "available",
                "preparing" => "preparing",
                "failed" => "failed",
                _ => "idle",
            };
            pending.view.reason = cached_reason(&cache.phase, cache.reason);
            pending.view.version = restored.as_ref().map(|update| update.version.clone());
            if pending.view.phase == "available" && pending.view.version.as_deref().is_some_and(left_out) { pending.view.reason = Some(LEFT_OUT.into()); }
            pending.view.checked_at = cached_success(cache.v, &cache.phase, cache.checked_at);
            pending.update = restored;
        })?;
        Ok(state)
    }
    pub fn load(app: &AppHandle) -> Updates {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let state = match read_cache(app) {
            Ok(state) => state,
            Err(reason) => {
                let state = Updates::default();
                // Cache damage is visible in Settings but must not keep the app window from starting.
                if let Ok(mut pending) = state.pending.lock() { pending.view.phase = "failed"; pending.view.reason = Some(reason); }
                state
            }
        };
        // The executable cannot change location during this process. This is
        // independent of a dismissed move offer and never grants admission. It is the updater's own
        // location rule, so the gate in updater_location and this mark always agree.
        if matches!(crate::native_presence::update_needs_move(app), Ok(true)) {
            if let Ok(mut pending) = state.pending.lock() { pending.view.move_required = Some(true); }
        }
        // A window opened while setup still runs must not read the update result: setup has not written it
        // yet, so it would be recorded as failed. The record stays owed to the window, which asks for it once no
        // setup holds the mutex. A check that cannot tell is not the end of a setup either.
        let mutex = crate::setup_state::mutex_state();
        let setup_running = mutex != SetupMutex::Absent;
        let saved = if setup_running { None } else { take_record(app, &state) };
        // Where the service is started by the updater itself and no setup records the outcome, the start-up
        // waits for it to answer. Windows setup writes its own record (code 23) into the receipt.
        #[cfg(not(target_os = "windows"))]
        if let Some(Ok(receipt)) = &saved {
            if receipt.phase == "installed" && receipt.target == app.package_info().version.to_string() {
                *state.watch.lock().expect("new update watch mutex") = Some(Watch { target: receipt.target.clone(), until: receipt.handover_until });
            }
        }
        #[cfg(all(windows, feature = "updater-e2e"))]
        receipt_observation(app, &format!("startup mutexFound={setup_running} recordPresent={}", matches!(&saved, Some(Ok(_)))));
        *state.delivery.lock().expect("new update delivery mutex") = Delivery::open(nonce(), (!setup_running).then(|| found(&saved)));
        *state.receipt.lock().expect("new update receipt mutex") = saved;
        state
    }
    /// The app itself finishes the setup of an update, so the result is still owed and `load` left the record alone. Whether the window
    /// opens is in it already, so `reopen` gets it now, without taking it.
    #[cfg(windows)]
    pub fn read_ahead(app: &AppHandle) {
        let state = app.state::<Updates>();
        let mut receipt = state.receipt.lock().expect("new update receipt mutex");
        if receipt.is_none() { *receipt = receipt_path(app).and_then(|path| crate::update_receipt::read(&path)).ok().flatten().map(Ok); }
    }
    /// Takes the record from disk once and reconciles it with the setup result, as the start-up take always has.
    fn take_record(app: &AppHandle, state: &Updates) -> Option<Result<Receipt, String>> {
        let saved = receipt_path(app).and_then(|path| crate::update_receipt::take_session(&path));
        match saved {
            Ok(Some(receipt)) => {
                #[cfg(target_os = "windows")]
                let receipt = {
                    let setup_result = read_setup_result();
                    let (receipt, reason) = crate::update_receipt::reconcile_setup(
                        receipt,
                        &app.package_info().version.to_string(),
                        setup_result.as_ref().map(|opt| opt.as_ref()).map_err(String::as_str),
                    );
                    if reason.is_some() && receipt.phase == "installed" {
                        if let Ok(mut pending) = state.pending.lock() {
                            pending.view.phase = "current";
                            pending.view.version = None;
                            pending.update = None;
                            pending.bytes = None;
                        }
                    }
                    if crate::update_receipt::stopped_partway(&receipt) {
                        if let Err(error) = write_receipt(app, &receipt) { eprintln!("{error}"); }
                    }
                    receipt
                };
                // Where no setup records the outcome, the app itself can stop between "installing" and the result.
                #[cfg(not(target_os = "windows"))]
                let receipt = crate::update_receipt::finish_unrecorded(receipt, &app.package_info().version.to_string());
                #[cfg(target_os = "windows")]
                let receipt = Some(receipt);
                #[cfg(not(target_os = "windows"))]
                let _ = state;
                receipt.map(Ok)
            }
            Ok(None) => None,
            Err(reason) => Some(Err(reason)),
        }
    }
    /// What one take found, as a window receives it.
    fn found(saved: &Option<Result<Receipt, String>>) -> Found<Receipt> {
        match saved {
            Some(Ok(receipt)) => Found::Record(receipt.clone()),
            Some(Err(_)) => Found::Unreadable,
            None => Found::Nothing,
        }
    }
    /// Names this process's attempts, so a later process never repeats one.
    fn nonce() -> String {
        format!("{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos())
    }
    fn save(app: &AppHandle, state: &Updates) -> Result<(), String> {
        let cache = with_pending(state, |pending| Cache::from_view(&pending.view, pending.update.as_ref().map(|update| update.raw_json.clone())))?;
        let path = app.path().app_config_dir().map_err(|error| error.to_string())?.join("desktop-update.json");
        fs::create_dir_all(path.parent().ok_or("Desktop update cache directory is unavailable.")?).map_err(|error| error.to_string())?;
        let temporary = path.with_extension(format!("{}.{}.new", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos()));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temporary).map_err(|error| error.to_string())?;
        let bytes = serde_json::to_vec(&cache).map_err(|error| error.to_string())?;
        file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temporary, path).map_err(|error| error.to_string())
    }
    fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
    fn with_pending<T>(state: &Updates, f: impl FnOnce(&mut Pending) -> T) -> Result<T, String> {
        let mut pending = state.pending.lock().map_err(|_| "Desktop updater state is unavailable.")?;
        Ok(f(&mut pending))
    }
    fn publish(app: &AppHandle, state: &Updates) -> Result<UpdateView, String> {
        let view = with_pending(state, |pending| pending.view.clone())?;
        app.emit("desktop-update", &view).map_err(|error| error.to_string())?;
        Ok(view)
    }

    pub async fn check(app: AppHandle, state: &Updates) -> Result<UpdateView, String> {
        let _guard = state.gate.try_lock().map_err(|_| "A desktop update check or download is already running.")?;
        with_pending(&state, |pending| { pending.view.phase = "checking"; pending.view.reason = None; pending.view.reason_code = None; })?;
        publish(&app, &state)?;
        let result = match updater_builder(&app).and_then(|builder| builder.timeout(Duration::from_secs(30)).build()) {
            Ok(updater) => updater.check().await,
            Err(error) => Err(error),
        };
        with_pending(&state, |pending| {
            pending.view.checked_at = last_success(pending.view.checked_at, result.is_ok().then(now));
            match result {
                Ok(Some(update)) => {
                    let same = pending.update.as_ref().is_some_and(|held| held.version == update.version && held.signature == update.signature && held.download_url == update.download_url);
                    if !same { pending.bytes = None; }
                    pending.view.phase = if pending.bytes.is_some() { "ready" } else { "available" };
                    pending.view.version = Some(update.version.clone());
                    pending.view.reason = left_out(&update.version).then(|| LEFT_OUT.into());
                    pending.update = Some(update);
                }
                Ok(None) => {
                    pending.view.phase = "current"; pending.view.version = None; pending.view.reason = None;
                    pending.update = None; pending.bytes = None;
                }
                Err(error) => {
                    let preparing = matches!(&error, tauri_plugin_updater::Error::ReleaseNotFound);
                    pending.view.phase = if preparing { "preparing" } else { "failed" };
                    pending.view.reason = if preparing { None } else { Some(check_failure(&error)) };
                    // A publication gap must not erase a previously verified candidate.
                }
            }
        })?;
        if with_pending(state, |pending| pending.view.phase == "current")? {
            // A record still owed to a window is not this check's to clear; the take and this clear share one lock.
            state.delivery.lock().map_err(|_| "Desktop update result is unavailable.")?.clear_unless_owed(|| clear_failed_receipt(&app))?;
            *state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")? = None;
        }
        if let Err(reason) = save(&app, &state) {
            with_pending(&state, |pending| { pending.view.phase = "failed"; pending.view.reason = Some(format!("Could not save desktop update check: {reason}")); })?;
        }
        publish(&app, &state)
    }

    async fn download(app: &AppHandle, state: &Updates) -> Result<UpdateView, String> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let mut update = with_pending(&state, |pending| {
            pending.update.clone().ok_or_else(|| "No manifest-verified desktop update is available.".to_string())
        })??;
        let mut stop = state.stoppable.begin(Some(DOWNLOAD))?;
        // The manifest has a total deadline; the archive uses only the client's connect/read limits.
        update.timeout = None;
        with_pending(&state, |pending| { pending.view.phase = "downloading"; pending.view.downloaded = Some(0); pending.view.total = None; pending.view.reason = None; pending.bytes = None;
            #[cfg(target_os = "windows")]
            if matches!(pending.view.reason_code, Some(UpdateReasonCode::AgentsRunning)) { pending.view.reason_code = None; }
        })?;
        publish(&app, &state)?;
        let mut work = std::pin::pin!(update.download(|chunk, total| {
            if let Ok(mut pending) = state.pending.lock() {
                pending.view.downloaded = Some(pending.view.downloaded.unwrap_or(0).saturating_add(chunk as u64));
                pending.view.total = total;
                let _ = app.emit("desktop-update", &pending.view);
            }
        }, || {}));
        let Some(result) = unless_stopped(work.as_mut(), &mut stop).await else {
            // Nothing of it is kept, and the same update is offered again.
            with_pending(&state, |pending| { pending.view.phase = "available"; pending.view.downloaded = None; pending.view.total = None; })?;
            return publish(&app, &state);
        };
        with_pending(&state, |pending| match result {
            Ok(bytes) => { pending.bytes = Some(bytes); pending.view.phase = "ready"; pending.view.reason = None; }
            Err(error) => {
                eprintln!("Desktop update download failed: {error}");
                pending.view.phase = "download-failed";
                pending.view.reason = Some(match error {
                    Error::Reqwest(_) | Error::Network(_) => "The download was interrupted.",
                    _ => "The downloaded update could not be verified.",
                }.into());
            }
        })?;
        publish(&app, &state)
    }

    pub use crate::update_receipt::{Receipt, ServiceRecord};
    use crate::update_receipt::{after_read, not_confirmed, seen, Seen, Step};

    /// Ends a running download. `true` once the download has read that; the download itself says how it ended.
    pub async fn stop_download(state: &Updates) -> bool { state.stoppable.stop(DOWNLOAD).await }

    pub async fn download_only(app: &AppHandle, state: &Updates) -> Result<UpdateView, String> {
        let _gate = state.gate.try_lock().map_err(|_| "A desktop update check or download is already running.")?;
        crate::native_presence::updater_location(app, false)?;
        if with_pending(state, |pending| pending.bytes.is_some())? { return publish(app, state); }
        download(app, state).await
    }

    fn receipt_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
        Ok(app.path().app_config_dir().map_err(|error| error.to_string())?.join("desktop-apply.json"))
    }
    fn write_receipt(app: &AppHandle, receipt: &Receipt) -> Result<(), String> {
        crate::update_receipt::write(&receipt_path(app)?, receipt)
    }
    /// The record of a service the updater started that did not answer. Reading it does not take it.
    pub fn service_record(state: &Updates) -> Result<Option<ServiceRecord>, String> {
        Ok(state.service.lock().map_err(|_| "The update record is unavailable.")?.clone())
    }
    fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
    /// One status read through the app's own request path, and what it showed. It waits for a slot like any other request,
    /// outside its five seconds and outside the handover deadline; the five seconds start once it has one.
    async fn read_status(app: &AppHandle, target: &str) -> Seen {
        let slots = app.state::<RequestSlots>();
        let Ok(_permit) = slots.take(&DesktopRequest::Status {}).await else { return Seen::Silent };
        match tokio::time::timeout(Duration::from_secs(5), crate::app::run_held(app, DesktopRequest::Status {}, None, None, crate::running_requests::Stop::never())).await {
            Ok(Ok(frame)) => seen(&frame, target),
            _ => Seen::Silent,
        }
    }
    /// After an update this app finished, wait for the new background service to answer. The wait ends at the deadline the
    /// guard uses once the read that holds a slot has finished; a read that waits for a slot counts from when it gets one, so
    /// with every slot held a "did not answer" record is written late, and it is still true. At the deadline, a service that
    /// never answered is recorded as started but not confirmed. A computer with no service set up ends the wait at once.
    /// One read at a time, a pause between, so the window's own requests always find a slot.
    pub fn watch_service(app: AppHandle) {
        let Some(Watch { target, until }) = app.state::<Updates>().watch.lock().ok().and_then(|mut watch| watch.take()) else { return };
        tauri::async_runtime::spawn(async move {
            loop {
                match after_read(read_status(&app, &target).await, now_ms(), until) {
                    Step::Done => return,
                    Step::ReadAgain => tokio::time::sleep(Duration::from_secs(1)).await,
                    Step::Record => {
                        let record = not_confirmed(&target);
                        if let Ok(mut held) = app.state::<Updates>().service.lock() { *held = Some(record.clone()); }
                        let _ = app.emit("desktop-update-service", &record);
                        return;
                    }
                }
            }
        });
    }
    #[cfg(all(windows, feature = "updater-e2e"))]
    fn receipt_observation(app: &AppHandle, line: &str) {
        // The installer can reopen the window without inheriting the proof's stdout.
        // Keep only these bounded diagnostic fields in an updater-proof-only file.
        if let Ok(dir) = app.path().app_config_dir() {
            let _ = fs::create_dir_all(&dir);
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(dir.join("desktop-receipt-observation.log")) {
                let _ = writeln!(file, "{line}");
            }
        }
    }
    /// One ask from a window: `{ "deferred": "held" | "unknown" }`, or the kept outcome. Only the first ask that
    /// finds no setup holding the mutex reads the disk.
    pub fn receipt(app: &AppHandle, state: &Updates) -> Result<serde_json::Value, String> {
        let mut delivery = state.delivery.lock().map_err(|_| "Desktop update result is unavailable.")?;
        let answer = delivery.ask(crate::setup_state::mutex_state(), || found(&take_record(app, state)));
        #[cfg(all(windows, feature = "updater-e2e"))]
        {
            let count = state.receipt_reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            receipt_observation(app, &format!("pageLoad count={count} recordPresent={}", matches!(&answer, super::delivery::Answer::Outcome(super::delivery::Outcome { found: Found::Record(_), .. }))));
        }
        Ok(answer.to_json())
    }
    #[cfg(target_os = "windows")]
    fn read_setup_result() -> Result<Option<serde_json::Value>, String> {
        let local = std::env::var_os("LOCALAPPDATA").ok_or("The Windows application data directory is unavailable.")?;
        let path = std::path::PathBuf::from(local).join("CotalSetup").join("result.json");
        let file = match fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("Setup result could not be read: {error}")),
        };
        let mut bytes = Vec::new();
        file.take(65_537).read_to_end(&mut bytes).map_err(|error| format!("Setup result could not be read: {error}"))?;
        if bytes.len() > 65_536 { return Err("Setup result is too large.".into()); }
        let value = serde_json::from_slice(&bytes).map_err(|error| format!("Setup result is invalid JSON: {error}"))?;
        Ok(Some(value))
    }
    #[cfg(target_os = "windows")]
    fn clear_setup_result() {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let _ = fs::remove_file(std::path::PathBuf::from(local).join("CotalSetup").join("result.json"));
        }
    }
    // Enable only once the installer and service supply verified retained admission.
    #[cfg(target_os = "windows")]
    const ALLOW_AUTOMATIC_RETAINED_HANDOFF: bool = false;

    /// The slot an automatic update check needs for its reads, taken without waiting. `None`: every slot is taken, the check
    /// skips this round and the next scheduled one runs as usual.
    fn automatic_slot(app: &AppHandle) -> Result<Option<crate::request_slots::Hold>, String> {
        app.state::<RequestSlots>().try_take(&automatic_request()).map_err(|error| error.to_string())
    }
    fn automatic_request() -> DesktopRequest { DesktopRequest::UpdatePolicy { auto: None, notify: None } }

    /// Reads the agent inventory under the slot the caller holds.
    #[cfg(target_os = "windows")]
    async fn windows_active_agents(app: &AppHandle) -> Result<Option<crate::update_receipt::AgentInventoryWait>, String> {
        let frame = crate::app::run_held(app, DesktopRequest::Status {}, None, None, crate::running_requests::Stop::never()).await?;
        // Stock status alone is not retained admission. Until the native preflight is
        // available, this switch cannot authorize skipping the existing check.
        #[cfg(target_os = "windows")]
        let _ = ALLOW_AUTOMATIC_RETAINED_HANDOFF;
        crate::update_receipt::active_agents_reason(&frame)
    }
    pub fn reopen(app: &AppHandle) -> Result<Option<bool>, String> {
        let state = app.state::<Updates>();
        let saved = state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")?;
        let version = app.package_info().version.to_string();
        match saved.as_ref() {
            // Setup stopped partway: the background service stays off until the update finishes, so the
            // window always opens to say so and offer the fix, even after an automatic update.
            Some(Ok(receipt)) if receipt.phase == "failed" && crate::update_receipt::stopped_partway(receipt) => Ok(Some(true)),
            Some(Ok(receipt)) if receipt.relaunch_pending && (receipt.target == version || (cfg!(target_os = "windows") && receipt.phase == "failed" && receipt.from == version)) => Ok(Some(receipt.reopen)),
            _ => Ok(None),
        }
    }
    fn clear_failed_receipt(app: &AppHandle) -> Result<(), String> {
        crate::update_receipt::clear_failed(&receipt_path(app)?)
    }

    fn run_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
        Ok(app.path().app_config_dir().map_err(|error| error.to_string())?.join(update_run::FILE))
    }
    /// Takes the update record. True when another live update owns it, so the caller joins that update instead of starting one.
    fn begin_run(app: &AppHandle, state: &Updates) -> Result<bool, String> {
        let pid = std::process::id();
        let start = update_run::process_start(pid).ok_or("This process's start time cannot be read, so the update cannot be recorded.")?;
        let mut own = state.run.lock().map_err(|_| "The update record is unavailable.")?;
        if own.is_some() { return Ok(true); }
        match update_run::begin(&run_path(app)?, pid, start)? {
            update_run::Begin::Started(run) => { *own = Some(run); Ok(false) }
            update_run::Begin::Joined => Ok(true),
        }
    }
    fn record(app: &AppHandle, state: &Updates, change: impl FnOnce(&mut Run)) {
        let Ok(mut held) = state.run.lock() else { return };
        let Some(run) = held.as_mut() else { return };
        change(run);
        if let Err(reason) = run_path(app).and_then(|path| update_run::write(&path, run)) { eprintln!("The update record could not be written: {reason}"); }
    }
    /// Waits for the update that owns the record, then answers with the view this process holds.
    async fn join_run(app: &AppHandle, state: &Updates) -> Result<UpdateView, String> {
        let path = run_path(app)?;
        while let Some(run) = update_run::read(&path)? {
            // An update of this process has ended when it is let go of here, also when its end could not be written.
            let ended = run.pid == std::process::id() && state.run.lock().map_or(true, |own| own.is_none());
            if ended || update_run::is_terminal(&run.phase) || !update_run::alive(&run) { break; }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        publish(app, state)
    }
    /// A run that returned without installing ends here. A terminal record is never rewritten.
    fn settle_run(app: &AppHandle, state: &Updates, result: &Result<UpdateView, String>) {
        let (phase, reason) = match result {
            Ok(view) if view.phase == "current" => ("current", None),
            Ok(view) if view.phase == "preparing" => ("failed", Some("The newest release is still being prepared.".to_string())),
            Ok(view) => ("failed", Some(view.reason.clone().unwrap_or_else(|| "No update was installed.".into()))),
            Err(reason) => ("failed", Some(reason.clone())),
        };
        record(app, state, |run| if !matches!(run.phase.as_str(), "installed" | "failed" | "current") { run.phase = phase.into(); run.reason = reason; });
        if let Ok(mut held) = state.run.lock() { *held = None; }
    }

    /// Reads the automatic update preference under the slot the caller holds.
    async fn automatic(app: &AppHandle) -> Result<bool, String> {
        let frame = crate::app::run_held(app, DesktopRequest::UpdatePolicy { auto: None, notify: None }, None, None, crate::running_requests::Stop::never()).await?;
        if frame["ok"].as_bool() != Some(true) { return Err("The automatic update preference could not be read.".into()); }
        frame["result"]["auto"].as_bool().ok_or_else(|| "The automatic update preference is unavailable.".into())
    }

    async fn windows(app: &AppHandle, hide: bool) -> Result<bool, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let result = (|| -> Result<bool, String> {
                let mut visible = false;
                for window in handle.webview_windows().values() {
                    if window.is_visible().map_err(|error| error.to_string())? {
                        visible = true;
                        if hide { window.hide().map_err(|error| error.to_string())?; }
                    }
                }
                Ok(visible)
            })();
            let _ = tx.send(result);
        }).map_err(|error| error.to_string())?;
        rx.await.map_err(|error| error.to_string())?
    }

    fn waiting(app: &AppHandle, state: &Updates, reason: &str) -> Result<UpdateView, String> {
        waiting_with_code(app, state, reason, None)
    }

    #[cfg(target_os = "windows")]
    fn waiting_for_agents(app: &AppHandle, state: &Updates, wait: crate::update_receipt::AgentInventoryWait) -> Result<UpdateView, String> {
        use crate::update_receipt::AgentInventoryWait;
        match wait {
            AgentInventoryWait::Unreadable(reason) => waiting(app, state, reason),
            AgentInventoryWait::Occupied(reason) => waiting_with_code(app, state, &reason, Some(UpdateReasonCode::AgentsRunning)),
        }
    }

    fn waiting_with_code(app: &AppHandle, state: &Updates, reason: &str, code: Option<UpdateReasonCode>) -> Result<UpdateView, String> {
        with_pending(state, |pending| {
            if matches!(pending.view.reason_code, Some(UpdateReasonCode::StatusTimeout)) {
                // The status timeout leaves the verified bytes in memory.
                pending.view.phase = "ready";
            }
            pending.view.reason = Some(reason.into());
            pending.view.reason_code = code;
        })?;
        publish(app, state)
    }

    fn unprivileged_replacement(app: &AppHandle) -> Result<bool, String> {
        let bundle = crate::native_presence::updater_location(app, false)?;
        #[cfg(unix)]
        let directory = {
            use std::{ffi::CString, os::unix::ffi::OsStrExt};
            unsafe extern "C" { fn access(path: *const std::ffi::c_char, mode: std::ffi::c_int) -> std::ffi::c_int; }
            let parent = bundle.parent().ok_or("The app installation has no parent directory.")?;
            for path in [bundle.as_path(), parent] {
                let path = CString::new(path.as_os_str().as_bytes()).map_err(|_| "The app path is invalid.")?;
                // W_OK | X_OK: the actual installing user must be able to modify this directory.
                if unsafe { access(path.as_ptr(), 3) } != 0 { return Ok(false); }
            }
            parent
        };
        #[cfg(not(unix))]
        let directory = bundle.as_path();
        let probe = directory.join(format!(".cotal-update-{}-{}", std::process::id(), now()));
        match fs::create_dir(&probe) {
            Ok(()) => { fs::remove_dir(probe).map_err(|error| error.to_string())?; Ok(true) }
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied || error.raw_os_error() == Some(30) => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }

    #[cfg(feature = "updater-e2e")]
    fn record_drain_timeout(app: &AppHandle, names: &[&str]) -> Result<(), String> {
        let dir = app.path().app_config_dir().map_err(|_| "Updater proof could not locate its diagnostic directory.")?;
        crate::app_activity::write_drain_timeout_record(&dir, names)
    }

    /// Whether this process was started by `cotal update --self` with no app window of its own.
    pub fn headless() -> bool { std::env::args().any(|arg| arg == "--update") }
    /// Why the app can't be replaced yet. Nobody can finish anything in a process with no window, so its reason names the command.
    fn busy() -> &'static str {
        if headless() { "Cotal was still starting, so nothing was changed. Run `cotal update --self` again." }
        else { "An app operation is still running. Finish it, then choose Restart to update." }
    }
    /// The one update every explicit caller runs: the Update button, `cotal update --self`, and a second press of either. The first
    /// caller owns the run record and does the work. A caller that finds a live record waits for that run and does nothing itself.
    /// `check_first` looks for a release before installing, as a caller with no window must. `quiet` keeps this caller's own window
    /// from opening afterwards.
    async fn transact(app: AppHandle, state: &Updates, check_first: bool, quiet: bool) -> Result<UpdateView, String> {
        if begin_run(&app, state)? { return join_run(&app, state).await; }
        let result: Result<UpdateView, String> = async {
            if check_first {
                let view = check(app.clone(), state).await?;
                if view.phase != "available" && view.phase != "ready" { return Ok(view); }
            }
            apply_owned(app.clone(), state, true, quiet).await
        }.await;
        settle_run(&app, state, &result);
        result
    }

    pub async fn apply(app: AppHandle, state: &Updates, explicit: bool) -> Result<UpdateView, String> {
        if explicit { transact(app, state, false, false).await } else { apply_owned(app, state, false, false).await }
    }

    /// `cotal update --self` reached a running app through its single-instance handler.
    pub fn request_update(app: &AppHandle) {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = handle.state::<Updates>();
            if state.run.lock().map_or(true, |held| held.is_some()) { return; }
            let _ = transact(handle.clone(), &state, true, true).await;
        });
    }

    /// The process `cotal update --self` started: it has no window of its own and ends when the update did not replace it.
    pub fn run_headless(app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            let state = app.state::<Updates>();
            let result = transact(app.clone(), &state, true, true).await;
            if let Err(reason) = &result { eprintln!("{reason}"); }
            app.exit(if result.is_ok() { 0 } else { 1 });
        });
    }

    async fn apply_owned(app: AppHandle, state: &Updates, explicit: bool, quiet: bool) -> Result<UpdateView, String> {
        // An automatic apply finds out before it takes the gate whether it may read at all, so a skipped round never holds the
        // gate against a check the person starts. The slot is held for the reads only, not for the download.
        let (slot, _gate) = if explicit {
            match state.gate.try_lock() {
                Ok(guard) => (None, guard),
                Err(_) => return waiting(&app, state, "A desktop update check or download is already running."),
            }
        } else {
            match begin_automatic(&app.state::<RequestSlots>(), &automatic_request(), &state.gate).map_err(|error| error.to_string())? {
                Begin::Go { _slot, _gate } => (Some(_slot), _gate),
                Begin::Skip | Begin::GateBusy => return with_pending(state, |pending| pending.view.clone()),
            }
        };
        #[cfg(target_os = "windows")]
        with_pending(state, |pending| {
            if matches!(pending.view.reason_code, Some(UpdateReasonCode::AgentsRunning)) { pending.view.reason_code = None; }
        })?;
        if !with_pending(state, |pending| pending.update.is_some())? { return with_pending(state, |pending| pending.view.clone()); }
        let target = with_pending(state, |pending| pending.update.as_ref().map(|update| update.version.clone()))?;
        record(&app, state, |run| run.target = target.clone());
        if !explicit && windows(&app, false).await? { return with_pending(state, |pending| pending.view.clone()); }
        if let Err(reason) = crate::native_presence::updater_location(&app, explicit) { return waiting(&app, state, &reason); }
        if !explicit && !unprivileged_replacement(&app)? {
            return waiting(&app, state, "This app needs administrator permission to update. Update from Settings or use the installer.");
        }
        if !explicit {
            let enabled = limited(automatic(&app)).await
                .ok_or("The automatic update preference did not answer within five seconds. No app files were changed.")??;
            if !enabled { return waiting(&app, state, "Automatic updates are off. No app files were changed."); }
            // The next version installs by itself as usual.
            if target.as_deref().is_some_and(left_out) { return waiting(&app, state, LEFT_OUT); }
        }
        #[cfg(target_os = "windows")]
        if !explicit {
            let reason = limited(windows_active_agents(&app)).await
                .ok_or("The background service status did not answer within five seconds. No app files were changed.")??;
            if let Some(reason) = reason {
                return waiting_for_agents(&app, state, reason);
            }
            // Setup would refuse again for a program that is still open, after another download and restart.
            let open = match state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")?.as_ref() {
                Some(Ok(receipt)) => crate::update_receipt::still_open(receipt, crate::update_run::process_start),
                _ => Vec::new(),
            };
            if !open.is_empty() {
                return waiting(&app, state, &format!("The update installs after these programs have closed: {}.", open.join(", ")));
            }
        }
        drop(slot);
        let recovery_reason = receipt_path(&app).and_then(|path| crate::update_receipt::read(&path))?.filter(crate::update_receipt::stopped_partway).and_then(|receipt| receipt.reason);
        if recovery_reason.is_none() { state.delivery.lock().map_err(|_| "Desktop update result is unavailable.")?.clear_unless_owed(|| clear_failed_receipt(&app))?; }
        *state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")? = None;
        if !with_pending(state, |pending| pending.bytes.is_some())? {
            // No replacement admission during network activity: Open, app operations and Quit still work.
            record(&app, state, |run| run.phase = "downloading".into());
            let view = download(&app, state).await?;
            if view.phase != "ready" { return Ok(view); }
        }
        // A window opened during the download keeps the verified bytes ready without replacing N.
        if !explicit && windows(&app, false).await? { return publish(&app, state); }
        if !explicit && !unprivileged_replacement(&app)? {
            return waiting(&app, state, "This app needs administrator permission to update. Use Restart to update or the installer.");
        }
        let activity = app.state::<Activity>();
        let replacement = activity.replace()?;
        crate::app::end_waiting_bridge(&app);
        #[cfg(target_os = "windows")]
        let mut reason_code = None;
        #[cfg(not(target_os = "windows"))]
        let reason_code = None;
        let result: Result<UpdateView, String> = async {
            // A process with no window waits only for its own start-up requests, which a slow computer needs longer for.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(if headless() { 60 } else { 5 });
            let counted_drained = || -> Result<bool, String> {
                #[cfg(windows)]
                if !explicit && !activity.automatic_reads_drained()? { return Ok(false); }
                activity.drained()
            };
            while !counted_drained()? {
                if tokio::time::Instant::now() >= deadline {
                    #[cfg(feature = "updater-e2e")]
                    {
                        // Requests can finish between the drain check and the snapshot.
                        // Record that as an empty list without changing the refusal.
                        #[cfg(windows)]
                        let names = if explicit { activity.request_names()? } else { activity.automatic_request_names()? };
                        #[cfg(not(windows))]
                        let names = activity.request_names()?;
                        record_drain_timeout(&app, &names)?;
                    }
                    return waiting(&app, state, busy());
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            if !explicit && windows(&app, false).await? { return publish(&app, state); }
            let reads = if explicit { None } else {
                match automatic_slot(&app)? {
                    Some(slot) => Some(slot),
                    None => return publish(&app, state),
                }
            };
            if !explicit {
                let enabled = limited(automatic(&app)).await
                    .ok_or("The automatic update preference did not answer within five seconds. No app files were changed.")??;
                if !enabled { return waiting(&app, state, "Automatic updates are off. No app files were changed."); }
            }
            #[cfg(target_os = "windows")]
            if !explicit {
                let reason = match limited(windows_active_agents(&app)).await {
                    Some(reason) => reason?,
                    None => {
                        reason_code = Some(UpdateReasonCode::StatusTimeout);
                        return Err("The background service status did not answer within five seconds. No app files were changed.".into());
                    }
                };
                if let Some(reason) = reason {
                    return waiting_for_agents(&app, state, reason);
                }
            }
            drop(reads);
            crate::native_presence::updater_location(&app, explicit)?;
            if !explicit && !unprivileged_replacement(&app)? {
                return waiting(&app, state, "This app needs administrator permission to update. Use Restart to update or the installer.");
            }
            #[cfg(windows)]
            {
                if !activity.terminate_reads(explicit) {
                    return waiting(&app, state, busy());
                }
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                while !activity.reads_exited() {
                    if tokio::time::Instant::now() >= deadline {
                        return waiting(&app, state, busy());
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                #[cfg(feature = "updater-e2e")]
                if explicit {
                    if let Ok(dir) = app.path().app_config_dir() {
                        if dir.join("desktop-listing-held").is_file() {
                            let _ = fs::write(dir.join("desktop-read-jobs-exited"), []);
                        }
                    }
                }
            }
            // On Windows the window stays until setup shows its own, and this process ends then.
            #[cfg(not(windows))]
            if explicit { windows(&app, true).await?; }
            let (update, bytes) = with_pending(state, |pending| {
                Ok::<_, String>((pending.update.clone().ok_or("The verified update is unavailable.")?, pending.bytes.take().ok_or("The verified download is unavailable.")?))
            })??;
            crate::app::end_own_programs(&app);
            let mut receipt = Receipt { schema: 1, from: app.package_info().version.to_string(), target: update.version.clone(), phase: "installing".into(), reopen: (explicit && !quiet) || activity.take_show_request()?, relaunch_pending: true, reason: recovery_reason, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
            #[cfg(windows)]
            let quit = activity.finish()?;
            #[cfg(windows)]
            {
                receipt.reopen = !quit && (receipt.reopen || activity.take_show_request()?);
                receipt.relaunch_pending = !quit;
                clear_setup_result();
                if explicit { crate::setup_state::stop_leaving_out(); }
            }
            {
                // A new install starts: the outcome a window was offered belonged to an attempt that is over.
                let mut delivery = state.delivery.lock().map_err(|_| "Desktop update result is unavailable.")?;
                write_receipt(&app, &receipt)?;
                delivery.install_started();
            }
            with_pending(state, |pending| { pending.view.phase = "installing"; pending.view.reason = None; pending.view.reason_code = None; })?;
            publish(&app, state)?;
            // Windows setup replaces this process, so the record says the installer took over before it starts.
            let handed_off = if cfg!(target_os = "windows") { "handed-off" } else { "installing" };
            record(&app, state, |run| run.phase = handed_off.into());
            #[cfg(not(windows))]
            let install = tauri::async_runtime::spawn_blocking(move || update.install(&bytes)).await.map_err(|error| error.to_string())?;
            #[cfg(windows)]
            let install = {
                let handle = app.clone();
                tauri::async_runtime::spawn_blocking(move || -> Result<(), Error> {
                    update.verify(&bytes)?;
                    crate::setup_start::start(&handle.package_info().name, &update.version, &bytes, !quit)?;
                    handle.cleanup_before_exit();
                    std::process::exit(0)
                }).await.map_err(|error| error.to_string())?
            };
            if let Err(error) = install {
                receipt.phase = "failed".into(); receipt.relaunch_pending = false; if !crate::update_receipt::stopped_partway(&receipt) { receipt.reason = Some(error.to_string()); }
                write_receipt(&app, &receipt)?;
                return Err(install_failure(&error));
            }
            receipt.phase = "installed".into();
            let handle = app.clone();
            app.run_on_main_thread(move || {
                let activity = handle.state::<Activity>();
                let quit = activity.finish().expect("Replacement owns completion");
                receipt.reopen = !quit && (receipt.reopen || activity.take_show_request().unwrap_or(true));
                receipt.relaunch_pending = !quit;
                if let Err(reason) = write_receipt(&handle, &receipt) { eprintln!("The app was replaced but its result could not be finalized: {reason}"); }
                record(&handle, &handle.state::<Updates>(), |run| run.phase = "installed".into());
                if quit { handle.exit(0); }
                // A restart would repeat this process's `--update`, so the replacement starts as an ordinary background app.
                else if headless() {
                    let started = std::env::current_exe().and_then(|program| std::process::Command::new(program).arg("--background").spawn());
                    if let Err(reason) = started { eprintln!("The updated app could not be started: {reason}"); }
                    handle.exit(0);
                } else { handle.restart(); }
            }).expect("The native event loop must finish replacement");
            std::future::pending::<Result<UpdateView, String>>().await
        }.await;
        let quit = activity.finish()?;
        drop(replacement);
        if let Err(reason) = &result {
            with_pending(state, |pending| {
                pending.view.phase = "failed";
                pending.view.reason = Some(reason.clone());
                pending.view.reason_code = reason_code;
            })?;
            let _ = publish(&app, state);
        }
        if quit { app.exit(0); }
        else if (explicit && !quiet) || activity.take_show_request()? { crate::app::show_now(&app); }
        result
    }
}
#[cfg(all(cotal_updater, not(target_os = "linux")))]
pub use configured::{headless, load, reopen, request_update, run_headless};

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>, manual: bool) -> Result<UpdateView, String> {
    // The renderer schedules automatic requests. Both request kinds check the manifest here.
    let _ = manual;
    configured::check(app, &state).await
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_download(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>) -> Result<UpdateView, String> {
    configured::download_only(&app, &state).await
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_cancel(state: tauri::State<'_, configured::Updates>) -> Result<bool, String> { Ok(configured::stop_download(&state).await) }

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub async fn app_update_apply(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>, explicit: bool) -> Result<UpdateView, String> {
    configured::apply(app, &state, explicit).await
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
pub use configured::watch_service;
#[cfg(all(cotal_updater, windows))]
pub use configured::read_ahead;

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub fn app_update_service_record(state: tauri::State<'_, configured::Updates>) -> Result<Option<configured::ServiceRecord>, String> {
    configured::service_record(&state)
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub fn app_update_receipt(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>) -> Result<serde_json::Value, String> {
    configured::receipt(&app, &state)
}

#[cfg(test)]
mod delivery_tests {
    use super::delivery::{Answer, Delivery, Found, Outcome, Taken};
    use crate::setup_state::SetupMutex::{Absent, Held, Unknown};
    use crate::update_receipt::{self, Receipt};
    use std::{cell::Cell, fs, path::{Path, PathBuf}};

    fn receipt(phase: &str, reason: Option<&str>) -> Receipt {
        Receipt { schema: 1, from: "0.198.0".into(), target: "0.199.0".into(), phase: phase.into(), reopen: true, relaunch_pending: true,
            reason: reason.map(str::to_string), code: None, outcome: None, blocking: None, continuity: None, handover_until: None }
    }
    fn scratch(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("cotal-delivery-{name}-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&root).unwrap();
        root.join("desktop-apply.json")
    }
    fn take(path: &Path) -> Found<Receipt> {
        match update_receipt::take_session(path) {
            Ok(Some(receipt)) => Found::Record(receipt),
            Ok(None) => Found::Nothing,
            Err(_) => Found::Unreadable,
        }
    }
    /// Answers compare by what the window receives. `handoverUntil` is set from the file's time at the take, so it is
    /// left out where two files are compared.
    fn found_json(answer: &Answer<Receipt>) -> serde_json::Value {
        let mut result = answer.to_json()["result"].clone();
        if let Some(object) = result.as_object_mut() { object.remove("handoverUntil"); }
        result
    }
    fn json(answer: &Answer<Receipt>) -> serde_json::Value { answer.to_json() }

    #[test]
    fn a_start_up_outcome_is_kept_and_replayed_without_reading_the_disk_again() {
        let mut delivery = Delivery::open("p".into(), Some(Found::Record(receipt("installed", None))));
        let reads = Cell::new(0);
        let first = delivery.ask(Absent, || { reads.set(reads.get() + 1); Found::Nothing });
        let second = delivery.ask(Absent, || { reads.set(reads.get() + 1); Found::Nothing });
        assert_eq!(reads.get(), 0, "a repeated ask reads nothing");
        assert_eq!(json(&first), json(&second));
        assert_eq!(first.to_json()["taken"], "startup");
        assert_eq!(first.to_json()["attempt"], second.to_json()["attempt"]);
    }

    #[test]
    fn an_owed_result_is_held_or_unknown_until_no_setup_holds_the_mutex_then_taken_once_as_late() {
        let mut delivery: Delivery<Receipt> = Delivery::open("p".into(), None);
        let reads = Cell::new(0);
        let mut ask = |mutex| delivery.ask(mutex, || { reads.set(reads.get() + 1); Found::Record(receipt("installed", None)) });
        assert_eq!(ask(Held).to_json(), serde_json::json!({ "deferred": "held" }));
        assert_eq!(ask(Unknown).to_json(), serde_json::json!({ "deferred": "unknown" }), "unknown is never completion");
        assert_eq!(reads.get(), 0, "nothing is taken while held or unknown");
        let late = ask(Absent);
        assert_eq!(late.to_json()["taken"], "late");
        assert_eq!(json(&ask(Absent)), json(&late), "the same outcome, unchanged");
        assert_eq!(json(&ask(Unknown)), json(&late), "an unknown check after the take keeps the outcome");
        assert_eq!(reads.get(), 1, "taken once");
    }

    #[test]
    fn a_later_setup_ends_a_start_up_outcome_and_its_end_is_a_new_late_attempt() {
        let mut delivery = Delivery::open("p".into(), Some(Found::Record(receipt("installed", None))));
        let startup = delivery.ask(Absent, || Found::Nothing);
        assert_eq!(json(&delivery.ask(Held, || Found::Nothing)), serde_json::json!({ "deferred": "held" }), "a start-up outcome does not mask a later setup");
        assert!(delivery.owed());
        let later = delivery.ask(Absent, || Found::Record(receipt("failed", Some("Setup code 25: stopped partway"))));
        let (Answer::Outcome(Outcome { attempt: a, .. }), Answer::Outcome(Outcome { attempt: b, taken, .. })) = (&startup, &later) else { panic!("outcomes") };
        assert_ne!(a, b, "a new attempt");
        assert_eq!(*taken, Taken::Late);
    }

    #[test]
    fn an_identical_record_from_a_later_setup_is_a_new_attempt() {
        let mut delivery: Delivery<Receipt> = Delivery::open("p".into(), None);
        let first = delivery.ask(Absent, || Found::Record(receipt("installed", None)));
        delivery.ask(Held, || Found::Nothing);
        let second = delivery.ask(Absent, || Found::Record(receipt("installed", None)));
        assert_eq!(found_json(&first), found_json(&second));
        assert_ne!(first.to_json()["attempt"], second.to_json()["attempt"]);
    }

    #[test]
    fn an_unreadable_record_is_a_final_typed_answer() {
        let mut delivery: Delivery<Receipt> = Delivery::open("p".into(), None);
        let answer = delivery.ask(Absent, || Found::Unreadable);
        assert_eq!(found_json(&answer), serde_json::json!({ "unreadable": true }));
        assert_eq!(answer.to_json()["taken"], "late");
    }

    /// The interleaving the desktop review reproduced on 0.206.0: after a setup ends and before the first ask takes
    /// the record, a check that reads current or a declined apply runs the failed-record clear. Each record kind must
    /// reach the window as it would with no clear between. Both clears go through the same `clear_unless_owed`.
    #[test]
    fn a_clear_between_the_end_of_setup_and_the_first_take_leaves_the_record_owed_to_the_window() {
        let cases: Vec<(&str, Option<Receipt>, Option<&[u8]>)> = vec![
            ("failed, not 25", Some(receipt("failed", Some("Setup code 21: Close programs."))), None),
            ("25", Some(receipt("failed", Some("Setup code 25: Setup stopped partway."))), None),
            ("installed", Some(receipt("installed", None)), None),
            ("installing", Some(receipt("installing", None)), None),
            ("none", None, None),
            ("malformed", None, Some(b"{ not json")),
        ];
        for (label, record, raw) in cases {
            for clear in ["a check that reads current", "a declined apply"] {
                let without = scratch("without");
                let with = scratch("with");
                for path in [&without, &with] {
                    if let Some(record) = &record { update_receipt::write(path, record).unwrap(); }
                    if let Some(raw) = raw { fs::write(path, raw).unwrap(); }
                }
                let mut quiet: Delivery<Receipt> = Delivery::open("p".into(), None);
                let mut cleared: Delivery<Receipt> = Delivery::open("p".into(), None);
                // The setup has ended; the clear runs before any window asks.
                cleared.clear_unless_owed(|| update_receipt::clear_failed(&with)).unwrap();
                let expected = quiet.ask(Absent, || take(&without));
                let actual = cleared.ask(Absent, || take(&with));
                assert_eq!(found_json(&actual), found_json(&expected), "{label}, {clear}");
                assert_eq!(actual.to_json()["taken"], "late", "{label}, {clear}");
                for path in [without, with] { let _ = fs::remove_dir_all(path.parent().unwrap()); }
            }
        }
    }

    #[test]
    fn a_clear_after_the_outcome_is_kept_runs_as_before() {
        let path = scratch("after");
        update_receipt::write(&path, &receipt("failed", Some("Setup code 21: Close programs."))).unwrap();
        let mut delivery: Delivery<Receipt> = Delivery::open("p".into(), Some(Found::Nothing));
        assert!(!delivery.owed());
        let cleared = Cell::new(false);
        delivery.clear_unless_owed(|| { cleared.set(true); update_receipt::clear_failed(&path) }).unwrap();
        assert!(cleared.get(), "a record nobody is owed is cleared as today");
        assert!(!path.exists());
        let _ = delivery.ask(Absent, || Found::Nothing);
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_new_install_ends_the_kept_outcome_with_a_new_attempt_that_reports_nothing() {
        let mut delivery = Delivery::open("p".into(), Some(Found::Record(receipt("failed", Some("Setup code 25: stopped partway")))));
        let before = delivery.ask(Absent, || Found::Nothing);
        delivery.install_started();
        let after = delivery.ask(Absent, || panic!("an install does not make the result owed"));
        assert_ne!(before.to_json()["attempt"], after.to_json()["attempt"]);
        assert_eq!(found_json(&after), serde_json::Value::Null);
    }

    #[test]
    fn attempts_of_two_processes_never_share_a_name() {
        let mut one: Delivery<Receipt> = Delivery::open("one".into(), Some(Found::Nothing));
        let mut two: Delivery<Receipt> = Delivery::open("two".into(), Some(Found::Nothing));
        assert_ne!(one.ask(Absent, || Found::Nothing).to_json()["attempt"], two.ask(Absent, || Found::Nothing).to_json()["attempt"]);
    }
}
