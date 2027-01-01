use crate::{browser_url, daemon_env_key, request_slots::{admit, RequestSlots}, running_requests::{self, RunningRequests, Stop}, waiting_bridge::{Installed, Unused, WaitingBridge}, DesktopRequest, NODE_SIDECAR};
use crate::native_presence;
use crate::first_paint::{FirstPaint, ShowAction};
use crate::cloud_window;
use crate::full_access::review;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{
    ipc::Channel,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};

const MAX_FRAME: usize = 64 * 1024;
struct TrayStatus(MenuItem<tauri::Wry>);
struct TrayStop(MenuItem<tauri::Wry>);
struct SurfaceWord(std::sync::Mutex<String>);
struct AgentCount(std::sync::Mutex<String>);
struct TrayUpdate(MenuItem<tauri::Wry>);
struct PaintState(std::sync::Mutex<FirstPaint>);
struct ActiveWatch(std::sync::Mutex<Option<(u32, CommandChild)>>);

/// A started bridge. It ends when the app lets go of it.
struct Bridge { events: tauri::async_runtime::Receiver<CommandEvent>, child: CommandChild }
impl Unused for Bridge {
    fn quiet(&mut self) -> bool { matches!(self.events.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Empty)) }
}

/// Ending the app must end its bridges. `kill_on_drop` runs only when the app exits on its own, and an
/// update ends it from outside (the updater exits it; setup's running-app check terminates it), so a
/// bridge would keep running the installation's own Node and hold its files while setup replaces them.
/// Each bridge joins one job that ends when the app's last handle to it closes, however the app ends.
/// One that still waits for its request joins with it. Until then it ends because its input closes.
/// General requests allow service launchers to survive. Codex replacement keeps its children in a
/// request-owned job so they also stop if the app drops the bridge before its normal cleanup.
#[cfg(windows)]
pub(crate) mod bridge_job {
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    pub(super) struct Process(HANDLE);
    unsafe impl Send for Process {}
    impl Drop for Process {
        fn drop(&mut self) { unsafe { let _ = CloseHandle(self.0); } }
    }
    impl Process {
        pub(super) fn open(pid: u32) -> Option<Self> {
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok().map(Self) }
        }
        pub(super) fn exited(&self) -> bool {
            let mut code = 0;
            unsafe { GetExitCodeProcess(self.0, &mut code).is_ok() && code != 259 /* STILL_ACTIVE */ }
        }
    }

    pub(crate) struct Job(HANDLE);
    impl Drop for Job {
        fn drop(&mut self) { unsafe { let _ = CloseHandle(self.0); } }
    }
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl crate::app_activity::ReadJob for Job {
        fn terminate(&self) -> bool { unsafe { TerminateJobObject(self.0, 1).is_ok() } }
        fn empty(&self) -> bool {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            unsafe {
                QueryInformationJobObject(Some(self.0), JobObjectBasicAccountingInformation,
                    (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, None).is_ok() && info.ActiveProcesses == 0
            }
        }
    }

    fn new_job(allow_breakaway: bool) -> Option<Job> {
        unsafe {
            let job = CreateJobObjectW(None, PCWSTR::null()).ok()?;
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if allow_breakaway { limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK; }
            if SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits as *const _ as *const std::ffi::c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32).is_err() {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Job(job))
        }
    }

    /// A bridge that cannot join still answers its request. Setup then waits for it to exit before it
    /// replaces any file, so a failure here costs time, never a half-replaced installation.
    pub(crate) fn adopt(pid: u32) {
        static BRIDGE_JOB: OnceLock<Option<Job>> = OnceLock::new();
        if let Some(job) = BRIDGE_JOB.get_or_init(|| new_job(true)) { assign(job, pid); }
    }

    pub(crate) fn installer(pid: u32) -> Option<Job> {
        let job = new_job(false)?;
        assign(&job, pid).then_some(job)
    }

    fn assign(job: &Job, pid: u32) -> bool {
        unsafe {
            let Ok(process) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) else { return false };
            let assigned = AssignProcessToJobObject(job.0, process).is_ok();
            let _ = CloseHandle(process);
            assigned
        }
    }
}

/// The system this app runs on, from the app itself. The bridge's `about` answers it too, but every bridge
/// request is refused while setup is incomplete, and the updater, which fixes that state, needs it.
#[tauri::command]
fn app_platform() -> &'static str {
    match std::env::consts::OS { "windows" => "win32", "macos" => "darwin", other => other }
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// The app is about to end or to be replaced. What runs only for its window ends first.
pub(crate) fn end_own_programs(app: &AppHandle) {
    review::close(app);
    end_waiting_bridge(app);
    if let Ok(mut active) = app.state::<ActiveWatch>().0.lock() {
        if let Some((_, prev)) = active.take() {
            let _ = prev.kill();
        }
    }
}

