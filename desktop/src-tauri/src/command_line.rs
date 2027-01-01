//! The `cotal` command that comes with the app: its bundled CLI run by its bundled Node.
//!
//! The launcher sits in a `bin` folder of its own inside the installation, so an update replaces
//! it in place and uninstalling removes it. That folder always goes last on PATH: a `cotal` that npm
//! or the shell installer already put on PATH stays the one that runs.
//! Windows installers add the folder to the PATH of the account that runs them and remove it again
//! on uninstall. Another account of that computer never ran an installer, so from Program Files the
//! app adds the folder there the first time it opens. A macOS disk image runs no installer either, so
//! the app adds the line itself the first time it runs from a lasting location. Linux packages link
//! `/usr/bin/cotal` in their own scripts.

use std::path::{Path, PathBuf};
#[cfg(any(test, all(target_os = "macos", feature = "desktop")))]
#[path = "command_line_macos.rs"]
mod macos;

/// Whether a PATH entry names `dir`, the way Windows resolves it: variables expanded, a trailing
/// separator ignored, any case.
fn same_entry(entry: &str, dir: &str, expand: &dyn Fn(&str) -> String) -> bool {
    let key = |value: &str| expand(value).trim_end_matches('\\').to_lowercase();
    !entry.is_empty() && key(entry) == key(dir)
}

/// A Windows PATH value with `dir` after its last entry, or `None` when it already names `dir`.
/// Trailing semicolons stay at the end (Windows writes its default user PATH with one), so
/// taking `dir` out again gives back the value exactly.
pub fn windows_path_with(path: &str, dir: &str, expand: &dyn Fn(&str) -> String) -> Option<String> {
    if path.split(';').any(|entry| same_entry(entry, dir, expand)) { return None; }
    if path.is_empty() { return Some(dir.to_string()); }
    let kept = path.trim_end_matches(';');
    Some(format!("{kept};{dir}{}", &path[kept.len()..]))
}

/// A Windows PATH value without `dir`, or `None` when it does not name `dir`. Every other entry
/// keeps its exact spelling and place.
pub fn windows_path_without(path: &str, dir: &str, expand: &dyn Fn(&str) -> String) -> Option<String> {
    if !path.split(';').any(|entry| same_entry(entry, dir, expand)) { return None; }
    Some(path.split(';').filter(|entry| !same_entry(entry, dir, expand)).collect::<Vec<_>>().join(";"))
}

/// The startup files a login shell reads, for the shells whose PATH grammar is known, chosen as
/// the bundled CLI chooses them when it adds an agent application's folder
/// (`bin/daemon/desktop-agent-apps.ts`). A bash login shell reads the first of `.bash_profile`,
/// `.bash_login` and `.profile`, and a terminal's bash reads `.bashrc`, so bash gets both.
pub fn shell_startup_files(shell: &str, home: &Path, config_home: Option<&Path>, exists: &dyn Fn(&Path) -> bool) -> Result<Vec<PathBuf>, String> {
    let config_home = config_home.filter(|path| !path.as_os_str().is_empty());
    if config_home.is_some_and(|path| !path.is_absolute()) {
        return Err("The shell's configuration directory is not absolute".into());
    }
    match Path::new(shell).file_name().and_then(|name| name.to_str()).unwrap_or("") {
        "zsh" => Ok(vec![config_home.unwrap_or(home).join(".zshrc")]),
        "bash" => {
            let login = [".bash_profile", ".bash_login", ".profile"].iter().map(|name| home.join(name))
                .find(|file| exists(file)).unwrap_or_else(|| home.join(".profile"));
            Ok(vec![login, home.join(".bashrc")])
        }
        "fish" => Ok(vec![config_home.map(Path::to_path_buf).unwrap_or_else(|| home.join(".config")).join("fish/conf.d/cotal-app.fish")]),
        _ => Err(format!("Cotal could not put its cotal command on PATH for the login shell {}.", if shell.is_empty() { "(none)" } else { shell })),
    }
}

