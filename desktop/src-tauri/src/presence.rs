use serde::{Deserialize, Serialize};
use std::path::Path;

pub const APP_ID: &str = "ai.cotal.desktop";

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Preferences {
    pub login: Option<bool>,
    pub recovered: bool,
    pub connected: bool,
    pub relocation_declined: bool,
    pub pin_offered: bool,
    pub close_explained: bool,
}

/// Load startup preferences without discarding an unreadable file.
pub fn load_preferences(path: &Path) -> Result<(Preferences, Option<String>), String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((Preferences::default(), None)),
        Err(error) => return Err(error.to_string()),
    };
    if let Ok(preferences) = serde_json::from_slice(&bytes) { return Ok((preferences, None)); }
    // Reserve a fresh name so an earlier recovery is never overwritten.
    for index in 0.. {
        let backup = path.with_extension(format!("json.invalid.{index}"));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&backup) {
            Ok(mut file) => {
                use std::io::Write;
                file.write_all(&bytes).and_then(|_| file.sync_all()).map_err(|error| error.to_string())?;
                std::fs::remove_file(path).map_err(|error| error.to_string())?;
                return Ok((Preferences { recovered: true, ..Preferences::default() }, Some(format!("Desktop preferences could not be read. The original file was kept at {}. Cotal is using defaults. No login setting was changed.", backup.display()))));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    unreachable!()
}

/// What the window says when the saved preferences can't be read at all. It names the folder that lets nobody through, or the file itself.
pub fn unread(path: &Path, error: &str) -> String {
    let place = path.ancestors().find(|place| std::fs::symlink_metadata(place).is_ok()).unwrap_or(path);
    format!("Cotal can’t read its settings. The system says about {}: {error}. Cotal starts with the usual settings and saves nothing until that is put right and you open it again.", place.display())
}

impl Preferences {
    pub fn login_enabled(&self) -> bool {
        self.connected && self.login.unwrap_or(true)
    }
}

/// The volume that holds a path: where it is mounted and whether it is mounted read-only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mount { pub at: String, pub read_only: bool }

/// One rule with `temporaryCopy` in bin/daemon/temporary-copy.ts: a packaged app under App Translocation, or
/// on a volume mounted read-only (a mounted disk image). Read-only comes from the volume's mount, not from
/// whether this user can write the folder, so an admin-installed /Applications copy is ordinary. Downloads
/// and a writable external disk are ordinary too. The sealed system volume is read-only but holds nothing
/// installable: /Applications reaches the writable Data volume through a firmlink.
pub fn temporary_copy(bundle: &Path, mount: Option<&Mount>) -> bool {
    bundle.extension().is_some_and(|ext| ext == "app")
        && (bundle.components().any(|component| component.as_os_str() == "AppTranslocation")
            || mount.is_some_and(|mount| mount.read_only && mount.at != "/"))
}

/// The mount that holds `path`, read with statfs. None when it can't be read, so nothing is called
/// temporary on a guess.
#[cfg(target_os = "macos")]
pub fn mount_of(path: &Path) -> Option<Mount> {
    use std::{ffi::{CStr, CString}, os::unix::ffi::OsStrExt};
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c_path.as_ptr(), &mut stat) } != 0 { return None; }
    let at = unsafe { CStr::from_ptr(stat.f_mntonname.as_ptr()) }.to_string_lossy().into_owned();
    Some(Mount { at, read_only: stat.f_flags & (libc::MNT_RDONLY as u32) != 0 })
}

/// This bundle is a temporary copy on this Mac.
#[cfg(target_os = "macos")]
pub fn temporary_bundle(bundle: &Path) -> bool {
    temporary_copy(bundle, mount_of(bundle).as_ref())
}