/// An update replaces the files that a waiting bridge has open, so this returns once it has ended.
pub(crate) fn end_waiting_bridge(app: &AppHandle) {
    if let Some(bridge) = app.state::<WaitingBridge<Bridge>>().end() { let _ = bridge.child.kill(); }
}

fn window_focus(app: &AppHandle, focused: bool) {
    app.state::<WaitingBridge<Bridge>>().focus(focused);
    if focused { load_next_bridge(app); }
}

/// Loads the bridge for the window's next request, while the window has the focus and no update replaces the app.
fn load_next_bridge(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(Ok(runtime)) = packaged_runtime(&app) else { return };
        let Some(installed) = Installed::read(&runtime).filter(|installed| installed.came_with(&app.package_info().version.to_string())) else { return };
        let start = || {
            let (events, mut child) = packaged_node(&app).ok()?.args(bridge_words(&runtime)).spawn().ok()?;
            // An empty first line says that the request comes later.
            child.write(b"\n").ok()?;
            Some(Bridge { events, child })
        };
        app.state::<crate::app_activity::Activity>().unless_replacing(|| app.state::<WaitingBridge<Bridge>>().fill(installed, start));
    });
}

fn bridge_words(runtime: &std::path::Path) -> [String; 3] {
    [runtime.join("dist").join("cotal.js").to_string_lossy().into_owned(), "daemon".into(), "desktop".into()]
}

/// The runtime this app brings, or what to answer while its setup isn't finished.
pub(crate) fn packaged_runtime(app: &AppHandle) -> Result<Result<std::path::PathBuf, Value>, String> {
    let runtime = app
        .path()
        .resource_dir()
        .map_err(|_| "The packaged runtime is unavailable.")?
        .join("runtime");
    let install = runtime.parent().ok_or("The packaged installation is unavailable.")?;
    // Whether one runs is looked up first: a setup that ends in between has taken its handover away by then.
    let Some(code) = crate::setup_state::closed(crate::setup_state::running(), crate::setup_state::handover(install)) else { return Ok(Ok(runtime)) };
    let message = if code == "SETUP_RUNNING" { "Cotal is being updated. This window updates when it finishes." } else { "Run the installer again to finish updating Cotal." };
    Ok(Err(serde_json::json!({"v":1,"event":"result","ok":false,"error":{"code":code,"message":message}})))
}

/// The app's own Node, with the few variables of this session that Cotal's programs may see. It ends when the app lets go of it.
pub(crate) fn packaged_node(app: &AppHandle) -> Result<tauri_plugin_shell::process::Command, String> {
    let env = std::env::vars().filter(|(key, value)| {
        daemon_env_key(key) && (!key.eq_ignore_ascii_case("CODEX_HOME") || std::path::Path::new(value.trim()).is_absolute())
    });
    Ok(app
        .shell()
        .sidecar(NODE_SIDECAR)
        .map_err(|_| "The packaged Node runtime is unavailable.")?
        .env_clear()
        .envs(env)
        .env("DO_NOT_TRACK", "1")
        .kill_on_drop(true)
        .set_process_group(false))
}

/// `id` is the window's own number for this request, which `cancel_request` names.
#[tauri::command]
async fn daemon_request(
    app: AppHandle,
    window: tauri::WebviewWindow,
    slots: tauri::State<'_, RequestSlots>,
    running: tauri::State<'_, RunningRequests>,
    request: DesktopRequest,
    id: Option<u32>,
    on_event: Channel<Value>,
) -> Result<Value, String> {
    request.check_window(window.label(), |key| std::env::var_os(key))?;
    let mut stop = running.begin(id)?;
    let activity = app.state::<crate::app_activity::Activity>();
    let admitted = {
        let admit = std::pin::pin!(admit(&slots, &activity, &request));
        let Some(admitted) = running_requests::unless_stopped(admit, &mut stop).await else { return Ok(running_requests::stopped()) };
        admitted.map_err(|error| error.to_string())?
    };
    #[cfg(windows)]
    if crate::app_activity::cancellable_read(&request) && admitted.activity.as_ref().is_err_and(|error| error == crate::app_activity::REPLACING) {
        return Ok(cancelled_read());
    }
    let activity = admitted.activity?;
    run_held(&app, request, Some(on_event), activity, stop).await
}

