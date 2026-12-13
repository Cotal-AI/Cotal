pub use crate::update_view::UpdateView;

#[cfg(all(feature = "updater-e2e", not(debug_assertions)))]
compile_error!("The updater-e2e feature requires debug assertions");

#[cfg(all(feature = "updater-e2e", debug_assertions))]
const ENDPOINT: &str = env!("COTAL_UPDATER_TEST_ENDPOINT");
#[cfg(not(all(feature = "updater-e2e", debug_assertions)))]
const ENDPOINT: &str = "https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json";

pub fn compiled_config() -> serde_json::Value {
    serde_json::json!({"schema":1,"endpoints":[ENDPOINT],"test":cfg!(feature = "updater-e2e")})
}

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub async fn app_update_check() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub async fn app_update_download() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub async fn app_update_apply() -> Result<UpdateView, String> { Ok(UpdateView::disabled()) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub fn app_update_receipt() -> Result<Option<serde_json::Value>, String> { Ok(None) }

#[cfg(any(not(cotal_updater), target_os = "linux"))]
#[tauri::command]
pub fn app_update_service_record() -> Result<Option<serde_json::Value>, String> { Ok(None) }

#[cfg(all(test, any(not(cotal_updater), target_os = "linux")))]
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

#[cfg(all(cotal_updater, not(target_os = "linux")))]
mod configured {
    use super::UpdateView;
    use crate::update_view::{Cache, UpdateReasonCode};
    use crate::update_check_time::{cached_success, last_success};
    use crate::{app_activity::Activity, read_limit::limited, request_slots::{begin_automatic, Begin, RequestSlots}, DesktopRequest};
    use std::{fs, io::{Read, Write}, sync::Mutex, time::{Duration, SystemTime, UNIX_EPOCH}};
    use tauri::{AppHandle, Emitter, Manager};
    use tauri_plugin_updater::{Error, Update, UpdaterBuilder, UpdaterExt};
    use tokio::sync::Mutex as AsyncMutex;

    use super::ENDPOINT;
    const DOWNLOAD_STALL_LIMIT: Duration = Duration::from_secs(30);

    fn updater_builder(app: &AppHandle) -> Result<UpdaterBuilder, Error> {
        Ok(app.updater_builder().endpoints(vec![ENDPOINT.parse()?])?
            .configure_client(|client| client.connect_timeout(DOWNLOAD_STALL_LIMIT).read_timeout(DOWNLOAD_STALL_LIMIT)))
    }
    struct Pending { view: UpdateView, update: Option<Update>, bytes: Option<Vec<u8>> }
    /// What the start-up wait needs from the receipt it took: the target, and the deadline the guard also uses.
    struct Watch { target: String, until: Option<u64> }
    pub struct Updates {
        gate: AsyncMutex<()>, pending: Mutex<Pending>, receipt: Mutex<Option<Result<Receipt, String>>>, watch: Mutex<Option<Watch>>, service: Mutex<Option<ServiceRecord>>,
        #[cfg(all(windows, feature = "updater-e2e"))]
        receipt_reads: std::sync::atomic::AtomicU64,
    }
    impl Default for Updates {
        fn default() -> Self {
            Self { gate: AsyncMutex::new(()), pending: Mutex::new(Pending {
                view: UpdateView { phase: "idle", reason: None, ..UpdateView::disabled() }, update: None, bytes: None,
            }), receipt: Mutex::new(None), watch: Mutex::new(None), service: Mutex::new(None),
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
        let updater = updater_builder(app).and_then(|builder| builder.build()).map_err(|error| error.to_string())?;
        let restored = cache.release.map(|release| updater.restore_update(release)).transpose().map_err(|error| error.to_string())?.flatten();
        with_pending(&state, |pending| {
            pending.view.phase = match cache.phase.as_str() {
                "current" if restored.is_none() => "current",
                "available" | "ready" if restored.is_some() => "available",
                "preparing" => "preparing",
                "failed" => "failed",
                _ => "idle",
            };
            pending.view.reason = cache.reason;
            pending.view.version = restored.as_ref().map(|update| update.version.clone());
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
        // yet, so it would be recorded as failed. The receipt stays for the app setup opens when it ends.
        let setup_running = crate::setup_state::running();
        let saved = if setup_running { Ok(None) } else { receipt_path(app).and_then(|path| crate::update_receipt::take_session(&path)) };
        let saved = match saved {
            Ok(Some(receipt)) => {
                #[cfg(target_os = "windows")]
                let receipt = {
                    let setup_result = read_setup_result();
                    let (receipt, reason) = crate::update_receipt::reconcile_setup(
                        receipt,
                        &app.package_info().version.to_string(),
                        setup_result.as_ref().map(|opt| opt.as_ref()).map_err(String::as_str),
                    );
                    if let Some(reason) = reason {
                        if let Ok(mut pending) = state.pending.lock() {
                            if receipt.phase == "installed" {
                                pending.view.phase = "current";
                                pending.view.version = None;
                                pending.update = None;
                                pending.bytes = None;
                            }
                            pending.view.reason = Some(reason);
                        }
                        if let Err(save_error) = save(app, &state) {
                            if let Ok(mut pending) = state.pending.lock() {
                                pending.view.phase = "failed";
                                pending.view.reason = Some(format!("Could not save desktop update check: {save_error}"));
                            }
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
                receipt.map(Ok)
            }
            Ok(None) => None,
            Err(reason) => Some(Err(reason)),
        };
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
        *state.receipt.lock().expect("new update receipt mutex") = saved;
        state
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
                    pending.view.reason = None;
                    pending.update = Some(update);
                }
                Ok(None) => {
                    pending.view.phase = "current"; pending.view.version = None; pending.view.reason = None;
                    pending.update = None; pending.bytes = None;
                }
                Err(error) => {
                    let preparing = matches!(&error, tauri_plugin_updater::Error::ReleaseNotFound);
                    pending.view.phase = if preparing { "preparing" } else { "failed" };
                    pending.view.reason = if preparing { None } else { Some(error.to_string()) };
                    // A publication gap must not erase a previously verified candidate.
                }
            }
        })?;
        if with_pending(state, |pending| pending.view.phase == "current")? {
            clear_failed_receipt(&app)?;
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
        // The manifest has a total deadline; the archive uses only the client's connect/read limits.
        update.timeout = None;
        with_pending(&state, |pending| { pending.view.phase = "downloading"; pending.view.downloaded = Some(0); pending.view.total = None; pending.view.reason = None; pending.bytes = None;
            #[cfg(target_os = "windows")]
            if matches!(pending.view.reason_code, Some(UpdateReasonCode::AgentsRunning)) { pending.view.reason_code = None; }
        })?;
        publish(&app, &state)?;
        let result = update.download(|chunk, total| {
            if let Ok(mut pending) = state.pending.lock() {
                pending.view.downloaded = Some(pending.view.downloaded.unwrap_or(0).saturating_add(chunk as u64));
                pending.view.total = total;
                let _ = app.emit("desktop-update", &pending.view);
            }
        }, || {}).await;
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
    use crate::update_receipt::{after_read, not_confirmed, Seen, Step};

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
        match tokio::time::timeout(Duration::from_secs(5), crate::app::run_held(app, DesktopRequest::Status {}, None, None)).await {
            Ok(Ok(frame)) if frame["ok"].as_bool() == Some(true) => if frame["result"]["version"].as_str() == Some(target) { Seen::Answered } else { Seen::OtherVersion },
            _ => Seen::Silent,
        }
    }
    /// After an update this app finished, wait for the new background service to answer. The wait ends at the deadline the
    /// guard uses once the read that holds a slot has finished; a read that waits for a slot counts from when it gets one, so
    /// with every slot held a "did not answer" record is written late, and it is still true. At the deadline, a service that
    /// never answered is recorded as started but not confirmed.
    /// One read at a time, a pause between, so the window's own requests always find a slot.
    pub fn watch_service(app: AppHandle) {
        let Some(Watch { target, until }) = app.state::<Updates>().watch.lock().ok().and_then(|mut watch| watch.take()) else { return };
        tauri::async_runtime::spawn(async move {
            loop {
                let seen = read_status(&app, &target).await;
                match after_read(seen, now_ms(), until) {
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
    pub fn receipt(_app: &AppHandle, state: &Updates) -> Result<Option<Receipt>, String> {
        let result = state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")?.take().transpose();
        #[cfg(all(windows, feature = "updater-e2e"))]
        {
            let count = state.receipt_reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            receipt_observation(_app, &format!("pageLoad count={count} recordPresent={}", matches!(&result, Ok(Some(_)))));
        }
        result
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
        let frame = crate::app::run_held(app, DesktopRequest::Status {}, None, None).await?;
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

    /// Reads the automatic update preference under the slot the caller holds.
    async fn automatic(app: &AppHandle) -> Result<bool, String> {
        let frame = crate::app::run_held(app, DesktopRequest::UpdatePolicy { auto: None, notify: None }, None, None).await?;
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

    pub async fn apply(app: AppHandle, state: &Updates, explicit: bool) -> Result<UpdateView, String> {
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
        if !explicit && windows(&app, false).await? { return with_pending(state, |pending| pending.view.clone()); }
        if let Err(reason) = crate::native_presence::updater_location(&app, explicit) { return waiting(&app, state, &reason); }
        if !explicit && !unprivileged_replacement(&app)? {
            return waiting(&app, state, "This app needs administrator permission to update. Update from Settings or use the installer.");
        }
        if !explicit {
            let enabled = limited(automatic(&app)).await
                .ok_or("The automatic update preference did not answer within five seconds. No app files were changed.")??;
            if !enabled { return waiting(&app, state, "Automatic updates are off. No app files were changed."); }
        }
        #[cfg(target_os = "windows")]
        if !explicit {
            let reason = limited(windows_active_agents(&app)).await
                .ok_or("The background service status did not answer within five seconds. No app files were changed.")??;
            if let Some(reason) = reason {
                return waiting_for_agents(&app, state, reason);
            }
        }
        drop(slot);
        let recovery_reason = receipt_path(&app).and_then(|path| crate::update_receipt::read(&path))?.filter(crate::update_receipt::stopped_partway).and_then(|receipt| receipt.reason);
        if recovery_reason.is_none() { clear_failed_receipt(&app)?; }
        *state.receipt.lock().map_err(|_| "Desktop update result is unavailable.")? = None;
        if !with_pending(state, |pending| pending.bytes.is_some())? {
            // No replacement admission during network activity: Open, app operations and Quit still work.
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
        #[cfg(target_os = "windows")]
        let mut reason_code = None;
        #[cfg(not(target_os = "windows"))]
        let reason_code = None;
        let result: Result<UpdateView, String> = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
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
                    return waiting(&app, state, "An app operation is still running. Finish it, then choose Restart to update.");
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
                    return waiting(&app, state, "An app operation is still running. Finish it, then choose Restart to update.");
                }
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                while !activity.reads_exited() {
                    if tokio::time::Instant::now() >= deadline {
                        return waiting(&app, state, "An app operation is still running. Finish it, then choose Restart to update.");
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
            if explicit { windows(&app, true).await?; }
            let (update, bytes) = with_pending(state, |pending| {
                Ok::<_, String>((pending.update.clone().ok_or("The verified update is unavailable.")?, pending.bytes.take().ok_or("The verified download is unavailable.")?))
            })??;
            crate::app::stop_watch(&app);
            let mut receipt = Receipt { schema: 1, from: app.package_info().version.to_string(), target: update.version.clone(), phase: "installing".into(), reopen: explicit || activity.take_show_request()?, relaunch_pending: true, reason: recovery_reason, code: None, outcome: None, blocking: None, continuity: None, handover_until: None };
            #[cfg(target_os = "windows")]
            let update = {
                let quit = activity.finish()?;
                receipt.reopen = !quit && (receipt.reopen || activity.take_show_request()?);
                receipt.relaunch_pending = !quit;
                clear_setup_result();
                update.restart_after_install(!quit)
            };
            write_receipt(&app, &receipt)?;
            with_pending(state, |pending| { pending.view.phase = "installing"; pending.view.reason = None; pending.view.reason_code = None; })?;
            publish(&app, state)?;
            let install = tauri::async_runtime::spawn_blocking(move || update.install(&bytes)).await.map_err(|error| error.to_string())?;
            if let Err(error) = install {
                receipt.phase = "failed".into(); receipt.relaunch_pending = false; if !crate::update_receipt::stopped_partway(&receipt) { receipt.reason = Some(error.to_string()); }
                write_receipt(&app, &receipt)?;
                return Err(error.to_string());
            }
            receipt.phase = "installed".into();
            let handle = app.clone();
            app.run_on_main_thread(move || {
                let activity = handle.state::<Activity>();
                let quit = activity.finish().expect("Replacement owns completion");
                receipt.reopen = !quit && (receipt.reopen || activity.take_show_request().unwrap_or(true));
                receipt.relaunch_pending = !quit;
                if let Err(reason) = write_receipt(&handle, &receipt) { eprintln!("The app was replaced but its result could not be finalized: {reason}"); }
                if quit { handle.exit(0); } else { handle.restart(); }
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
        else if explicit || activity.take_show_request()? { crate::app::show_now(&app); }
        result
    }
}
#[cfg(all(cotal_updater, not(target_os = "linux")))]
pub use configured::{load, reopen};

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
pub async fn app_update_apply(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>, explicit: bool) -> Result<UpdateView, String> {
    configured::apply(app, &state, explicit).await
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
pub use configured::watch_service;

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub fn app_update_service_record(state: tauri::State<'_, configured::Updates>) -> Result<Option<configured::ServiceRecord>, String> {
    configured::service_record(&state)
}

#[cfg(all(cotal_updater, not(target_os = "linux")))]
#[tauri::command]
pub fn app_update_receipt(app: tauri::AppHandle, state: tauri::State<'_, configured::Updates>) -> Result<Option<configured::Receipt>, String> {
    configured::receipt(&app, &state)
}