/// Where the built-in updater refuses to update in place: a packaged bundle on a mounted volume or in this
/// account's Downloads. This stays the updater's own rule, unchanged, so an update never gains a refusal
/// from the wider temporary-copy rule above; a copy that rule adds, such as one under App Translocation,
/// updates exactly as it did before.
pub fn update_refused_location(bundle: &Path, downloads: &Path) -> bool {
    bundle.extension().is_some_and(|ext| ext == "app")
        && (bundle.starts_with("/Volumes") || bundle.starts_with(downloads))
}

/// The move from setup's refusal writes this one-shot record before it reopens the copy in Applications.
/// `--relocated` alone never continues setup: the launch offer's move, or a hand-typed argument, has no
/// record, so the reopened app waits for the person to choose Connect.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelocatedSetup { pub space: String, pub written_ms: u64 }

/// How long the record stays good: long enough to copy and reopen, short enough that a reopen that
/// failed can't continue setup on some later launch.
pub const RELOCATED_SETUP_TTL_MS: u64 = 5 * 60 * 1000;

/// The space setup continues for after a move, or None. The caller deletes the record whatever this says.
pub fn relocated_setup<I, S>(args: I, record: Option<&[u8]>, now_ms: u64) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    if !launched_relocated(args) { return None; }
    let record: RelocatedSetup = serde_json::from_slice(record?).ok()?;
    let fresh = record.written_ms <= now_ms && now_ms - record.written_ms <= RELOCATED_SETUP_TTL_MS;
    (fresh && !record.space.is_empty()).then_some(record.space)
}

/// Why removing `com.apple.quarantine` from the moved copy didn't happen: the attribute wasn't there
/// (nothing to do), the copy did not satisfy the running app's own signing requirement, or anything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuarantineError { Absent, Unverified, Other }

/// After a successful copy, removes `com.apple.quarantine` from the bundle the move just made, and only
/// from it: `bundle` is that new copy in Applications, never the source and never another installation.
/// Without this, macOS reopens the moved copy from a new App Translocation folder, so the person ends up
/// in a temporary copy again.
///
/// The mark comes off only a copy that satisfies the running app's own designated signing requirement
/// (`verify`), so bytes that changed between this app's launch and the copy never reach Applications
/// unmarked: Gatekeeper would otherwise have assessed them on the next open. An unverified copy, or one
/// whose mark can't be removed, is removed again, as a failed copy is, and answers `MOVE_QUARANTINE_KEPT`.
/// The window offers the move once more, and after a second such answer in a row it offers the installer
/// instead, since a lasting cause won't pass by moving the same copy again. If that removal fails too, the
/// copy that remains is named. The attribute being absent already is not a failure.
pub fn clear_moved_quarantine(bundle: &Path, verify: impl FnOnce(&Path) -> Result<(), QuarantineError>, remove: impl FnOnce(&Path) -> Result<(), QuarantineError>) -> Result<(), String> {
    match verify(bundle).and_then(|()| remove(bundle)) {
        Ok(()) | Err(QuarantineError::Absent) => Ok(()),
        Err(_) => match std::fs::remove_dir_all(bundle) {
            Ok(()) => Err("MOVE_QUARANTINE_KEPT: Cotal was copied, but the copy could not be confirmed and opened as this app, so it was removed again.".into()),
            Err(_) => Err("MOVE_COPY_INCOMPLETE: Cotal could not be moved. A copy remains in Applications; remove it in Finder before trying again.".into()),
        },
    }
}