/// Stop a request the person started. `true` once the request has read that; the request's own answer says how it ended.
#[tauri::command]
async fn cancel_request(running: tauri::State<'_, RunningRequests>, id: u32) -> Result<bool, String> { Ok(running.stop(id).await) }

/// Runs a request whose slot the caller holds. The caller takes the slot first, so a request that waits for one is
/// not yet counted as running and its own time limit starts only once it has one.
pub(crate) async fn run_held(app: &AppHandle, request: DesktopRequest, on_event: Option<Channel<Value>>, _activity: Option<crate::app_activity::Request>, mut stop: Stop) -> Result<Value, String> {
    let is_watch = request.is_watch();
    request.validate()?;
    let changes_nothing = request.changes_nothing();
    let given_up: fn() -> Value = if changes_nothing { running_requests::stopped } else { running_requests::unconfirmed };
    #[cfg(target_os = "linux")]
    if crate::linux_update::packaged() {
        if let DesktopRequest::UpdatePolicy { auto, .. } = &request {
            let preference = async {
                let (policy, schedule) = crate::linux_update::preference(*auto).await?;
                Ok::<Value, String>(serde_json::json!({"v":1,"event":"result","ok":true,"result":{"v":1,"policy":policy.word(),"schedule":schedule.word(),"notify":true}}))
            };
            return running_requests::until_stopped(preference, &mut stop, false, given_up, |_| false).await;
        }
    }
    let operation = match &request {
        #[cfg(target_os = "linux")]
        DesktopRequest::About { .. } => "about",
        DesktopRequest::Status {} | DesktopRequest::StatusWatch {} => "status",
        DesktopRequest::Setup { .. } => "setup",
        DesktopRequest::AgentTerminal { .. } => "agent-terminal",
        _ => "other",
    };
    let seconds = request.timeout_seconds();
    let stops_itself = request.stops_itself();
    let runtime = match packaged_runtime(app)? { Ok(runtime) => runtime, Err(refusal) => return Ok(refusal) };
    let entry = runtime.join("dist").join("cotal.js");
    if !entry.is_file() {
        return Err(
            "The stock Cotal runtime is missing from this app. Reinstall the complete application."
                .into(),
        );
    }
    #[cfg(all(windows, feature = "updater-e2e"))]
    let hold_listing = if matches!(request, DesktopRequest::AgentApps {}) {
        app.path().app_config_dir().ok().filter(|dir| {
            std::fs::rename(dir.join("desktop-hold-listing"), dir.join("desktop-listing-armed")).is_ok()
        })
    } else { None };
    #[cfg(all(windows, feature = "updater-e2e"))]
    let hold_service = if matches!(request, DesktopRequest::Service {}) {
        app.path().app_config_dir().ok().filter(|dir| {
            std::fs::rename(dir.join("desktop-hold-service"), dir.join("desktop-service-armed")).is_ok()
        })
    } else { None };
    // Only the main-window command admits this request. The bridge isn't a public CLI action.
    let main_window = matches!(&request, DesktopRequest::AgentAppSignOut { .. });
    // What a bridge has to be given at its start, one that waits doesn't have.
    let own_start = main_window;
    #[cfg(all(windows, feature = "updater-e2e"))]
    let own_start = own_start || hold_listing.is_some();
    let waiting = if own_start { None } else { app.state::<WaitingBridge<Bridge>>().take(Installed::read(&runtime).as_ref()) };
    let Bridge { mut events, mut child } = match waiting {
        Some(bridge) => bridge,
        None => {
            let command = packaged_node(app)?;
            let command = if main_window { command.env("COTAL_DESKTOP_MAIN_WINDOW", "1") } else { command };
            #[cfg(all(windows, feature = "updater-e2e"))]
            let command = if hold_listing.is_some() {
                command.args(["--import", "data:text/javascript,setTimeout(()%3D%3E%7B%7D%2C150000)"])
            } else { command };
            let (events, child) = command.args(bridge_words(&runtime)).spawn().map_err(|_| "Part of Cotal couldn't start. Quit Cotal and open it again.")?;
            Bridge { events, child }
        }
    };
    let watch_pid = child.pid();
    #[cfg(windows)]
    let mut activity = _activity;
    #[cfg(windows)]
    let (read, cancelled) = {
        let listing = matches!(request, DesktopRequest::AgentApps {});
        if activity.is_some() && crate::app_activity::cancellable_read(&request) {
            let tracker = app.state::<crate::app_activity::Activity>();
            let process = bridge_job::Process::open(watch_pid);
            let Some(job) = bridge_job::installer(watch_pid) else {
                let _ = child.kill();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                let confirmed = loop {
                    if process.as_ref().is_some_and(bridge_job::Process::exited) { break true; }
                    if tokio::time::Instant::now() >= deadline { break false; }
                    if matches!(tokio::time::timeout(Duration::from_millis(25), events.recv()).await, Ok(Some(CommandEvent::Terminated(_)))) { break true; }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                };
                if !confirmed {
                    tracker.track_unconfirmed_read_exit(move || process.as_ref().is_some_and(bridge_job::Process::exited));
                }
                return Err("The daemon client could not be tied to the app's lifetime.".into());
            };
            let (send, receive) = tokio::sync::oneshot::channel();
            let read = match tracker.promote_read(Box::new(job), Box::new(move || { let _ = send.send(()); }), listing) {
                Ok(read) => read,
                Err(job) => {
                    let _ = job.terminate();
                    if tokio::time::timeout(Duration::from_secs(5), async {
                        while !job.empty() { tokio::time::sleep(Duration::from_millis(25)).await; }
                    }).await.is_err() {
                        tracker.track_unconfirmed_read_exit(move || job.empty());
                    }
                    return Ok(cancelled_read());
                }
            };
            drop(activity.take());
            (Some(read), Some(receive))
        } else { (None, None) }
    };
    #[cfg(windows)]
    let _installer_job = {
        let replacing = matches!(&request, DesktopRequest::AgentAppInstall { replace: Some(true), .. });
        if replacing {
            let Some(job) = bridge_job::installer(watch_pid) else {
                let _ = child.kill();
                return Ok(serde_json::json!({"v":1,"event":"result","ok":false,"error":{
                    "code":"OPERATION_FAILED",
                    "message":"Cotal couldn’t start a Windows process group for the Codex installer. Choose Check again.",
                    "native":{"code":"CODEX_REPLACE_FAILED","detail":{"recovery":"check-again"}}
                }}));
            };
            Some(job)
        } else {
            if read.is_none() { bridge_job::adopt(watch_pid); }
            None
        }
    };
    let mut input =
        serde_json::to_vec(&request).map_err(|_| "The request could not be encoded.")?;
    input.push(b'\n');
    #[cfg(windows)]
    let wrote = if let Some(read) = &read {
        let Some(result) = read.while_live(|| child.write(&input)) else { return Ok(cancelled_read()); };
        result
    } else { child.write(&input) };
    #[cfg(not(windows))]
    let wrote = child.write(&input);
    if wrote.is_err() {
        let _ = child.kill();
        return Err("The daemon client input closed.".into());
    }
    load_next_bridge(app);
    let mut child = if is_watch {
        if let Ok(mut active) = app.state::<ActiveWatch>().0.lock() {
            if let Some((_, prev)) = active.replace((watch_pid, child)) {
                let _ = prev.kill();
            }
        }
        None
    } else {
        Some(child)
    };
    let asked = AtomicBool::new(false);
    // A window for Cotal Cloud waits until this is dropped. That is at the end of this function, because the window of the account before has
    // to be closed first. Adding a space counts only once it has asked somebody to approve a sign-in.
    let changing = |asked: bool| crate::cloud_pages::changes_account(&request, true, asked).then(|| cloud_window::changing(app));
    let mut change = changing(false);
    let read_events = async {
        let mut agent_terminal = None;
        let mut result = None;
        let mut output_bytes = 0usize;
        while let Some(event) = events.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    if !is_watch {
                        output_bytes += line.len();
                    }
                    if line.len() > MAX_FRAME || output_bytes > 4 * MAX_FRAME { return Err("The daemon client exceeded its response limit.".to_string()); }
                    let mut frame: Value = serde_json::from_slice(&line).map_err(|_| "The daemon client returned an invalid JSON frame.")?;
                    if frame.get("v").and_then(Value::as_u64) != Some(1) { return Err("The daemon client protocol is unsupported.".into()); }
                    match frame.get("event").and_then(Value::as_str) {
                        Some(event @ ("login-prompt" | "setup-progress" | "agent-app-progress" | "repair-progress" | "logout-cleanup")) => {
                            if event == "login-prompt" {
                                asked.store(true, Ordering::Relaxed);
                                if change.is_none() { change = changing(true); }
                            }
                            // Adding a space goes on with the space after the sign-in, for minutes. The account changes no more, so this is the end for the window.
                            if event == "setup-progress" && frame["progress"]["step"] == "sign-in" && frame["progress"]["outcome"] == "signed-in" && asked.swap(false, Ordering::Relaxed) {
                                if crate::cloud_pages::changes_account(&request, true, true) { cloud_window::close(app); }
                                change = None;
                            }
                            on_event.as_ref().ok_or("Unexpected progress from the update preference reader.")?.send(frame).map_err(|_| "The application closed its progress view.")?
                        }
                        Some("status") if is_watch => {
                            if agent_terminal.is_none() { agent_terminal = Some(terminal_available().await); }
                            frame["result"]["agentTerminal"] = Value::Bool(agent_terminal.unwrap_or(false));
                            let publish = || -> Result<(), String> {
                                write_tray(app, &frame)?;
                                if let Err(message) = native_presence::observe(app, "status", &frame) {
                                    app.emit("desktop-presence-error", message).map_err(|e| e.to_string())?;
                                }
                                on_event.as_ref().ok_or("Unexpected status stream without an event channel.")?.send(frame).map_err(|_| "The application closed its status view.".to_string())
                            };
                            #[cfg(windows)]
                            if let Some(read) = &read {
                                let Some(result) = read.while_live(publish) else { return Ok(cancelled_read()); };
                                result?;
                            } else { publish()?; }
                            #[cfg(not(windows))]
                            publish()?;
                        }
                        Some("result") if result.is_none() => {
                            #[cfg(all(windows, feature = "updater-e2e"))]
                            if let Some(dir) = &hold_service {
                                let _ = std::fs::write(dir.join("desktop-service-held"), []);
                                tokio::time::sleep(Duration::from_secs(12)).await;
                                let _ = std::fs::write(dir.join("desktop-service-released"), []);
                            }
                            #[cfg(all(windows, feature = "updater-e2e"))]
                            if let Some(dir) = &hold_listing {
                                let route = match frame["result"]["management"].as_str() {
                                    Some(route @ ("service" | "local" | "other-copy" | "checking" | "foreground" | "unrecorded-service" | "no-user-services" | "version-conflict" | "older-service")) => route,
                                    _ => "no-inventory-result",
                                };
                                let _ = std::fs::write(dir.join("desktop-listing-held"), route);
                                std::future::pending::<()>().await;
                            }
                            result = Some(frame);
                        }
                        _ => return Err("The daemon client returned an unexpected frame.".into()),
                    }
                }
                CommandEvent::Stderr(bytes) => {
                    output_bytes += bytes.len();
                    if output_bytes > 4 * MAX_FRAME { return Err("The daemon client exceeded its diagnostic limit.".into()); }
                    // No raw CLI diagnostics, provider output or paths are copied into the webview.
                }
                CommandEvent::Error(_) => return Err("The daemon client transport failed.".into()),
                CommandEvent::Terminated(payload) => {
                    if is_watch {
                        let still_active = app
                            .state::<ActiveWatch>()
                            .0
                            .lock()
                            .ok()
                            .and_then(|mut active| {
                                if active.as_ref().is_some_and(|(p, _)| *p == watch_pid) {
                                    active.take().map(|(_, c)| {
                                        let _ = c.kill();
                                    })
                                } else {
                                    None
                                }
                            })
                            .is_some();
                        if !still_active {
                            return Ok(serde_json::json!({"v":1,"event":"result","ok":true,"result":{"closed":true,"watchMode":"push"}}));
                        }
                    }
                    if payload.code != Some(0) { return Err("The daemon client exited unsuccessfully. No completed operation is assumed.".into()); }
                    return result.ok_or_else(|| "The daemon client exited without a result.".to_string());
                }
                _ => {}
            }
        }
        Err("The daemon client closed without an exit receipt.".into())
    };
    let receive = async {
        if is_watch {
            read_events.await
        } else {
            tokio::time::timeout(Duration::from_secs(seconds), read_events)
                .await
                .map_err(|_| "The daemon client timed out. The operation outcome is unknown; check status before retrying.".to_string())?
        }
    };
    #[cfg(windows)]
    let receive = async {
        let Some(cancelled) = cancelled else { return receive.await };
        // Poll the replacement's cancellation and bridge events together without detaching either future.
        let mut receive = std::pin::pin!(receive);
        let mut cancelled = std::pin::pin!(cancelled);
        std::future::poll_fn(|cx| {
            use std::{future::Future, task::Poll};
            if cancelled.as_mut().poll(cx).is_ready() { return Poll::Ready(Ok(cancelled_read())); }
            receive.as_mut().poll(cx)
        }).await
    };
    let frame = running_requests::until_stopped(receive, &mut stop, stops_itself, given_up, |line| child.as_mut().is_some_and(|child| child.write(line).is_ok())).await;
    if let Some(c) = child.take() {
        let _ = c.kill();
        // The window reads this choice next, and until its bridge has ended it may still be saved.
        if matches!(request, DesktopRequest::FullAccess { choice: Some(_), .. }) && !running_requests::ended(&mut events).await { return Ok(running_requests::unfinished()); }
    } else if is_watch {
        if let Ok(mut active) = app.state::<ActiveWatch>().0.lock() {
            if active.as_ref().is_some_and(|(p, _)| *p == watch_pid) {
                if let Some((_, c)) = active.take() {
                    let _ = c.kill();
                }
            }
        }
    }
    #[cfg(windows)]
    if read.as_ref().is_some_and(|read| read.while_live(|| ()).is_none()) { return Ok(cancelled_read()); }
    // The window for Cotal Cloud was signed in with the account that was here before, and the main page may have been loaded again since.
    let succeeded = frame.as_ref().is_ok_and(|frame| frame["ok"] == true);
    if crate::cloud_pages::changes_account(&request, succeeded, asked.load(Ordering::Relaxed)) { cloud_window::close(app); }
    let mut frame = frame.map_err(|error| running_requests::unseen(changes_nothing, error))?;
    if frame.get("ok").and_then(Value::as_bool) == Some(true) {
        #[cfg(target_os = "linux")]
        if operation == "about" && crate::linux_update::packaged() { frame["result"]["version"] = Value::String(app.package_info().version.to_string()); }
        if operation == "agent-terminal" { return launch_agent_terminal(&mut frame).await; }
        if operation == "status" && !is_watch { frame["result"]["agentTerminal"] = Value::Bool(terminal_available().await); }
    }
    if (!is_watch && matches!(operation, "status" | "setup"))
        || (is_watch && frame.get("ok").and_then(Value::as_bool) == Some(false))
    {
        write_tray(app, &frame)?;
    }
    // An OS integration refusal does not conceal the completed daemon operation.
    if !is_watch {
        if let Err(message) = native_presence::observe(app, operation, &frame) {
            app.emit("desktop-presence-error", message).map_err(|e| e.to_string())?;
        }
    }
    Ok(frame)
}

