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
        "Connected" | "Starting" | "Offline" | "Can't connect" | "Sign in required" | "Service stopped" | "Updating" | "Not set up" | "Disk full" | "Repair needed" => label,
        _ => "Starting",
    }
}

pub fn tray_menu(label: &str, agents: &str) -> String {
    let word = tray_word(label);
    if agents.is_empty() { word.into() } else { format!("{word} · {agents}") }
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
        assert!(load_preferences(&path).is_err());
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn tray_counts_only_observed_running_agents() {
        use serde_json::json;
        let frame = |agents| json!({"ok": true, "result": {"agents": agents}});
        assert_eq!(tray_menu("Connected", &agent_count(&frame(json!([])))), "Connected · 0 agents running");
        assert_eq!(tray_menu("Connected", &agent_count(&frame(json!([{"state":"read","agents":[{"state":"running"},{"state":"exited"}]}])))), "Connected · 1 agent running");
        assert_eq!(tray_menu("Connected", &agent_count(&frame(json!([{"state":"unreadable"}])))), "Connected · Agents unavailable");
    }
    #[test]
    fn tray_uses_the_window_word_even_when_the_poll_fails() {
        let failed = serde_json::json!({"ok":false,"error":{"code":"NOT_RUNNING"}});
        for word in ["Connected", "Starting", "Offline", "Can't connect", "Sign in required", "Service stopped", "Updating", "Not set up", "Disk full", "Repair needed"] {
            assert_eq!(tray_word(word), word);
            assert_eq!(tray_menu(word, &agent_count(&failed)), word);
            assert_eq!(tray_menu(word, "1 agent running"), format!("{word} · 1 agent running"));
        }
        assert_eq!(tray_menu("Needs attention", ""), "Starting");
        assert_eq!(tray_menu("", ""), "Starting");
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