/// Checks that `bundle` satisfies the running app's own designated requirement (same signer and identity),
/// validating every architecture strictly. Any failure, including no requirement for the running app,
/// is `Unverified`.
#[cfg(target_os = "macos")]
pub fn same_signed_app(bundle: &Path) -> Result<(), QuarantineError> {
    use core_foundation::{base::TCFType, url::CFURL};
    use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement, SecStaticCode};
    use security_framework_sys::code_signing::{SecRequirementRef, SecStaticCodeRef};
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        // Security.framework, CSCommon.h; not exposed by security-framework-sys.
        fn SecCodeCopyDesignatedRequirement(code: SecStaticCodeRef, flags: u32, requirement: *mut SecRequirementRef) -> i32;
    }
    let unverified = |_| QuarantineError::Unverified;
    let running = SecCode::for_self(Flags::NONE).map_err(unverified)?;
    let mut requirement: SecRequirementRef = std::ptr::null_mut();
    // SecCodeCopyDesignatedRequirement takes a static code; a dynamic SecCode is accepted as one.
    let status = unsafe { SecCodeCopyDesignatedRequirement(running.as_concrete_TypeRef() as SecStaticCodeRef, 0, &mut requirement) };
    if status != 0 || requirement.is_null() { return Err(QuarantineError::Unverified); }
    let requirement = unsafe { SecRequirement::wrap_under_create_rule(requirement) };
    let url = CFURL::from_path(bundle, true).ok_or(QuarantineError::Unverified)?;
    let copy = SecStaticCode::from_path(&url, Flags::NONE).map_err(unverified)?;
    copy.check_validity(Flags::CHECK_ALL_ARCHITECTURES | Flags::STRICT_VALIDATE, &requirement).map_err(unverified)
}

/// Removes `com.apple.quarantine` from `bundle` itself, the folder the move just made. Its files are left
/// as they are: macOS judges an app by the attribute on its bundle, which is what `xattr -d` on the
/// bundle removes. `XATTR_NOFOLLOW` keeps it from following a symlink anywhere else. Apple documents
/// neither this attribute nor App Translocation, and `NSURL`'s quarantine key documents no removal either,
/// so this rests on observed behaviour; the macOS reproduction step re-measures it on every run.
#[cfg(target_os = "macos")]
pub fn remove_quarantine(bundle: &Path) -> Result<(), QuarantineError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let path = CString::new(bundle.as_os_str().as_bytes()).map_err(|_| QuarantineError::Other)?;
    let name = CString::new("com.apple.quarantine").expect("a constant name");
    if unsafe { libc::removexattr(path.as_ptr(), name.as_ptr(), libc::XATTR_NOFOLLOW) } == 0 { return Ok(()); }
    if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOATTR) { Err(QuarantineError::Absent) } else { Err(QuarantineError::Other) }
}

/// Copy into `destination`, which this call creates exclusively, so another installation is never
/// replaced. A copy that fails leaves nothing behind: this call made the folder a moment before, so it
/// removes it, and the next Move works. Only a removal that fails too leaves a partial copy.
pub fn copy_into_new(destination: &Path, copy: impl FnOnce() -> bool) -> Result<(), String> {
    std::fs::create_dir(destination).map_err(|error| match error.kind() {
        std::io::ErrorKind::AlreadyExists => "MOVE_DESTINATION_EXISTS: Cotal is already in Applications. Quit this copy and open Cotal from Applications.".to_string(),
        std::io::ErrorKind::PermissionDenied => "MOVE_NOT_PERMITTED: This account can't add apps to Applications. Ask an administrator to install Cotal.".to_string(),
        _ => "MOVE_COPY_FAILED: Cotal could not be copied to Applications. Try again.".to_string(),
    })?;
    if copy() { return Ok(()); }
    match std::fs::remove_dir_all(destination) {
        Ok(()) => Err("MOVE_COPY_FAILED: Cotal could not be copied to Applications. Try again.".into()),
        Err(_) => Err("MOVE_COPY_INCOMPLETE: Cotal could not be copied. A partial copy remains in Applications; remove it in Finder before trying again.".into()),
    }
}

/// The moved copy is reopened with this exact argument so setup can continue.
pub fn launched_relocated<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|arg| arg.as_ref() == "--relocated")
}

/// A verified inventory retains login startup during a manager restart, not after disconnect.
pub fn has_connected_space(result: &serde_json::Value) -> Option<bool> {
    // The accounts saved on this computer can't be read, so this status changes nothing.
    if result["account"]["unread"].is_string() { return None; }
    if let Some(connected) = account_connected(result) { return Some(connected); }
    let managers = result.get("managers")?.as_array()?;
    Some(managers.iter().any(|manager| {
        matches!(manager.get("state").and_then(|v| v.as_str()),
            Some("starting" | "answering" | "restarting" | "refused"))
    }))
}

