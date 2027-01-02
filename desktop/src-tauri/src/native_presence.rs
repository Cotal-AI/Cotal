use crate::presence::{has_connected_space, Preferences};
use serde::Serialize;
use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};
#[cfg(not(windows))]
use tauri_plugin_autostart::ManagerExt;

/// The preferences, what the window says about reading them, and whether they couldn't be read. Then nothing is written over them.
pub struct Presence(pub Mutex<Preferences>, pub Option<String>, bool);

fn preference_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("presence.json"))
}

/// Shared by both copies: the config folder belongs to the bundle identifier, not to the bundle's location.
fn relocated_setup_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("relocated-setup.json"))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// The space whose setup the person started before the move to Applications, read once. The record is
/// deleted on this first read whatever it held, so a later launch never continues setup by itself.
#[tauri::command]
pub fn take_relocated_setup(app: AppHandle) -> Result<Option<String>, String> {
    let path = relocated_setup_path(&app)?;
    let record = fs::read(&path).ok();
    let _ = fs::remove_file(&path);
    Ok(crate::presence::relocated_setup(std::env::args(), record.as_deref(), now_ms()))
}

pub fn load(app: &AppHandle) -> Result<Presence, String> {
    let path = preference_path(app)?;
    Ok(match crate::presence::load_preferences(&path) {
        Ok((preferences, notice)) => Presence(Mutex::new(preferences), notice, false),
        Err(error) => Presence(Mutex::new(Preferences { recovered: true, ..Preferences::default() }), Some(crate::presence::unread(&path, &error)), true),
    })
}

fn save(app: &AppHandle, preferences: &Preferences) -> Result<(), String> {
    if app.state::<Presence>().2 { return Ok(()); }
    let path = preference_path(app)?;
    fs::create_dir_all(path.parent().ok_or("Desktop preference directory is unavailable.")?).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("json.new");
    fs::write(&temporary, serde_json::to_vec(preferences).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(temporary, path).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn bundle() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    executable.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))
        .map(PathBuf::from).ok_or_else(|| "Run the packaged Cotal application to install it.".to_string())
}

#[cfg(all(cotal_updater, target_os = "macos"))]
pub(crate) fn updater_location(app: &AppHandle, _explicit: bool) -> Result<PathBuf, String> {
    let source = bundle()?;
    if update_needs_move(app)? {
        return Err("Move Cotal to Applications before updating it. Disk image and Downloads copies cannot update themselves.".into());
    }
    Ok(source)
}

/// The built-in updater's own location rule, kept as it was: only a copy on a mounted volume or in Downloads
/// is asked to move before it updates, so no update is refused that was allowed before.
pub(crate) fn update_needs_move(app: &AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        if cfg!(debug_assertions) { return Ok(false); }
        return Ok(crate::presence::update_refused_location(&bundle()?, &app.path().download_dir().map_err(|e| e.to_string())?));
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = app; Ok(false) }
}

#[cfg(all(cotal_updater, target_os = "windows"))]
pub(crate) fn updater_location(app: &AppHandle, explicit: bool) -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let directory = executable.parent().ok_or_else(|| "Run the installed Cotal application to update it.".to_string())?;
    if !directory.join("uninstall.exe").is_file() || !directory.join("runtime").join("desktop-runtime.json").is_file() {
        return Err("Run the installed Cotal application to update it.".into());
    }
    // An explicit retry may hand a verified installer back to NSIS recovery,
    // but never while another setup owns the handover.
    let install = app.path().resource_dir().map_err(|_| "The packaged installation is unavailable.")?;
    if crate::setup_state::running() || (crate::setup_state::interrupted(&install)? && !explicit) {
        return Err("Setup was interrupted. Run the installer again to finish updating Cotal.".into());
    }
    Ok(directory.to_path_buf())
}

pub(crate) fn transient(app: &AppHandle) -> Result<bool, String> {
    // Only the bundle's own location decides; the handle is kept for callers on every platform.
    let _ = app;
    #[cfg(target_os = "macos")]
    {
        if cfg!(debug_assertions) { return Ok(false); }
        return Ok(crate::presence::temporary_bundle(&bundle()?));
    }
    #[cfg(not(target_os = "macos"))]
    { Ok(false) }
}

#[cfg(windows)]
const MACHINE_LOGIN_REMAINS_MESSAGE: &str = "An earlier version also set Cotal to open at login for every user of this computer. To remove that, open Cotal once as an administrator and change Open at login there.";