/// The startup-file line that puts `dir` last on PATH, in the grammar of `shell`.
pub fn shell_path_line(shell: &str, dir: &str) -> String {
    if Path::new(shell).file_name().is_some_and(|name| name == "fish") {
        return format!("fish_add_path --path --append '{}'", dir.replace('\\', "\\\\").replace('\'', "\\'"));
    }
    let mut quoted = String::new();
    for c in dir.chars() {
        if matches!(c, '\\' | '"' | '$' | '`') { quoted.push('\\'); }
        quoted.push(c);
    }
    format!("export PATH=\"$PATH:{quoted}\"")
}

/// Whether `dir` lies in one of `folders`, compared by whole parts and in any case, as Windows does.
#[cfg(any(test, all(windows, feature = "desktop")))]
fn lies_in(dir: &str, folders: &[String]) -> bool {
    let parts = |path: &str| path.split(['\\', '/']).filter(|part| !part.is_empty()).map(str::to_lowercase).collect::<Vec<_>>();
    let dir = parts(dir);
    !dir.iter().any(|part| part == "..") && folders.iter().map(|folder| parts(folder)).any(|folder| !folder.is_empty() && dir.len() > folder.len() && dir.starts_with(&folder))
}

/// Whether `record` says that the app added `dir`. Windows gives a program its path in the spelling it was started with.
#[cfg(any(test, all(windows, feature = "desktop")))]
fn was_added(record: &Path, dir: &str) -> bool {
    let record = std::fs::read(record).ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    record.as_ref().and_then(|value| value["bin"].as_str()).is_some_and(|bin| bin.eq_ignore_ascii_case(dir))
}

/// Add `dir` for this account once, recorded in `record`, if it lies in one of the `protected` folders. Anywhere else another
/// account may be able to put its own programs there, and a PATH entry would run them as this one. An entry that the person takes
/// off afterwards stays off.
#[cfg(any(test, all(windows, feature = "desktop")))]
fn add_once(record: &Path, dir: &str, protected: &[String], add: impl FnOnce() -> Result<String, String>) -> Result<(), String> {
    if !lies_in(dir, protected) { return Err(format!("{dir} is not in Program Files, so the app leaves PATH as it is")); }
    if was_added(record, dir) { return Ok(()); }
    add()?;
    std::fs::create_dir_all(record.parent().ok_or("the record has no folder")?)
        .and_then(|()| std::fs::write(record, serde_json::json!({ "bin": dir }).to_string()))
        .map_err(|error| format!("{}: {error}", record.display()))
}

/// This installation's `bin` folder, as a PATH entry names it.
#[cfg(all(windows, feature = "desktop"))]
fn bin_folder() -> Result<String, String> {
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let bin = executable.parent().ok_or("the application has no directory")?.join("bin");
    let dir = bin.to_str().ok_or("the installation folder name is not valid Unicode")?;
    if dir.contains(';') { return Err(format!("{dir} contains a semicolon, so it cannot be a PATH entry")); }
    Ok(dir.to_string())
}

/// A folder as Windows itself names it. The environment can hold anything.
#[cfg(all(windows, feature = "desktop"))]
fn known_folder(id: &windows::core::GUID) -> Option<String> {
    use windows::Win32::{System::Com::CoTaskMemFree, UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT}};
    unsafe {
        let path = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let text = path.to_string().ok();
        CoTaskMemFree(Some(path.0 as *const std::ffi::c_void));
        text
    }
}

/// Where this account's app records the folder that it added.
#[cfg(all(windows, feature = "desktop"))]
fn added_record() -> Option<PathBuf> {
    known_folder(&windows::Win32::UI::Shell::FOLDERID_RoamingAppData).map(|folder| Path::new(&folder).join(crate::presence::APP_ID).join("command-line.json"))
}