fn account_connected(result: &serde_json::Value) -> Option<bool> {
    let account = result.get("account")?;
    if account["hostSupport"] != "supported" { return None; }
    Some(account["mode"] == "account" && account["lastRegistration"].is_string())
}

pub fn tray_word(label: &str) -> &str {
    match label {
        "Working" | "Reconnecting" | "Needs you" => label,
        _ => "Reconnecting",
    }
}

pub fn tray_menu(label: &str, agents: &str) -> String {
    let word = tray_word(label);
    if agents.is_empty() { word.into() } else { format!("{word} · {agents}") }
}

/// Whether the tray offers to stop the background service. Only a service that is known not to run has nothing to stop: one that
/// answers with an error, or not at all, is the one a person most wants to stop.
pub fn can_stop(frame: &serde_json::Value) -> bool {
    let error = &frame["error"];
    if frame["ok"] == true || error["native"]["code"] != "NOT_RUNNING" && error["code"] != "NOT_RUNNING" { return true; }
    let detail = if error["detail"].is_object() { &error["detail"] } else { &error["native"]["detail"] };
    detail["installed"] == true && detail["stopped"] != "by-you"
}

pub fn agent_count(frame: &serde_json::Value) -> String {
    if frame["ok"] != true { return String::new(); }
    let Some(rows) = frame["result"]["agents"].as_array() else { return String::new(); };
    if rows.iter().any(|row| row["state"] != "read" || !row["agents"].is_array()) {
        return "Agents unavailable".into();
    }
    let count = rows.iter().filter_map(|row| row["agents"].as_array())
        .flatten().filter(|agent| agent["state"] == "running").count();
    format!("{count} {} running", if count == 1 { "agent" } else { "agents" })
}

/// Quote the executable path in a Windows `Run` command.
#[cfg(any(windows, test))]
pub fn windows_login_command(executable: &Path) -> String {
    format!("\"{}\" --background", executable.display())
}

/// Match both the previous unquoted command and the current quoted command.
#[cfg(any(windows, test))]
pub fn windows_run_matches_executable(command: &str, executable: &Path) -> bool {
    let Some(path) = command.trim().strip_suffix(" --background") else { return false; };
    let path = path.strip_prefix('"').and_then(|path| path.strip_suffix('"')).unwrap_or(path);
    let path = Path::new(path);
    if !path.is_absolute() { return false; }
    let Ok(recorded) = std::fs::canonicalize(path) else { return false; };
    let Ok(current) = std::fs::canonicalize(executable) else { return false; };
    recorded == current
}