#[cfg(windows)]
fn windows_reg_string(
    root: windows::Win32::System::Registry::HKEY,
    subkey: windows::core::PCWSTR,
    name: windows::core::PCWSTR,
) -> Result<Option<String>, String> {
    use windows::Win32::System::Registry::{RegGetValueW, RRF_NOEXPAND, RRF_RT_REG_SZ};
    let mut bytes = 0u32;
    let status = unsafe {
        RegGetValueW(root, subkey, name, RRF_RT_REG_SZ | RRF_NOEXPAND, None, None, Some(&mut bytes))
    };
    if status.0 == 2 { return Ok(None); }
    if status.0 != 0 { return Err(format!("Windows registry read failed ({}).", status.0)); }
    let mut words = vec![0u16; (bytes as usize).div_ceil(2)];
    let mut actual = (words.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(root, subkey, name, RRF_RT_REG_SZ | RRF_NOEXPAND, None, Some(words.as_mut_ptr().cast()), Some(&mut actual))
    };
    if status.0 == 2 { return Ok(None); }
    if status.0 != 0 { return Err(format!("Windows registry read failed ({}).", status.0)); }
    let words = &words[..(actual as usize / 2).min(words.len())];
    let end = words.iter().position(|&c| c == 0).unwrap_or(words.len());
    Ok(Some(String::from_utf16_lossy(&words[..end])))
}

#[cfg(windows)]
const RUN_KEY: windows::core::PCWSTR = windows::core::w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
#[cfg(windows)]
const APPROVED_KEY: windows::core::PCWSTR = windows::core::w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run");
#[cfg(windows)]
const LOGIN_VALUE: windows::core::PCWSTR = windows::core::w!("Cotal");

#[cfg(windows)]
fn windows_hkcu_login_enabled() -> Result<bool, String> {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_BINARY};
    if windows_reg_string(HKEY_CURRENT_USER, RUN_KEY, LOGIN_VALUE)?.is_none() { return Ok(false); }
    let mut bytes = 0u32;
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, APPROVED_KEY, LOGIN_VALUE, RRF_RT_REG_BINARY, None, None, Some(&mut bytes))
    };
    if status.0 == 2 { return Ok(true); }
    if status.0 != 0 { return Err(format!("Windows startup approval read failed ({}).", status.0)); }
    let mut buf = vec![0u8; bytes as usize];
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, APPROVED_KEY, LOGIN_VALUE, RRF_RT_REG_BINARY, None, Some(buf.as_mut_ptr().cast()), Some(&mut bytes))
    };
    if status.0 == 2 { return Ok(true); }
    if status.0 != 0 { return Err(format!("Windows startup approval read failed ({}).", status.0)); }
    buf.truncate(bytes as usize);
    Ok(crate::presence::windows_startup_approved_enabled(&buf))
}

#[cfg(windows)]
fn windows_set_hkcu_login(enabled: bool) -> Result<(), String> {
    use windows::{core::PCWSTR, Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegOpenKeyExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_BINARY, REG_OPTION_NON_VOLATILE, REG_SZ,
    }};
    if !enabled {
        let status = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, LOGIN_VALUE) };
        return match status.0 {
            0 | 2 => Ok(()),
            code => Err(format!("Open at login could not be removed ({code}).")),
        };
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let command = crate::presence::windows_login_command(&exe);
    let bytes: Vec<u8> = command.encode_utf16().chain(std::iter::once(0)).flat_map(u16::to_le_bytes).collect();
    let mut hkey = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(HKEY_CURRENT_USER, RUN_KEY, None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, None, &mut hkey, None)
    };
    if status.0 != 0 { return Err(format!("Open at login could not open the current-user Run key ({}).", status.0)); }
    let status = unsafe {
        let status = RegSetValueExW(hkey, LOGIN_VALUE, None, REG_SZ, Some(&bytes));
        let _ = RegCloseKey(hkey);
        status
    };
    if status.0 != 0 { return Err(format!("Open at login could not be written ({}).", status.0)); }
    let mut approved = HKEY::default();
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, APPROVED_KEY, None, KEY_SET_VALUE, &mut approved) };
    if status.0 == 2 { return Ok(()); }
    if status.0 != 0 { return Err(format!("Open at login startup approval key could not be opened ({}).", status.0)); }
    let enabled_bytes = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    let status = unsafe {
        let status = RegSetValueExW(approved, LOGIN_VALUE, None, REG_BINARY, Some(&enabled_bytes));
        let _ = RegCloseKey(approved);
        status
    };
    if status.0 != 0 { return Err(format!("Open at login startup approval could not be updated ({}).", status.0)); }
    Ok(())
}