/// Put the command on this account's PATH the first time the app opens there from Program Files.
#[cfg(all(windows, feature = "desktop"))]
fn ensure_on_user_path() -> Result<(), String> {
    use windows::Win32::UI::Shell::{FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86};
    let record = added_record().ok_or("Windows names no folder for this account's settings")?;
    let protected: Vec<String> = [FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86].iter().filter_map(known_folder).collect();
    add_once(&record, &bin_folder()?, &protected, || set_on_user_path(true))
}

/// Add (`present`) or remove this installation's `bin` folder on the current user's PATH, keeping
/// the value's registry type so `%VAR%` entries stay as they are, then tell running programs the
/// environment changed. The Windows installers call this through `--add-command-line` and
/// `--remove-command-line`. Returns what it did.
#[cfg(all(windows, feature = "desktop"))]
pub fn set_on_user_path(present: bool) -> Result<String, String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_VALUE_TYPE, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };
    use windows::Win32::UI::WindowsAndMessaging::{SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE};
    let bin = bin_folder()?;
    let dir = bin.as_str();
    if present && !Path::new(dir).join("cotal.cmd").is_file() {
        return Err(format!("{dir} has no cotal.cmd. Run the installer again."));
    }
    // After an uninstall, the next installation in this folder counts as a new one.
    if let Some(record) = added_record().filter(|record| !present && was_added(record, dir)) { let _ = std::fs::remove_file(record); }
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
    let (mut kind, mut bytes) = (REG_VALUE_TYPE::default(), 0u32);
    let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, w!("Environment"), w!("Path"), flags, Some(&mut kind), None, Some(&mut bytes)) };
    let path = match status.0 {
        2 => { kind = REG_EXPAND_SZ; String::new() }
        0 => {
            let mut words = vec![0u16; (bytes as usize).div_ceil(2)];
            let mut actual = (words.len() * 2) as u32;
            let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, w!("Environment"), w!("Path"), flags, Some(&mut kind), Some(words.as_mut_ptr().cast()), Some(&mut actual)) };
            if status.0 != 0 { return Err(format!("the user PATH could not be read ({})", status.0)); }
            let words = &words[..(actual as usize / 2).min(words.len())];
            String::from_utf16_lossy(&words[..words.iter().position(|&c| c == 0).unwrap_or(words.len())])
        }
        code => return Err(format!("the user PATH could not be read ({code})")),
    };
    let expand = |value: &str| -> String {
        let source: Vec<u16> = value.encode_utf16().chain(Some(0)).collect();
        let needed = unsafe { ExpandEnvironmentStringsW(PCWSTR(source.as_ptr()), None) };
        let mut out = vec![0u16; needed as usize];
        let written = unsafe { ExpandEnvironmentStringsW(PCWSTR(source.as_ptr()), Some(&mut out)) };
        if needed == 0 || written == 0 || written > needed { return value.to_string(); }
        String::from_utf16_lossy(&out[..written as usize - 1])
    };
    let next = if present { windows_path_with(&path, dir, &expand) } else { windows_path_without(&path, dir, &expand) };
    let Some(next) = next else {
        return Ok(format!("{dir} {} on the user PATH", if present { "was already" } else { "was not" }));
    };
    let data: Vec<u8> = next.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
    let mut key = HKEY::default();
    let status = unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, w!("Environment"), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, None, &mut key, None) };
    if status.0 != 0 { return Err(format!("the user environment could not be opened ({})", status.0)); }
    let status = unsafe {
        let status = RegSetValueExW(key, w!("Path"), None, kind, Some(&data));
        let _ = RegCloseKey(key);
        status
    };
    if status.0 != 0 { return Err(format!("the user PATH could not be written ({})", status.0)); }
    unsafe {
        SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, WPARAM(0), LPARAM(w!("Environment").as_ptr() as isize), SMTO_ABORTIFHUNG, 5000, None);
    }
    Ok(format!("{dir} {} the user PATH", if present { "was added to the end of" } else { "was removed from" }))
}