#[cfg(windows)]
fn cancelled_read() -> Value { serde_json::json!({"v":1,"event":"result","ok":false,"error":{"code":"APP_READ_CANCELLED"}}) }

async fn terminal_available() -> bool {
    tauri::async_runtime::spawn_blocking(crate::terminal::available).await.unwrap_or(false)
}

async fn launch_agent_terminal(frame: &mut Value) -> Result<Value, String> {
    let argv: Vec<String> = serde_json::from_value(frame["result"]["argv"].take())
        .map_err(|_| "The background service returned an invalid terminal command.")?;
    tauri::async_runtime::spawn_blocking(move || crate::terminal::launch(&argv)).await.map_err(|e| e.to_string())??;
    Ok(serde_json::json!({"v":1,"event":"result","ok":true,"result":{"started":true}}))
}

#[tauri::command]
fn open_browser(app: AppHandle, url: String) -> Result<(), String> {
    let url = browser_url(&url)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| "The browser could not be opened.".into())
}

#[tauri::command]
#[cfg(windows)]
fn open_codex_recovery() -> Result<(), String> {
    let system = std::env::var_os("SystemRoot").map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("Windows recovery tools could not be found.")?;
    let folder = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("The Codex folder could not be found.")?
        .join(r"Programs\OpenAI\Codex\bin");
    if !folder.is_dir() { return Err("The Codex folder could not be found.".into()); }
    std::process::Command::new(system.join("explorer.exe"))
        .arg(folder).current_dir(system.join("System32")).spawn().map(|_| ())
        .map_err(|_| "The Codex folder could not be opened.".into())
}

