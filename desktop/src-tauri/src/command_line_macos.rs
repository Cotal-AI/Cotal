use super::{shell_path_line, shell_startup_files};
use std::{fs, io::{self, Write}, path::{Path, PathBuf}};

const PATH_FILE_COMMENT: &str = "# Added by the Cotal app: its cotal command, after any other cotal on PATH";

fn is_nushell(shell: &str) -> bool {
    Path::new(shell).file_name().is_some_and(|name| name == "nu")
}

pub(super) fn path_files(shell: &str, home: &Path, config_home: Option<&Path>, xdg_data: Option<&Path>, probe: impl FnOnce() -> Result<String, String>) -> Result<Vec<PathBuf>, String> {
    if !is_nushell(shell) {
        return shell_startup_files(shell, home, config_home, &Path::exists);
    }
    let paths: serde_json::Value = serde_json::from_str(&probe()?).map_err(|error| error.to_string())?;
    let vendor = paths["vendor"].as_array().ok_or("Nushell has no vendor autoload directories")?;
    let data = paths["data"].as_str().map(|dir| Path::new(dir).join("vendor/autoload"));
    let xdg_data = xdg_data.filter(|root| root.is_absolute()).map(|root| root.join("nushell/vendor/autoload"));
    // Through 0.101 on macOS, Nu could report both the native data directory and ~/.local/share.
    let standard = [home.join("Library/Application Support/nushell/vendor/autoload"), home.join(".local/share/nushell/vendor/autoload")];
    let mut candidates = Vec::new();
    for dir in vendor.iter().rev().filter_map(|dir| dir.as_str()).map(Path::new) {
        let is_data = data.as_deref() == Some(dir) || xdg_data.as_deref() == Some(dir);
        if dir.is_absolute() && (is_data || standard.iter().any(|path| path == dir)) {
            candidates.push(dir.join("cotal-app.nu"));
        }
    }
    if candidates.is_empty() { return Err("Nushell has no per-user vendor autoload directory".into()); }
    Ok(candidates)
}

fn nu_path_script(dir: &str) -> String {
    let mut quoted = String::new();
    for c in dir.chars() {
        if c.is_control() {
            use std::fmt::Write as _;
            write!(quoted, "\\u{{{:x}}}", c as u32).unwrap();
        } else {
            if matches!(c, '\\' | '"') { quoted.push('\\'); }
            quoted.push(c);
        }
    }
    format!("{PATH_FILE_COMMENT}\nlet bin = \"{quoted}\"\nlet paths = ($env.PATH? | default [] | split row (char esep))\nif $bin not-in $paths {{ $env.PATH = ($paths | append $bin) }}\n")
}

pub(super) fn add_to_path(shell: &str, dir: &str, files: Vec<PathBuf>) -> Result<(), String> {
    if is_nushell(shell) {
        if dir.contains(':') { return Err("The bundle path contains a PATH separator".into()); }
        let script = nu_path_script(dir);
        let mut last_error = String::new();
        for file in files {
            match write_nu_drop_in(&file, &script) {
                Ok(()) => return Ok(()),
                Err(error) => last_error = format!("{}: {error}", file.display()),
            }
        }
        return Err(last_error);
    }
    let line = shell_path_line(shell, dir);
    for file in files {
        append_path_line(&file, &line).map_err(|error| format!("{}: {error}", file.display()))?;
    }
    Ok(())
}

fn write_nu_drop_in(file: &Path, script: &str) -> io::Result<()> {
    match fs::read_to_string(file) {
        Ok(current) if current == script => return Ok(()),
        Ok(current) if current.lines().next() == Some(PATH_FILE_COMMENT) => (),
        Ok(_) => return Err(io::Error::new(io::ErrorKind::AlreadyExists, "The drop-in is not owned by Cotal")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    write_owned_file(file, script.as_bytes())
}

fn append_path_line(file: &Path, line: &str) -> io::Result<()> {
    let current = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error),
    };
    if current.lines().any(|existing| existing == line) { return Ok(()); }
    fs::create_dir_all(file.parent().unwrap())?;
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.create(true).append(true).open(file)?;
    let gap = if current.is_empty() || current.ends_with('\n') { "" } else { "\n" };
    writeln!(out, "{gap}\n{PATH_FILE_COMMENT}\n{line}")
}