#[cfg(feature = "desktop")]
pub(crate) mod desktop_commands {
    #[tauri::command]
    pub async fn prepare_command_line(app: tauri::AppHandle) -> Option<String> {
        #[cfg(target_os = "macos")]
        return tauri::async_runtime::spawn_blocking(move || {
            match super::macos::ensure_on_shell_path(&app) {
                Ok(()) => None,
                Err((shell_name, reason)) => {
                    eprintln!("Desktop command setup: {reason}");
                    Some(shell_name)
                }
            }
        }).await.unwrap_or_default();
        #[cfg(not(target_os = "macos"))]
        {
            let _ = app;
            // Everything in Cotal works without the command, so the reason only goes to the log.
            #[cfg(windows)]
            if let Ok(Err(reason)) = tauri::async_runtime::spawn_blocking(super::ensure_on_user_path).await { eprintln!("Desktop command setup: {reason}"); }
            None
        }
    }

    #[tauri::command]
    pub fn take_command_line_note(app: tauri::AppHandle) -> bool {
        use tauri::Manager;
        app.path().app_config_dir().ok().is_some_and(|config| {
            super::record_note_once(&config).unwrap_or_else(|error| {
                eprintln!("Desktop command note: {error}");
                false
            })
        })
    }
}

#[cfg(any(test, feature = "desktop"))]
fn record_note_once(config: &Path) -> std::io::Result<bool> {
    use std::{fs, io};
    fs::create_dir_all(config)?;
    match fs::OpenOptions::new().write(true).create_new(true).open(config.join("command-line-note-shown")) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("cotal-command-line-{}-{:?}", std::process::id(), std::thread::current().id()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    fn expand(value: &str) -> String { value.replace("%LOCALAPPDATA%", r"C:\Users\Ada\AppData\Local") }
    const DIR: &str = r"C:\Users\Ada\AppData\Local\Cotal\bin";

    #[test]
    fn windows_path_appends_once_after_every_existing_entry() {
        assert_eq!(windows_path_with(r"%USERPROFILE%\npm;C:\tools", DIR, &expand).as_deref(), Some(r"%USERPROFILE%\npm;C:\tools;C:\Users\Ada\AppData\Local\Cotal\bin"));
        assert_eq!(windows_path_with(r"C:\tools;", DIR, &expand).as_deref(), Some(r"C:\tools;C:\Users\Ada\AppData\Local\Cotal\bin;"));
        assert_eq!(windows_path_with("", DIR, &expand).as_deref(), Some(DIR));
        for present in [r"C:\tools;c:\users\ada\appdata\local\cotal\BIN\", r"%LOCALAPPDATA%\Cotal\bin;C:\tools", DIR] {
            assert_eq!(windows_path_with(present, DIR, &expand), None, "{present}");
        }
    }

    #[test]
    fn windows_path_removes_only_this_installation() {
        assert_eq!(windows_path_without(r"%USERPROFILE%\npm;C:\Users\Ada\AppData\Local\Cotal\bin;C:\tools", DIR, &expand).as_deref(), Some(r"%USERPROFILE%\npm;C:\tools"));
        assert_eq!(windows_path_without(r"C:\tools;%LOCALAPPDATA%\Cotal\bin\", DIR, &expand).as_deref(), Some(r"C:\tools"));
        assert_eq!(windows_path_without(DIR, DIR, &expand).as_deref(), Some(""));
        assert_eq!(windows_path_without(r"C:\Program Files\Cotal\bin;C:\tools", DIR, &expand), None);
    }

    #[test]
    fn windows_path_uninstall_gives_back_the_value_exactly() {
        // Windows writes its default user PATH with a trailing semicolon.
        for path in [r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps;", r"C:\tools", r"C:\tools;;C:\bin;;", ";", ""] {
            let installed = windows_path_with(path, DIR, &expand).unwrap();
            assert_eq!(windows_path_without(&installed, DIR, &expand).as_deref(), Some(path), "{path}");
        }
    }

    #[test]
    fn an_account_gets_the_command_once_for_each_installation_folder() {
        let home = Scratch::new();
        let record = home.0.join("app-config").join("command-line.json");
        let protected = [r"C:\Program Files".to_string(), r"C:\Program Files (x86)".to_string()];
        let (first, second) = (r"C:\Program Files\Cotal\bin", r"c:\program files (x86)\Work\Cotal\bin");
        let adds = std::cell::Cell::new(0);
        let add = || { adds.set(adds.get() + 1); Ok("was added".to_string()) };
        assert_eq!(add_once(&record, first, &protected, || Err("the user PATH could not be written (5)".into())), Err("the user PATH could not be written (5)".into()));
        assert!(!record.exists(), "a failed try is made again");
        add_once(&record, first, &protected, add).unwrap();
        // The person may have taken the entry off since, and then it stays off.
        add_once(&record, &first.to_uppercase(), &protected, add).unwrap();
        assert_eq!(adds.get(), 1);
        add_once(&record, second, &protected, add).unwrap();
        add_once(&record, second, &protected, add).unwrap();
        assert_eq!(adds.get(), 2);
        std::fs::write(&record, "{").unwrap();
        add_once(&record, second, &protected, add).unwrap();
        assert_eq!(adds.get(), 3, "a damaged record is written again");
    }

    #[test]
    fn a_folder_that_others_may_change_is_never_added() {
        let home = Scratch::new();
        let record = home.0.join("app-config").join("command-line.json");
        let protected = [r"C:\Program Files".to_string(), String::new()];
        for dir in [DIR, r"D:\Cotal\bin", r"C:\Program Files Other\Cotal\bin", r"C:\Program Files", r"D:\Program Files\Cotal\bin",
            r"C:\Program Files\..\Users\Ada\Cotal\bin", r"\\server\C:\Program Files\Cotal\bin"] {
            assert!(add_once(&record, dir, &protected, || panic!("{dir} was added")).unwrap_err().contains("is not in Program Files"), "{dir}");
        }
        // Where Windows names no such folder, nothing is added.
        assert!(add_once(&record, r"C:\Program Files\Cotal\bin", &[], || panic!("added")).is_err());
        assert!(!record.parent().unwrap().exists(), "and nothing is recorded");
    }

    #[test]
    fn shell_startup_files_follow_the_login_shell() {
        let home = PathBuf::from("/Users/ada");
        let none = |_: &Path| false;
        assert_eq!(shell_startup_files("/bin/zsh", &home, None, &none).unwrap(), vec![home.join(".zshrc")]);
        assert_eq!(shell_startup_files("/bin/bash", &home, None, &none).unwrap(), vec![home.join(".profile"), home.join(".bashrc")]);
        let login = home.join(".bash_login");
        assert_eq!(shell_startup_files("/opt/homebrew/bin/bash", &home, None, &|file| file == login).unwrap(), vec![login.clone(), home.join(".bashrc")]);
        assert_eq!(shell_startup_files("/opt/homebrew/bin/fish", &home, None, &none).unwrap(), vec![home.join(".config/fish/conf.d/cotal-app.fish")]);
        for shell in ["/bin/tcsh", ""] {
            assert!(shell_startup_files(shell, &home, None, &none).unwrap_err().contains("could not put its cotal command on PATH"), "{shell}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn zsh_uses_zdotdir() {
        let home = Path::new("/Users/ada");
        let config = home.join("zsh config");
        assert_eq!(shell_startup_files("/bin/zsh", home, Some(&config), &|_| false).unwrap(), vec![config.join(".zshrc")]);
    }

    #[test]
    fn the_note_uses_the_login_shell_name_without_the_path() {
        assert_eq!(macos::shell_name("/run/current-system/sw/bin/nu"), "nu");
        assert_eq!(macos::shell_name("/bin/tcsh"), "tcsh");
        assert_eq!(macos::shell_name(""), "unknown");
    }

    #[test]
    #[cfg(unix)]
    fn fish_uses_xdg_config_home() {
        let home = Path::new("/Users/ada");
        let config = home.join("xdg config");
        assert_eq!(shell_startup_files("/opt/homebrew/bin/fish", home, Some(&config), &|_| false).unwrap(), vec![config.join("fish/conf.d/cotal-app.fish")]);
    }

    #[test]
    #[cfg(unix)]
    fn nix_darwin_nushell_has_an_app_owned_path_file() {
        let home = Path::new("/Users/ada");
        let shell = "/run/current-system/sw/bin/nu";
        let data = home.join("Library/Application Support/nushell");
        let vendor = data.join("vendor/autoload");
        let probe = serde_json::json!({ "data": data, "vendor": ["/usr/share/nushell/vendor/autoload", vendor] });
        assert_eq!(macos::path_files(shell, home, None, None, || Ok(probe.to_string())), Ok(vec![vendor.join("cotal-app.nu")]));
    }

    #[test]
    #[cfg(unix)]
    fn nushell_uses_the_reported_vendor_path_when_xdg_data_home_is_a_symlink() {
        let home = Path::new("/Users/ada");
        let xdg_data = home.join(".local/share");
        let vendor = xdg_data.join("nushell/vendor/autoload");
        let probe = || Ok(serde_json::json!({"data": "/Users/ada/data/nushell", "vendor": [vendor]}).to_string());
        assert_eq!(macos::path_files("/run/current-system/sw/bin/nu", home, None, Some(&xdg_data), probe), Ok(vec![vendor.join("cotal-app.nu")]));
    }

    #[test]
    fn nushell_uses_vendor_data_with_a_read_only_config_directory() {
        use std::fs;
        let home = Scratch::new();
        let config = home.0.join(".config/nushell");
        let file = config.join("config.nu");
        fs::create_dir_all(&config).unwrap();
        fs::write(&file, "# managed by Home Manager\n").unwrap();
        let writable = fs::metadata(&config).unwrap().permissions();
        let mut read_only = writable.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&config, read_only).unwrap();
        let data = home.0.join("Library/Application Support/nushell");
        let vendor = data.join("vendor/autoload");
        let probe = || Ok(serde_json::json!({"data": data, "vendor": [vendor], "user": [config.join("autoload")]}).to_string());
        let dir = r#"/Applications/My "Apps"\Cotal.app/Contents/Resources/bin"#;
        let files = macos::path_files("/run/current-system/sw/bin/nu", &home.0, None, None, probe).unwrap();
        let installed = macos::add_to_path("/run/current-system/sw/bin/nu", dir, files);
        fs::set_permissions(&config, writable).unwrap();
        installed.unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "# managed by Home Manager\n");
        assert_eq!(fs::read_dir(config).unwrap().count(), 1);
        let dropin = fs::read_to_string(vendor.join("cotal-app.nu")).unwrap();
        assert!(dropin.contains(r#"let bin = "/Applications/My \"Apps\"\\Cotal.app/Contents/Resources/bin""#));
        assert!(dropin.contains("if $bin not-in $paths { $env.PATH = ($paths | append $bin) }"));
    }

    #[test]
    fn nushell_without_a_per_user_vendor_directory_cannot_be_served() {
        let home = Scratch::new();
        for reply in ["{}", r#"{"vendor":["/usr/share/nushell/vendor/autoload"]}"#] {
            assert!(macos::path_files("/run/current-system/sw/bin/nu", &home.0, None, None, || Ok(reply.into())).is_err());
        }
        assert_eq!(std::fs::read_dir(&home.0).unwrap().count(), 0);
    }

    #[test]
    fn nushell_leaves_a_foreign_drop_in_in_place() {
        use std::fs;
        let home = Scratch::new();
        let data = home.0.join("Library/Application Support/nushell");
        let vendor = data.join("vendor/autoload");
        let older_vendor = home.0.join(".local/share/nushell/vendor/autoload");
        fs::create_dir_all(&vendor).unwrap();
        let file = vendor.join("cotal-app.nu");
        fs::write(&file, "# someone else's file\n").unwrap();
        let probe = || Ok(serde_json::json!({"data": data, "vendor": [older_vendor, vendor]}).to_string());
        let files = macos::path_files("/run/current-system/sw/bin/nu", &home.0, None, None, probe).unwrap();
        macos::add_to_path("/run/current-system/sw/bin/nu", "/Applications/Cotal.app/Contents/Resources/bin", files).unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "# someone else's file\n");
        assert!(older_vendor.join("cotal-app.nu").is_file());
    }

    #[test]
    fn command_line_note_is_recorded_once_across_launches() {
        let home = Scratch::new();
        let config = home.0.join("app-config");
        assert!(record_note_once(&config).unwrap());
        assert!(!record_note_once(&config).unwrap());
    }

    #[test]
    fn a_legacy_path_record_does_not_skip_nushell_after_a_shell_change() {
        let home = Scratch::new();
        let record = home.0.join("command-line.json");
        let bin = "/Applications/Cotal.app/Contents/Resources/bin";
        std::fs::write(&record, serde_json::json!({"bin": bin}).to_string()).unwrap();
        let skip = || panic!("the recorded install must not be written again");
        macos::install_once(&record, "/bin/zsh", None, bin, skip).unwrap();
        assert!(macos::install_once(&record, "/bin/tcsh", None, bin, || Err("unsupported".into())).is_err());
        let mut installs = 0;
        macos::install_once(&record, "/run/current-system/sw/bin/nu", None, bin, || { installs += 1; Ok(()) }).unwrap();
        assert_eq!(installs, 1);
        macos::install_once(&record, "/run/current-system/sw/bin/nu", None, bin, skip).unwrap();
        macos::install_once(&record, "/bin/zsh", None, bin, skip).unwrap();
    }

    #[test]
    fn a_legacy_record_does_not_skip_an_overridden_config_directory() {
        let home = Scratch::new();
        let record = home.0.join("command-line.json");
        let config = home.0.join("dotfiles");
        let bin = "/Applications/Cotal.app/Contents/Resources/bin";
        std::fs::write(&record, serde_json::json!({"bin": bin}).to_string()).unwrap();
        for shell in ["/bin/zsh", "/opt/homebrew/bin/fish"] {
            let files = shell_startup_files(shell, &home.0, Some(&config), &Path::exists).unwrap();
            let file = files[0].clone();
            macos::install_once(&record, shell, Some(&config), bin, || macos::add_to_path(shell, bin, files)).unwrap();
            assert!(std::fs::read_to_string(&file).unwrap().contains(bin));
            std::fs::remove_file(&file).unwrap();
            macos::install_once(&record, shell, Some(&config), bin, || panic!("a deleted entry stays deleted")).unwrap();
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn zsh_reads_zdotdir_from_zshenv() {
        let home = Scratch::new();
        let config = home.0.join("zsh config");
        std::fs::write(home.0.join(".zshenv"), "ZDOTDIR=\"$HOME/zsh config\"\n").unwrap();
        assert_eq!(macos::zsh_config_home("/bin/zsh", &home.0).unwrap(), config);
    }

    #[test]
    fn shell_path_line_appends_the_quoted_folder() {
        assert_eq!(shell_path_line("/bin/zsh", "/Applications/Cotal.app/Contents/Resources/bin"), r#"export PATH="$PATH:/Applications/Cotal.app/Contents/Resources/bin""#);
        assert_eq!(shell_path_line("/bin/bash", r#"/Users/ada/My "$Apps`\Cotal.app/Contents/Resources/bin"#), r#"export PATH="$PATH:/Users/ada/My \"\$Apps\`\\Cotal.app/Contents/Resources/bin""#);
        assert_eq!(shell_path_line("/usr/local/bin/fish", "/Users/ada/Ada's Apps/Cotal.app/Contents/Resources/bin"), r"fish_add_path --path --append '/Users/ada/Ada\'s Apps/Cotal.app/Contents/Resources/bin'");
    }
}