#[tauri::command]
#[cfg(not(windows))]
fn open_codex_recovery() -> Result<(), String> {
    Err("This Codex recovery action is unavailable.".into())
}

/// The page of Windows Settings with Developer Mode. The address is fixed, and opening it changes nothing.
#[tauri::command]
#[cfg(windows)]
fn open_developer_settings(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("ms-settings:developers", None::<&str>)
        .map_err(|_| "Windows Settings couldn't be opened. Open it yourself and search for Developer Mode.".into())
}

#[tauri::command]
#[cfg(not(windows))]
fn open_developer_settings() -> Result<(), String> {
    Err("Only Windows has this setting.".into())
}

#[tauri::command]
fn set_update_notice(app: AppHandle, version: Option<String>) -> Result<(), String> {
    if let Some(value) = &version { if value.len() > 64 || !value.bytes().all(|c| c.is_ascii_digit() || c == b'.') { return Err("Invalid update version.".into()); } }
    let item = &app.state::<TrayUpdate>().0;
    item.set_text(version.as_ref().map(|v| format!("Cotal {v} available…")).unwrap_or_else(|| "No desktop update".into())).map_err(|e| e.to_string())?;
    item.set_enabled(version.is_some()).map_err(|e| e.to_string())
}

fn write_tray(app: &AppHandle, frame: &Value) -> Result<(), String> {
    app.state::<TrayStop>().0.set_enabled(crate::presence::can_stop(frame))
        .map_err(|error| error.to_string())?;
    let agents = crate::presence::agent_count(frame);
    *app.state::<AgentCount>().0.lock().map_err(|_| "The tray state was poisoned.")? = agents.clone();
    let word = app.state::<SurfaceWord>().0.lock().map_err(|_| "The tray state was poisoned.")?.clone();
    let menu = crate::presence::tray_menu(&word, &agents);
    app.state::<TrayStatus>().0.set_text(&menu).map_err(|error| error.to_string())
}