/// The startup approval record ends in eight zero bytes when enabled.
#[cfg(any(windows, test))]
pub fn windows_startup_approved_enabled(bytes: &[u8]) -> bool {
    bytes.len() < 8 || bytes.iter().rev().take(8).all(|&byte| byte == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_login_scope_matches_only_the_installed_executable() {
        let dir = std::env::temp_dir().join(format!("cotal login scope {}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let exe = dir.join("cotal-desktop.exe");
        let other = dir.join("another-cotal.exe");
        std::fs::write(&exe, b"exe").unwrap();
        std::fs::write(&other, b"other").unwrap();
        let quoted = windows_login_command(&exe);
        assert_eq!(quoted, format!("\"{}\" --background", exe.display()));
        assert!(windows_run_matches_executable(&quoted, &exe));
        assert!(windows_run_matches_executable(&format!("{} --background", exe.display()), &exe));
        assert!(!windows_run_matches_executable(&windows_login_command(&other), &exe));
        assert!(!windows_run_matches_executable("cotal-desktop.exe --background", &exe));
        assert!(!windows_run_matches_executable(&format!("\"{}\" --other", exe.display()), &exe));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(windows_startup_approved_enabled(&[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
        assert!(!windows_startup_approved_enabled(&[3, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]));
    }
    #[test]
    fn startup_recovers_invalid_preferences_without_overwriting_backups() {
        let directory = std::env::temp_dir().join(format!("cotal-preferences-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("presence.json");
        let (preferences, notice) = load_preferences(&path).unwrap();
        assert!(!preferences.recovered && notice.is_none());
        for (index, bytes) in [
            br#"{"relocationDeclined":false,"pinOffered":false,"closeExplained":false}"#.as_slice(),
            b"{broken".as_slice(),
            br#"{"login":"yes"}"#.as_slice(),
            &[0xff],
        ].into_iter().enumerate() {
            std::fs::write(&path, bytes).unwrap();
            let (preferences, notice) = load_preferences(&path).unwrap();
            assert!(preferences.recovered);
            assert!(!preferences.connected && preferences.login.is_none());
            assert!(!preferences.login_enabled());
            assert!(notice.unwrap().contains("No login setting was changed."));
            assert!(!path.exists());
            assert_eq!(std::fs::read(path.with_extension(format!("json.invalid.{index}"))).unwrap(), bytes);
            let serialized = serde_json::to_vec(&preferences).unwrap();
            assert!(serde_json::from_slice::<Preferences>(&serialized).unwrap().recovered);
        }
        std::fs::write(&path, br#"{"login":false,"connected":true}"#).unwrap();
        let (preferences, notice) = load_preferences(&path).unwrap();
        assert!(!preferences.recovered && notice.is_none());
        assert_eq!(preferences.login, Some(false));
        assert!(path.exists());
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        let error = load_preferences(&path).err().unwrap();
        assert!(unread(&path, &error).contains(&format!("about {}: {error}. ", path.display())));
        // Nothing lies there, so the folder above is what can be looked at.
        assert!(unread(&directory.join("closed/presence.json"), "denied").contains(&format!("about {}: denied. ", directory.display())));
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn tray_counts_only_observed_running_agents() {
        use serde_json::json;
        let frame = |agents| json!({"ok": true, "result": {"agents": agents}});
        assert_eq!(tray_menu("Working", &agent_count(&frame(json!([])))), "Working · 0 agents running");
        assert_eq!(tray_menu("Working", &agent_count(&frame(json!([{"state":"read","agents":[{"state":"running"},{"state":"exited"}]}])))), "Working · 1 agent running");
        assert_eq!(tray_menu("Working", &agent_count(&frame(json!([{"state":"unreadable"}])))), "Working · Agents unavailable");
    }
    #[test]
    fn tray_offers_stop_unless_the_service_is_known_not_to_run() {
        let refused = |code: &str, detail: serde_json::Value| serde_json::json!({"ok":false,"error":{"code":code,"detail":detail}});
        for frame in [
            serde_json::json!({"ok":true,"result":{"state":"ready"}}),
            serde_json::json!({"ok":true,"result":{"state":"starting"}}),
            refused("DEPENDENCY_UNAVAILABLE", serde_json::Value::Null),
            refused("VERSION_MISMATCH", serde_json::Value::Null),
            refused("NOT_RUNNING", serde_json::json!({"installed":true})),
            serde_json::json!({"ok":false,"error":{"code":"DEPENDENCY_UNAVAILABLE","native":{"code":"NOT_RUNNING","detail":{"installed":true}}}}),
        ] { assert!(can_stop(&frame), "{frame}"); }
        for frame in [
            refused("NOT_RUNNING", serde_json::json!({"installed":false})),
            refused("NOT_RUNNING", serde_json::json!({"installed":true,"stopped":"by-you"})),
            refused("NOT_RUNNING", serde_json::Value::Null),
            serde_json::json!({"ok":false,"error":{"code":"DEPENDENCY_UNAVAILABLE","native":{"code":"NOT_RUNNING"}}}),
        ] { assert!(!can_stop(&frame), "{frame}"); }
    }

    #[test]
    fn tray_uses_the_window_word_even_when_the_poll_fails() {
        let failed = serde_json::json!({"ok":false,"error":{"code":"NOT_RUNNING"}});
        for word in ["Working", "Reconnecting", "Needs you"] {
            assert_eq!(tray_word(word), word);
            assert_eq!(tray_menu(word, &agent_count(&failed)), word);
            assert_eq!(tray_menu(word, "1 agent running"), format!("{word} · 1 agent running"));
        }
        for old in ["Connected", "Starting", "Offline", "Can't connect", "Sign in required", "Service stopped", "Updating", "Not set up", "Disk full", "Repair needed", "Needs attention", ""] {
            assert_eq!(tray_menu(old, ""), "Reconnecting");
        }
    }

    #[test]
    fn login_defaults_only_when_connected_and_opt_out_survives_reconnect() {
        let mut p = Preferences::default();
        assert!(!p.login_enabled());
        p.connected = true;
        assert!(p.login_enabled());
        p.login = Some(false);
        assert!(!p.login_enabled());
        p.connected = false;
        assert!(!p.login_enabled());
        p.connected = true;
        assert!(!p.login_enabled());
        p.login = Some(true);
        assert!(p.login_enabled());
    }
    #[test]
    fn inventory_does_not_confuse_restart_or_selected_space_with_disconnect() {
        use serde_json::json;
        assert_eq!(has_connected_space(&json!({})), None);
        assert_eq!(has_connected_space(&json!({"managers": []})), Some(false));
        for account in [json!({"mode": "unavailable", "hostSupport": "unknown", "unread": "why"}), json!({"mode": "sign-in-required", "hostSupport": "supported", "unread": "why"})] {
            assert_eq!(has_connected_space(&json!({"account": account})), None);
            assert_eq!(has_connected_space(&json!({"account": account, "managers": []})), None);
            assert_eq!(has_connected_space(&json!({"account": account, "managers": [{"state": "answering"}]})), None);
        }
        assert_eq!(has_connected_space(&json!({"managers": [{"state":"stopped"}]})), Some(false));
        for state in ["starting", "answering", "restarting", "refused"] {
            assert_eq!(has_connected_space(&json!({"managers": [{"state":"stopped"}, {"state": state}]})), Some(true));
        }
    }
    /// The same rows as the `temporaryCopy` table in bin/smoke/daemon-repair-plan.smoke.ts.
    #[test]
    fn a_temporary_copy_is_translocation_or_a_read_only_volume() {
        let image = Mount { at: "/Volumes/Cotal".into(), read_only: true };
        let disk = Mount { at: "/Volumes/Work".into(), read_only: false };
        let data = Mount { at: "/System/Volumes/Data".into(), read_only: false };
        let sealed = Mount { at: "/".into(), read_only: true };
        let rows: [(&str, Option<&Mount>, bool); 9] = [
            ("/private/var/folders/ab/xyz/T/AppTranslocation/C0FFEE/d/Cotal.app", Some(&data), true),
            ("/Volumes/Cotal/Cotal.app", Some(&image), true),
            ("/Volumes/Work/Cotal.app", Some(&disk), false),
            ("/Users/a/Downloads/Cotal.app", Some(&data), false),
            // A writable volume, in a folder this user can't write: an admin or .pkg install.
            ("/Applications/Cotal.app", Some(&data), false),
            ("/Users/a/Applications/Cotal.app", Some(&data), false),
            ("/Applications/Cotal.app", Some(&sealed), false),
            // Gone, or its mount can't be read: never temporary on a guess.
            ("/Volumes/Cotal/Cotal.app", None, false),
            ("/Volumes/Cotal/cotal", Some(&image), false),
        ];
        for (bundle, mount, temporary) in rows {
            assert_eq!(temporary_copy(Path::new(bundle), mount), temporary, "{bundle} on {mount:?}");
        }
    }
    #[test]
    fn the_updater_keeps_its_own_location_rule() {
        // An update is refused only where it was before: a mounted volume or this account's Downloads.
        let downloads = Path::new("/Users/a/Downloads");
        for source in ["/Volumes/Cotal/Cotal.app", "/Users/a/Downloads/Cotal.app"] {
            assert!(update_refused_location(Path::new(source), downloads), "{source}");
        }
        // A translocated copy is a temporary copy for the move, but its update is not newly refused.
        for source in ["/Applications/Cotal.app", "/private/var/folders/ab/xyz/T/AppTranslocation/C0FFEE/d/Cotal.app", "/Users/a/Downloads-foreign/Cotal.app", "/Volumes/Cotal/cotal", "/Users/a/Applications/Cotal.app"] {
            assert!(!update_refused_location(Path::new(source), downloads), "{source}");
        }
    }
    #[test]
    fn the_move_clears_only_the_quarantine_on_the_copy_it_made() {
        let root = std::env::temp_dir().join(format!("cotal-quarantine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let source = root.join("image").join("Cotal.app");
        let destination = root.join("Applications").join("Cotal.app");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
        // Copy with the attribute, as ditto does, then clear it on the copy only.
        let mut cleared = Vec::new();
        let copied = copy_into_new(&destination, || { std::fs::write(destination.join("Info.plist"), b"x").is_ok() });
        assert_eq!(copied, Ok(()));
        let ok = |_: &Path| Ok(());
        let result = clear_moved_quarantine(&destination, ok, |path| { cleared.push(path.to_path_buf()); Ok(()) });
        assert_eq!(result, Ok(()));
        assert_eq!(cleared, vec![destination.clone()], "only the bundle the move just made, and only once");
        // The attribute is already absent: nothing to clear is not a failure.
        assert_eq!(clear_moved_quarantine(&destination, ok, |_| Err(QuarantineError::Absent)), Ok(()));
        // A copy that does not satisfy this app's own signing requirement keeps its mark: it is never touched,
        // and it is removed again with the same one step.
        let mut touched = false;
        let unverified = clear_moved_quarantine(&destination, |_| Err(QuarantineError::Unverified), |_| { touched = true; Ok(()) });
        assert!(unverified.unwrap_err().starts_with("MOVE_QUARANTINE_KEPT: "));
        assert!(!touched, "an unverified copy's mark is never removed");
        assert!(!destination.exists(), "and the unverified copy is not left in Applications");
        assert_eq!(copy_into_new(&destination, || true), Ok(()), "the next Move works");
        // Any other failure removes the copy this move made, so the next Move starts clean, and names its code.
        let refused = clear_moved_quarantine(&destination, ok, |_| Err(QuarantineError::Other));
        assert!(refused.unwrap_err().starts_with("MOVE_QUARANTINE_KEPT: "));
        assert!(!destination.exists(), "the quarantined copy is not left to reopen translocated");
        assert!(source.is_dir(), "the source is never touched");
        assert_eq!(copy_into_new(&destination, || true), Ok(()), "the next Move works");
        // A copy that cannot be removed either (here the path is no longer a folder, so removing it as one
        // fails) is named as a copy left in Applications, never as moved.
        std::fs::write(destination.join("Info.plist"), b"x").unwrap();
        let stuck = clear_moved_quarantine(&destination, ok, |path| { std::fs::remove_dir_all(path).unwrap(); std::fs::write(path, b"not a folder").unwrap(); Err(QuarantineError::Other) });
        assert!(stuck.unwrap_err().starts_with("MOVE_COPY_INCOMPLETE: "));
        assert!(destination.exists(), "what remains is reported, not hidden");
        let _ = std::fs::remove_dir_all(&root);
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn on_macos_the_real_attribute_is_removed_from_the_bundle_folder_only() {
        let root = std::env::temp_dir().join(format!("cotal-xattr-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = root.join("Cotal.app");
        let inside = bundle.join("Contents");
        std::fs::create_dir_all(&inside).unwrap();
        let other = root.join("Other.app");
        std::fs::create_dir_all(&other).unwrap();
        let set = |path: &Path| assert!(std::process::Command::new("/usr/bin/xattr").args(["-w", "com.apple.quarantine", "0083;00000000;Safari;"]).arg(path).status().unwrap().success());
        let has = |path: &Path| std::process::Command::new("/usr/bin/xattr").args(["-p", "com.apple.quarantine"]).arg(path).output().unwrap().status.success();
        set(&bundle); set(&inside); set(&other);
        assert_eq!(remove_quarantine(&bundle), Ok(()));
        assert!(!has(&bundle), "the moved bundle no longer carries it");
        assert!(has(&other), "another app is never touched");
        assert!(has(&inside), "only the bundle folder itself, as xattr -d on the bundle does");
        assert_eq!(remove_quarantine(&bundle), Err(QuarantineError::Absent), "nothing to remove is reported as absent");
        assert_eq!(clear_moved_quarantine(&bundle, |_| Ok(()), remove_quarantine), Ok(()), "and absent is not a failure of the move");
        // An unsigned folder never satisfies a signing requirement, so the real check refuses it.
        assert_eq!(same_signed_app(&bundle), Err(QuarantineError::Unverified));
        assert_eq!(remove_quarantine(&root.join("gone.app")), Err(QuarantineError::Other));
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn a_failed_copy_leaves_nothing_so_the_next_move_works() {
        let root = std::env::temp_dir().join(format!("cotal-move-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let destination = root.join("Cotal.app");
        // The copy fails partway: it wrote a file, then stopped.
        let failed = copy_into_new(&destination, || { std::fs::write(destination.join("partial"), b"x").unwrap(); false });
        assert!(failed.unwrap_err().starts_with("MOVE_COPY_FAILED: "));
        assert!(!destination.exists(), "the folder this move made is gone");
        assert_eq!(copy_into_new(&destination, || true), Ok(()), "the next Move succeeds");
        // An existing installation is never replaced, and its copy never runs.
        let mut ran = false;
        let existing = copy_into_new(&destination, || { ran = true; true });
        assert!(existing.unwrap_err().starts_with("MOVE_DESTINATION_EXISTS: "));
        assert!(!ran);
        assert!(destination.is_dir(), "the existing copy is kept");
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn only_setups_move_continues_setup_after_a_reopen() {
        assert!(launched_relocated(["--background", "--relocated"]));
        assert!(!launched_relocated(["--background", "--relocated-later"]));
        assert!(!launched_relocated(std::iter::empty::<&str>()));
        let now = 10 * RELOCATED_SETUP_TTL_MS;
        let record = |space: &str, written_ms: u64| serde_json::to_vec(&RelocatedSetup { space: space.into(), written_ms }).unwrap();
        let fresh = record("team", now - 1000);
        let fresh = fresh.as_slice();
        assert_eq!(relocated_setup(["--relocated"], Some(fresh), now), Some("team".into()));
        assert_eq!(relocated_setup(["--relocated"], None, now), None, "--relocated typed by hand has no record");
        assert_eq!(relocated_setup(std::iter::empty::<&str>(), Some(fresh), now), None, "a record alone is not a reopen");
        assert_eq!(relocated_setup(["--relocated"], Some(record("team", now - RELOCATED_SETUP_TTL_MS - 1).as_slice()), now), None, "a stale record");
        assert_eq!(relocated_setup(["--relocated"], Some(record("team", now + 1).as_slice()), now), None, "a record from the future");
        assert_eq!(relocated_setup(["--relocated"], Some(record("", now).as_slice()), now), None);
        assert_eq!(relocated_setup(["--relocated"], Some(&b"{"[..]), now), None);
    }
}