#[cfg(windows)]
fn reconcile_owned_hklm_login() -> Result<(), String> {
    use windows::Win32::System::Registry::{RegDeleteKeyValueW, HKEY_LOCAL_MACHINE};
    let Some(value) = windows_reg_string(HKEY_LOCAL_MACHINE, RUN_KEY, LOGIN_VALUE)? else { return Ok(()); };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !crate::presence::windows_run_matches_executable(&value, &exe) { return Ok(()); }
    let status = unsafe { RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, RUN_KEY, LOGIN_VALUE) };
    match status.0 {
        0 | 2 => Ok(()),
        5 => Err(MACHINE_LOGIN_REMAINS_MESSAGE.into()),
        code => Err(format!("Machine-wide Open at login entry could not be removed ({code}).")),
    }
}

fn is_login_enabled(app: &AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    { let _ = app; windows_hkcu_login_enabled() }
    #[cfg(not(windows))]
    { app.autolaunch().is_enabled().map_err(|e| e.to_string()) }
}

fn apply_login(app: &AppHandle, preferences: &Preferences) -> Result<(), String> {
    if preferences.recovered { return Ok(()); }
    let enabled = preferences.login_enabled() && !transient(app)?;
    if is_login_enabled(app)? != enabled {
        #[cfg(windows)]
        windows_set_hkcu_login(enabled)?;
        #[cfg(not(windows))]
        if enabled { app.autolaunch().enable() } else { app.autolaunch().disable() }
            .map_err(|e| format!("Open at login could not be changed: {e}"))?;
    }
    Ok(())
}