#[tauri::command]
fn set_connection_state(app: AppHandle, connected: bool, label: String) -> Result<(), String> {
    // Keep the connection argument in the command contract. The label alone drives the tray copy.
    let _ = connected;
    let word = crate::presence::tray_word(&label);
    *app.state::<SurfaceWord>().0.lock().map_err(|_| "The tray state was poisoned.")? = word.to_string();
    let agents = app.state::<AgentCount>().0.lock().map_err(|_| "The tray state was poisoned.")?.clone();
    let menu = crate::presence::tray_menu(word, &agents);
    app.state::<TrayStatus>().0.set_text(&menu).map_err(|error| error.to_string())?;
    let tray = app
        .tray_by_id("machine")
        .ok_or("The system tray is unavailable.")?;
    tray.set_tooltip(Some(format!("Cotal: {word}")))
    .map_err(|_| "The tray status could not be updated.".into())
}

pub(crate) fn show(app: &AppHandle) {
    let action = app.state::<PaintState>().0.lock().expect("first paint state poisoned").request();
    match action {
        ShowAction::Show => show_now(app),
        ShowAction::Wait => {},
        ShowAction::StartTimer => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let action = handle.state::<PaintState>().0.lock().expect("first paint state poisoned").timeout();
                    if action == ShowAction::Show {
                        let _ = handle.emit("desktop-presence-error", "Cotal did not finish drawing its first frame within two seconds.");
                        show_now(&handle);
                    }
                });
            });
        }
    }
}