fn write_owned_file(file: &Path, content: &[u8]) -> io::Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    fs::create_dir_all(file.parent().unwrap())?;
    let temporary = file.with_extension(format!("new-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let mut out = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
    let result = out.write_all(content).and_then(|_| fs::rename(&temporary, file));
    if result.is_err() { let _ = fs::remove_file(temporary); }
    result
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
pub(super) fn ensure_on_shell_path(app: &tauri::AppHandle) -> Result<(), (String, String)> {
    let executable = std::env::current_exe().map_err(|error| ("unknown".into(), error.to_string()))?;
    let Some(bundle) = executable.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app")) else { return Ok(()) };
    if crate::presence::temporary_bundle(bundle) { return Ok(()); }
    let shell = login_shell().map_err(|error| ("unknown".into(), error))?;
    configure_shell_path(app, bundle, &shell).map_err(|error| (shell_name(&shell).to_owned(), error))
}

#[cfg(any(test, all(target_os = "macos", feature = "desktop")))]
pub(super) fn shell_name(shell: &str) -> &str {
    const UNKNOWN_SHELL_NAME: &str = "unknown";
    Path::new(shell).file_name().and_then(|name| name.to_str()).unwrap_or(UNKNOWN_SHELL_NAME)
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn configure_shell_path(app: &tauri::AppHandle, bundle: &Path, shell: &str) -> Result<(), String> {
    use tauri::Manager;
    let bin = bundle.join("Contents/Resources/bin");
    if !bin.join("cotal").is_file() { return Err("The bundled cotal command is missing".into()); }
    let dir = bin.to_str().ok_or("The bundle path is not valid Unicode")?;
    let record = app.path().app_config_dir().map_err(|error| error.to_string())?.join("command-line.json");
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let config_home = shell_config_home(shell, &home)?;
    install_once(&record, shell, config_home.as_deref(), dir, || {
        let xdg_data = std::env::var_os("XDG_DATA_HOME");
        let files = path_files(shell, &home, config_home.as_deref(), xdg_data.as_deref().map(Path::new), || probe_nushell(shell, &home))?;
        add_to_path(shell, dir, files)
    })
}

pub(super) fn install_once(record: &Path, shell: &str, config_home: Option<&Path>, dir: &str, install: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let mut installed = fs::read(record).ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes).ok())
        .unwrap_or_default();
    // A legacy bin record applies only to the shells known when it was written.
    let name = Path::new(shell).file_name().and_then(|name| name.to_str());
    let key = match (name, config_home) {
        (Some("nu"), _) => "nushellBin".to_owned(),
        (Some(name @ ("zsh" | "fish")), Some(config)) => {
            let config = config.to_str().ok_or("The shell's configuration directory is not valid Unicode")?;
            format!("{name}:{config}")
        }
        (Some("zsh" | "bash" | "fish"), _) => "bin".to_owned(),
        _ => return install(),
    };
    if installed.get(&key).and_then(|value| value.as_str()) == Some(dir) { return Ok(()); }
    install()?;
    installed.insert(key, dir.into());
    write_owned_file(record, serde_json::Value::Object(installed).to_string().as_bytes()).map_err(|error| error.to_string())
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn shell_config_home(shell: &str, home: &Path) -> Result<Option<PathBuf>, String> {
    match Path::new(shell).file_name().and_then(|name| name.to_str()) {
        Some("zsh") => zsh_config_home(shell, home).map(|config| (config != home).then_some(config)),
        Some("fish") => Ok(std::env::var_os("XDG_CONFIG_HOME").filter(|dir| !dir.is_empty())
            .map(PathBuf::from).filter(|path| path != &home.join(".config"))),
        _ => Ok(None),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn zsh_config_home(shell: &str, home: &Path) -> Result<PathBuf, String> {
    // Login initialization can set ZDOTDIR even if Finder did not pass it to the app.
    let output = probe_shell(shell, home, &["-l", "-c", r#"builtin printf '\0%s\0' "${ZDOTDIR:-$HOME}""#])?;
    output.split('\0').nth(1).filter(|dir| !dir.is_empty()).map(PathBuf::from)
        .ok_or_else(|| "Zsh did not report its configuration directory".into())
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn login_shell() -> Result<String, String> {
    use std::{ffi::CStr, mem::MaybeUninit, ptr};
    let mut entry = MaybeUninit::uninit();
    let mut result = ptr::null_mut();
    let mut buffer = vec![0u8; 16 * 1024];
    unsafe {
        let status = libc::getpwuid_r(libc::getuid(), entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut result);
        if status != 0 || result.is_null() || (*result).pw_shell.is_null() {
            return Err("The account's login shell is unavailable".into());
        }
        Ok(CStr::from_ptr((*result).pw_shell).to_string_lossy().into_owned())
    }
}

#[cfg(all(target_os = "macos", feature = "desktop"))]
fn probe_nushell(shell: &str, home: &Path) -> Result<String, String> {
    // Read the installed shell's directories without running any user or vendor startup code.
    probe_shell(shell, home, &["--no-config-file", "--commands", "{ data: $nu.data-dir, vendor: $nu.vendor-autoload-dirs } | to json --raw"])
}

#[cfg(target_os = "macos")]
fn probe_shell(shell: &str, home: &Path, args: &[&str]) -> Result<String, String> {
    use std::{process::{Command, Stdio}, time::{Duration, Instant}};
    if !Path::new(shell).is_absolute() { return Err("The login shell path is not absolute".into()); }
    let mut child = Command::new(shell)
        .args(args)
        .env("HOME", home).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().map_err(|error| error.to_string())?;
    let Some(stdout) = child.stdout.take() else { unreachable!("Shell stdout is piped") };
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut output = String::new();
        let result = stdout.take(64 * 1024).read_to_string(&mut output).map(|_| output);
        let _ = send.send(result);
    });
    let deadline = Instant::now() + Duration::from_secs(3);
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    if !child.try_wait().ok().flatten().is_some_and(|status| status.success()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err("The login shell could not report its configuration".into());
    }
    receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|error| error.to_string())?.map_err(|error| error.to_string())
}