/// Only successful replies from the bundled, authenticated daemon update connection intent.
pub fn observe(app: &AppHandle, operation: &str, frame: &serde_json::Value) -> Result<(), String> {
    if frame.get("ok").and_then(|v| v.as_bool()) != Some(true) { return Ok(()); }
    let result = &frame["result"];
    let connected = match operation {
        "status" => has_connected_space(result),
        "setup" if result["launchReady"].as_bool() == Some(true) => Some(true),
        _ => None,
    };
    if let Some(connected) = connected {
        let state = app.state::<Presence>();
        let mut p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
        let changed = p.connected != connected;
        p.connected = connected;
        apply_login(app, &p)?;
        if changed { save(app, &p)?; }
        #[cfg(windows)]
        if !p.recovered { reconcile_owned_hklm_login()?; }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceView {
    login_enabled: bool,
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    login_error: Option<String>,
    relocation_offer: bool,
    pin_offer: bool,
    pin_message: String,
    preference_notice: Option<String>,
}

#[tauri::command]
pub async fn desktop_presence(app: AppHandle) -> Result<PresenceView, String> {
    let (connected, pin_offered, relocation_declined) = {
        let state = app.state::<Presence>();
        let p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
        (p.connected, p.pin_offered, p.relocation_declined)
    };
    let (pin_offer, pin_message) = if connected && !pin_offered {
        pin_status(&app).await
    } else { (false, String::new()) };
    #[cfg(windows)]
    let login_error = {
        let state = app.state::<Presence>();
        let p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
        if p.recovered { None } else { reconcile_owned_hklm_login().err() }
    };
    Ok(PresenceView {
        login_enabled: is_login_enabled(&app)?,
        #[cfg(windows)]
        login_error,
        relocation_offer: !relocation_declined && transient(&app)?,
        pin_offer,
        pin_message,
        preference_notice: app.state::<Presence>().1.clone(),
    })
}

#[tauri::command]
pub fn set_login_preference(app: AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(feature = "updater-e2e")]
    let _activity = app.state::<crate::app_activity::Activity>().request("set-login-preference")?;
    #[cfg(not(feature = "updater-e2e"))]
    let _activity = app.state::<crate::app_activity::Activity>().request()?;
    let state = app.state::<Presence>();
    let mut p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
    if enabled && !p.connected { return Err("Connect this computer before enabling Open at login.".into()); }
    if enabled && transient(&app)? { return Err("Move Cotal to Applications before enabling Open at login.".into()); }
    p.recovered = false;
    p.login = Some(enabled);
    apply_login(&app, &p)?;
    save(&app, &p)?;
    #[cfg(windows)]
    reconcile_owned_hklm_login()?;
    Ok(())
}

#[tauri::command]
pub fn dismiss_presence_offer(app: AppHandle, offer: String) -> Result<(), String> {
    #[cfg(feature = "updater-e2e")]
    let _activity = app.state::<crate::app_activity::Activity>().request("dismiss-presence-offer")?;
    #[cfg(not(feature = "updater-e2e"))]
    let _activity = app.state::<crate::app_activity::Activity>().request()?;
    let state = app.state::<Presence>();
    let mut p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
    match offer.as_str() {
        "relocation" => p.relocation_declined = true,
        "pin" => p.pin_offered = true,
        _ => return Err("Unknown desktop offer.".into()),
    }
    save(&app, &p)
}

/// The source is this executable's bundle and the destination is fixed. Existing apps are never replaced.
/// `for_setup` names the space whose setup the person started, from setup's refusal. Only then does the
/// reopened copy continue that setup, through a one-shot record; `--relocated` alone never does.
#[tauri::command]
pub async fn move_to_applications(app: AppHandle, for_update: Option<bool>, for_setup: Option<String>) -> Result<(), String> {
    #[cfg(feature = "updater-e2e")]
    let _activity = app.state::<crate::app_activity::Activity>().request("move-to-applications")?;
    #[cfg(not(feature = "updater-e2e"))]
    let _activity = app.state::<crate::app_activity::Activity>().request()?;
    #[cfg(target_os = "macos")]
    {
        // A temporary copy may move; so may a copy the updater asks to move before it updates (in Downloads),
        // or that update's own Move to Applications button would answer that no move is needed.
        if !transient(&app)? && !(for_update == Some(true) && update_needs_move(&app)?) { return Err("MOVE_NOT_NEEDED: This copy isn't running from a disk image or a temporary App Translocation folder, so it doesn't need moving.".into()); }
        let source = bundle()?;
        let destination = PathBuf::from("/Applications/Cotal.app");
        // Reserve the destination exclusively before copying. Never overwrite another installation.
        // Each failure names its own code, so the window shows its own true sentence and step.
        crate::presence::copy_into_new(&destination, || {
            std::process::Command::new("/usr/bin/ditto").arg(&source).arg(&destination).status().is_ok_and(|status| status.success())
        })?;
        // Only the bundle this move just made, only after the copy succeeded, and only when it satisfies this
        // running app's own signing requirement: ditto keeps the source's com.apple.quarantine, and with it
        // macOS would reopen this copy translocated.
        crate::presence::clear_moved_quarantine(&destination, crate::presence::same_signed_app, crate::presence::remove_quarantine)?;
        tauri_plugin_single_instance::destroy(&app);
        // Best effort: without the record the reopened copy just waits for Connect, and the copy
        // already in Applications is never left behind by a failed write here.
        let record = relocated_setup_path(&app).ok();
        if let Some(record) = &record { let _ = fs::remove_file(record); }
        if let (Some(record), Some(space)) = (&record, for_setup.filter(|space| !space.is_empty() && for_update != Some(true))) {
            if let (Some(parent), Ok(bytes)) = (record.parent(), serde_json::to_vec(&crate::presence::RelocatedSetup { space, written_ms: now_ms() })) {
                let _ = fs::create_dir_all(parent).and_then(|_| fs::write(record, bytes));
            }
        }
        let mut reopen = std::process::Command::new("/usr/bin/open");
        reopen.args(["-n", "/Applications/Cotal.app"]);
        // Moving to update reopens the app normally. It must not resume onboarding.
        if for_update != Some(true) { reopen.args(["--args", "--relocated"]); }
        let status = reopen.status().map_err(|_| "MOVE_REOPEN_FAILED: Cotal was copied to Applications but could not reopen. Open it from Applications.".to_string())?;
        if !status.success() { return Err("MOVE_REOPEN_FAILED: Cotal was copied to Applications but could not reopen. Open it from Applications.".into()); }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, for_update, for_setup); Err("Moving to Applications is available only on macOS.".into()) }
}