#[tauri::command]
fn first_paint(window: tauri::WebviewWindow) -> Result<bool, String> {
    if window.label() != "main" { return Err("Only the main window can report its first frame.".into()); }
    let app = window.app_handle();
    let action = app.state::<PaintState>().0.lock().map_err(|_| "The first frame state is unavailable.")?.painted();
    if action == ShowAction::Show { show_now(app); }
    window.is_visible().map_err(|e| e.to_string())
}

pub(crate) fn show_now(app: &AppHandle) {
    let activity = app.state::<crate::app_activity::Activity>();
    if let Err(reason) = activity.show(|| show_window(app)) {
        let _ = app.emit("desktop-presence-error", reason);
    }
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let result = (|| -> tauri::Result<()> {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
            window.show()?;
            window.unminimize()?;
            window.set_focus()?;
            let _ = window.emit("desktop-shown", ());
            Ok(())
        })();
        if let Err(error) = result {
            let _ = app.emit("desktop-presence-error", format!("Cotal could not show its window: {error}"));
        }
    }
}

pub fn run() {
    #[cfg(windows)]
    unsafe {
        windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(windows::core::w!("ai.cotal.desktop"))
            .expect("Cotal could not set its Windows application identity");
    }
    let autostart = tauri_plugin_autostart::Builder::new().app_name("Cotal").args(["--background"]);
    #[cfg(target_os = "macos")]
    let autostart = autostart.macos_launcher(tauri_plugin_autostart::MacosLauncher::LaunchAgent);
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if args.iter().any(|arg| arg == "--update") {
                // `cotal update --self` found this app running: the same update runs here, with no window opened for it.
                #[cfg(all(cotal_updater, not(target_os = "linux")))]
                crate::updater::request_update(app);
                return;
            }
            if !args.iter().any(|arg| arg == "--background") { show(app); }
        }))
        .manage(RequestSlots::new(4))
        .manage(RunningRequests::default())
        .manage(review::Review::default())
        .manage(cloud_window::CloudWindow::default())
        .manage(PaintState(std::sync::Mutex::new(FirstPaint::default())))
        .manage(ActiveWatch(std::sync::Mutex::new(None)))
        .manage(WaitingBridge::<Bridge>::default())
        .manage(crate::app_activity::Activity::default())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(cloud_window::WithoutPageScript(tauri_plugin_shell::init()))
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(autostart.build())
        .invoke_handler(cloud_window::main_window_only(tauri::generate_handler![
            daemon_request,
            cancel_request,
            review::open_full_access_review,
            review::answer_full_access_review,
            review::close_full_access_review,
            app_platform,
            app_version,
            open_browser,
            open_codex_recovery,
            open_developer_settings,
            set_connection_state,
            first_paint,
            crate::native_presence::desktop_presence,
            crate::command_line::desktop_commands::prepare_command_line,
            crate::command_line::desktop_commands::take_command_line_note,
            crate::native_presence::set_login_preference,
            crate::native_presence::dismiss_presence_offer,
            crate::native_presence::move_to_applications,
            crate::native_presence::take_relocated_setup,
            crate::native_presence::open_installed_app,
            set_update_notice,
            crate::native_presence::pin_to_taskbar,
            crate::updater::app_update_check,
            crate::updater::app_update_download,
            crate::updater::app_update_cancel,
            crate::updater::app_update_apply,
            crate::updater::app_update_resolve,
            crate::updater::app_update_receipt,
            crate::updater::app_update_service_record,
            crate::linux_package::linux_package_format,
            crate::announcement::say_to_screen_reader,
            cloud_window::open_cloud,
            cloud_window::close_cloud
        ]))
        .setup(|app| {
            // First, because the updater reads setup's result next. An update asked for in a terminal leaves it out: the updater refuses to
            // work while a setup runs. Where it finds nothing newer, the next ordinary start finishes setup.
            #[cfg(windows)]
            #[cfg_attr(not(cotal_updater), allow(unused_variables))]
            let finishing = !std::env::args().any(|arg| arg == "--update") && crate::setup_finish::begin(app.handle());
            #[cfg(all(cotal_updater, not(target_os = "linux")))]
            {
                app.handle().plugin(tauri_plugin_updater::Builder::new()
                    .pubkey(env!("COTAL_UPDATER_PUBLIC_KEY")).build())?;
                app.manage(crate::updater::load(app.handle()));
                #[cfg(windows)]
                if finishing { crate::updater::read_ahead(app.handle()); }
                crate::updater::watch_service(app.handle().clone());
            }
            let window = app.get_webview_window("main").ok_or("The main window is unavailable.")?;
            window.set_background_color(Some(tauri::window::Color(255, 252, 238, 255)))?;
            #[cfg(target_os = "macos")]
            app.handle().set_activation_policy(tauri::ActivationPolicy::Accessory)?;
            app.manage(native_presence::load(app.handle())?);
            let status = MenuItem::with_id(app, "status", "Reconnecting", false, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let stop = MenuItem::with_id(app, "stop-service", "Stop background service", false, None::<&str>)?;
            let dashboard = MenuItem::with_id(app, "dashboard", "Open dashboard", true, None::<&str>)?;
            let quit = MenuItem::with_id(
                app,
                "quit",
                "Quit app (computer stays connected)",
                true,
                None::<&str>,
            )?;
            let update = MenuItem::with_id(app, "update", "No desktop update", false, None::<&str>)?;
            let menu = Menu::with_items(app, &[&status, &update, &settings, &stop, &dashboard, &quit])?;
            app.manage(TrayStop(stop));
            app.manage(TrayUpdate(update));
            app.manage(TrayStatus(status));
            app.manage(SurfaceWord(std::sync::Mutex::new(String::new())));
            app.manage(AgentCount(std::sync::Mutex::new(String::new())));
            let icon = app
                .default_window_icon()
                .ok_or("The packaged application icon is missing.")?
                .clone();
            TrayIconBuilder::with_id("machine")
                .icon(icon)
                .menu(&menu)
                .tooltip("Cotal: Reconnecting")
                .show_menu_on_left_click(true)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        tauri::tray::TrayIconEvent::Click { .. }
                            | tauri::tray::TrayIconEvent::DoubleClick { .. }
                    ) {
                        let _ = tray.app_handle().emit("desktop-tray-open", ());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "update" => { show(app); let _ = app.emit("desktop-open-settings", ()); }
                    "settings" => { show(app); let _ = app.emit("desktop-open-settings", ()); }
                    "stop-service" => { show(app); let _ = app.emit("desktop-stop-service", ()); }
                    "dashboard" => { show(app); let _ = app.emit("desktop-open-dashboard", ()); }
                    "quit" => { if app.state::<crate::app_activity::Activity>().request_exit() { end_own_programs(app); app.exit(0); } },
                    _ => {}
                })
                .build(app)?;
            let open = !std::env::args().any(|arg| arg == "--background");
            #[cfg(all(cotal_updater, not(target_os = "linux")))]
            let open = match crate::updater::reopen(app.handle()) {
                Ok(Some(reopen)) => reopen,
                Ok(None) => open,
                Err(reason) => { let _ = app.emit("desktop-presence-error", reason); open },
            };
            #[cfg(all(cotal_updater, not(target_os = "linux")))]
            let open = open && !crate::updater::headless();
            if open { show(app.handle()); }
            #[cfg(all(cotal_updater, not(target_os = "linux")))]
            if crate::updater::headless() { crate::updater::run_headless(app.handle().clone()); }
            Ok(())
        })
        // A page that loads again knows nothing of the question that was open.
        .on_page_load(|webview, load| if webview.label() == "main" && load.event() == tauri::webview::PageLoadEvent::Started { review::close(webview.app_handle()); })
        .on_window_event(|window, event| {
            if window.label() != "main" { return cloud_window::event(window, event); }
            if let WindowEvent::Focused(focused) = event { window_focus(window.app_handle(), *focused); }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                match native_presence::explain_close(window.app_handle()) {
                    Ok(true) => {
                        #[cfg(target_os = "macos")]
                        let message = "Closing this window keeps Cotal in the menu bar, not the Dock. Open it from the menu bar or Applications. Quitting the app leaves this computer connected.";
                        #[cfg(not(target_os = "macos"))]
                        let message = "Closing this window keeps Cotal in your system tray. Open it from the tray. Quitting the app leaves this computer connected.";
                        let _ = window.emit("desktop-close-explained", message);
                        // Keep the first explanation visible until the person closes again.
                        return;
                    }
                    Err(message) => { let _ = window.emit("desktop-presence-error", message); return; }
                    Ok(false) => {}
                }
                let result = (|| -> tauri::Result<()> {
                    window.hide()?;
                    window_focus(window.app_handle(), false);
                    review::close(window.app_handle());
                    let _ = window.emit("desktop-hidden", ());
                    #[cfg(target_os = "macos")]
                    if !cloud_window::is_open(window.app_handle()) { window.app_handle().set_activation_policy(tauri::ActivationPolicy::Accessory)?; }
                    Ok(())
                })();
                if let Err(error) = result {
                    let _ = window.emit("desktop-presence-error", format!("Cotal could not hide its window: {error}"));
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Cotal could not initialize its native desktop application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                if !app.state::<crate::app_activity::Activity>().request_exit() { api.prevent_exit(); }
                else { end_own_programs(app); }
            }
            #[cfg(target_os = "macos")]
            match event {
                tauri::RunEvent::Reopen { .. } | tauri::RunEvent::Opened { .. } => show(app),
                _ => {}
            }
            #[cfg(not(target_os = "macos"))]
            { let _ = (app, event); }
        });
}