/// Open the copy already in Applications, then quit this one. It never replaces or touches that copy.
/// When nothing is there, it says so and this copy keeps running.
#[tauri::command]
pub fn open_installed_app(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let installed = PathBuf::from("/Applications/Cotal.app");
        if !installed.join("Contents").is_dir() { return Err("MOVE_INSTALLED_MISSING: Cotal isn't in Applications. Move this copy there first.".into()); }
        tauri_plugin_single_instance::destroy(&app);
        let opened = std::process::Command::new("/usr/bin/open").args(["-n", "/Applications/Cotal.app"]).status().is_ok_and(|status| status.success());
        if !opened { return Err("MOVE_OPEN_FAILED: Cotal is in Applications but could not be opened from here. Open it from Applications.".into()); }
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = app; Err("Opening Cotal from Applications is available only on macOS.".into()) }
}

pub fn explain_close(app: &AppHandle) -> Result<bool, String> {
    let state = app.state::<Presence>();
    let mut p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
    if p.close_explained { return Ok(false); }
    p.close_explained = true;
    save(app, &p)?;
    Ok(true)
}

#[cfg(windows)]
fn taskbar_manager() -> Result<windows::UI::Shell::TaskbarManager, String> {
    use windows::{core::w, UI::Shell::{ITaskbarManagerDesktopAppSupportStatics, TaskbarManager}, Win32::System::Registry::*};
    windows::core::factory::<TaskbarManager, ITaskbarManagerDesktopAppSupportStatics>()
        .map_err(|_| "This Windows version does not support desktop taskbar pin requests.".to_string())?;
    let mut required = 0u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE,
        w!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModel\\LimitedAccessFeatures\\com.microsoft.windows.taskbar.pin"),
        w!("4096B239A7295B635C090E647E867B5707DA6AB6CB78340B01FE4E0C8F4953D4"),
        RRF_RT_REG_DWORD, None, Some((&mut required as *mut u32).cast()), Some(&mut size)) };
    // Missing feature metadata means no LAF restriction, per Microsoft's documented probe.
    if status.0 != 0 && status.0 != 2 { return Err("Windows taskbar pin permission could not be checked.".into()); }
    if required != 0 { return Err("This Windows version requires Microsoft's taskbar pin approval token, which Cotal does not have. Use the taskbar's Pin to taskbar menu.".into()); }
    let manager = TaskbarManager::GetDefault().map_err(|e| e.to_string())?;
    if !manager.IsSupported().map_err(|e| e.to_string())? || !manager.IsPinningAllowed().map_err(|e| e.to_string())? {
        return Err("Windows or your administrator does not allow taskbar pin requests.".into());
    }
    Ok(manager)
}

async fn pin_status(app: &AppHandle) -> (bool, String) {
    #[cfg(windows)]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        if let Err(e) = app.run_on_main_thread(move || {
            let operation = taskbar_manager().and_then(|manager| manager.IsCurrentAppPinnedAsync().map_err(|e| e.to_string()));
            let _ = tx.send(operation);
        }) { return (false, format!("Windows could not check taskbar pinning: {e}")); }
        match rx.await {
            Ok(Ok(operation)) => match operation.await {
                    Ok(true) => (false, "Cotal is pinned to your taskbar.".into()),
                    Ok(false) => (true, String::new()),
                    Err(e) => (false, format!("Windows could not check taskbar pinning: {e}")),
            },
            Ok(Err(message)) => (false, message),
            Err(e) => (false, format!("Windows could not check taskbar pinning: {e}")),
        }
    }
    #[cfg(not(windows))]
    { let _ = app; (false, String::new()) }
}

#[tauri::command]
pub async fn pin_to_taskbar(app: AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    {
        {
            let state = app.state::<Presence>();
            let p = state.0.lock().map_err(|_| "Desktop preferences are busy.")?;
            if !p.connected || p.pin_offered { return Err("This taskbar pin offer is no longer available.".into()); }
        }
        let window = app.get_webview_window("main").ok_or("The Cotal window is unavailable.")?;
        if !window.is_focused().map_err(|e| e.to_string())? { return Err("Bring Cotal to the foreground before pinning.".into()); }
        dismiss_presence_offer(app.clone(), "pin".into())?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        // Create the consent request on the foreground UI thread, never on the async worker.
        app.run_on_main_thread(move || {
            let operation = taskbar_manager().and_then(|manager| manager.RequestPinCurrentAppAsync().map_err(|e| e.to_string()));
            let _ = tx.send(operation);
        }).map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())??.await.map_err(|e| format!("Windows could not pin Cotal: {e}"))
    }
    #[cfg(not(windows))]
    { let _ = app; Err("Taskbar pin requests are available only on supported Windows versions.".into()) }
}
