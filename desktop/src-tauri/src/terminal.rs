use std::path::Path;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::process::{Command, Stdio};

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn desktop_environment(command: &mut Command) -> &mut Command {
    command.env_clear().envs(std::env::vars_os().filter(|(key, _)| ["PATH", "HOME", "USER", "LOGNAME", "LANG", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS"].iter().any(|allowed| key == *allowed)))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
}

#[cfg(target_os = "linux")]
const CHECK_DEADLINE: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(target_os = "linux")]
fn linux_terminal() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("xdg-terminal-exec"))
        .find(|file| file.metadata().is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0))
        .filter(|file| answers_in_time(file))
}

/// The terminal helper's own answer to `--print-id`. A helper that has not answered by the deadline is not a terminal.
#[cfg(target_os = "linux")]
fn answers_in_time(file: &Path) -> bool {
    let Ok(mut child) = desktop_environment(Command::new(file).arg("--print-id")).spawn() else { return false };
    let deadline = std::time::Instant::now() + CHECK_DEADLINE;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The last answer of a check that can be slow. A read gives it at once and asks again behind it, one check at a time.
/// Only the first read waits, since there is no answer yet.
#[cfg(any(target_os = "linux", test))]
struct LastAnswer { answer: std::sync::Mutex<Option<bool>>, checking: std::sync::atomic::AtomicBool }

#[cfg(any(target_os = "linux", test))]
impl LastAnswer {
    const fn new() -> Self {
        Self { answer: std::sync::Mutex::new(None), checking: std::sync::atomic::AtomicBool::new(false) }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Option<bool>> {
        self.answer.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn read(&'static self, check: fn() -> bool) -> bool {
        use std::sync::atomic::Ordering;
        let mut held = self.held();
        let Some(last) = *held else {
            let first = check();
            *held = Some(first);
            return first;
        };
        drop(held);
        if !self.checking.swap(true, Ordering::AcqRel) {
            let started = std::thread::Builder::new().spawn(move || {
                let next = check();
                *self.held() = Some(next);
                self.checking.store(false, Ordering::Release);
            });
            // With no thread to ask on, the next read tries again.
            if started.is_err() { self.checking.store(false, Ordering::Release); }
        }
        last
    }
}

pub(crate) fn available() -> bool {
    #[cfg(target_os = "linux")]
    {
        static TERMINAL: LastAnswer = LastAnswer::new();
        TERMINAL.read(|| linux_terminal().is_some())
    }
    #[cfg(not(target_os = "linux"))]
    { cfg!(target_os = "macos") }
}

fn validate(argv: &[String]) -> bool {
    let atom = |s: &str| !s.is_empty() && s.len() <= 128 && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c));
    argv.len() == 8 && argv.iter().all(|arg| !arg.chars().any(char::is_control))
        && Path::new(&argv[0]).is_absolute() && Path::new(&argv[1]).is_absolute()
        && argv[2] == "attach" && atom(&argv[3]) && !argv[3].starts_with('-')
        && argv[4] == "--on" && atom(&argv[5]) && argv[6] == "--space" && atom(&argv[7])
}

#[cfg(any(target_os = "macos", test))]
fn mac_script(argv: &[String]) -> String {
    let words = argv.iter().map(|arg| format!("'{}'", arg.replace('\'', "'\\''"))).collect::<Vec<_>>().join(" ");
    format!("#!/bin/sh\n/bin/rm -f -- \"$0\"\n/bin/rmdir -- \"${{0%/*}}\"\nexec {words}\n")
}

#[cfg(any(target_os = "macos", test))]
fn mac_args(path: &Path) -> [&std::ffi::OsStr; 1] { [path.as_os_str()] }

#[cfg(any(target_os = "linux", test))]
fn linux_args(argv: &[String]) -> Vec<&str> {
    std::iter::once("--").chain(argv.iter().map(String::as_str)).collect()
}

pub(crate) fn launch(argv: &[String]) -> Result<(), String> {
    if !validate(argv) { return Err("The background service returned an invalid terminal command.".into()); }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    return Err("No supported default terminal is available.".into());
    #[cfg(target_os = "linux")]
    let mut command = {
        let terminal = linux_terminal().ok_or("No supported default terminal is available.")?;
        let mut command = Command::new(terminal);
        command.args(linux_args(argv));
        command
    };
    #[cfg(target_os = "macos")]
    let (mut command, cleanup) = {
        use std::io::Write;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        let dir = std::env::temp_dir().join(format!("cotal-attach-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos()));
        std::fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|e| format!("Could not create the terminal command: {e}"))?;
        let path = dir.join("Attach.command");
        let cleanup = move || { let _ = std::fs::remove_dir_all(&dir); };
        if let Err(error) = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o700).open(&path).and_then(|mut file| file.write_all(mac_script(argv).as_bytes())) {
            cleanup();
            return Err(format!("Could not write the terminal command: {error}"));
        }
        let mut command = Command::new("/usr/bin/open");
        command.args(mac_args(&path));
        (command, cleanup)
    };
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let result = desktop_environment(&mut command);
        #[cfg(target_os = "linux")]
        {
            let mut child = result.spawn().map_err(|e| format!("Could not start the default terminal: {e}"))?;
            std::thread::spawn(move || { let _ = child.wait(); });
            Ok(())
        }
        #[cfg(target_os = "macos")]
        match result.status() {
            Ok(status) if status.success() => Ok(()),
            verdict => { cleanup(); Err(format!("Could not open the terminal command: {}", match verdict { Ok(status) => status.to_string(), Err(error) => error.to_string() })) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_command_requires_absolute_paths_and_a_seat_name() {
        let root = std::env::temp_dir();
        let mut argv = ["", "", "attach", "writer", "--on", "manager", "--space", "team"].map(str::to_owned);
        argv[0] = root.join("Cotal's Node").to_string_lossy().into_owned();
        argv[1] = root.join("Cotal App").join("cotal.js").to_string_lossy().into_owned();
        assert!(validate(&argv));
        let mut relative = argv.clone();
        relative[0] = "node".into();
        assert!(!validate(&relative));
        argv[3] = "--creds".into();
        assert!(!validate(&argv));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_hanging_terminal_check_does_not_hold_up_the_answer() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};
        let dir = std::env::temp_dir().join(format!("cotal-terminal-check-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("xdg-terminal-exec");
        std::fs::write(&tool, "#!/bin/sh\nsleep 20\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::var_os("PATH");
        std::env::set_var("PATH", format!("{}:/usr/bin:/bin", dir.display()));
        let started = Instant::now();
        let found = linux_terminal().is_some();
        let elapsed = started.elapsed();
        match path { Some(path) => std::env::set_var("PATH", path), None => std::env::remove_var("PATH") }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(elapsed < Duration::from_secs(5), "the check took {elapsed:?}");
        assert!(!found, "a check that does not answer is not a terminal");
    }

    #[test]
    fn a_slow_check_costs_only_the_first_read_and_runs_once_at_a_time() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
        use std::time::{Duration, Instant};
        static SLOW: LastAnswer = LastAnswer::new();
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        static FOUND: AtomicBool = AtomicBool::new(false);
        fn check() -> bool {
            CALLS.fetch_add(1, SeqCst);
            std::thread::sleep(Duration::from_millis(600));
            FOUND.load(SeqCst)
        }
        let first = Instant::now();
        assert!(!SLOW.read(check));
        assert!(first.elapsed() >= Duration::from_millis(600), "the first read has no answer to give, so it waits for one");
        FOUND.store(true, SeqCst);
        for _ in 0..5 {
            let started = Instant::now();
            assert!(!SLOW.read(check), "the last answer is given while the next check runs");
            assert!(started.elapsed() < Duration::from_millis(300), "a later read took {:?}", started.elapsed());
        }
        assert!(CALLS.load(SeqCst) <= 2, "five reads during one check start no second one");
        let deadline = Instant::now() + Duration::from_secs(10);
        while !SLOW.read(check) {
            assert!(Instant::now() < deadline, "the new answer never arrived");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn native_launch_keeps_cli_arguments_separate() {
        let argv = ["/opt/Cotal's Node", "/opt/Cotal App/cotal.js", "attach", "writer", "--on", "manager", "--space", "team"].map(str::to_owned);
        assert_eq!(linux_args(&argv), ["--", "/opt/Cotal's Node", "/opt/Cotal App/cotal.js", "attach", "writer", "--on", "manager", "--space", "team"]);
        assert_eq!(mac_args(Path::new("/tmp/a b/Attach.command")), [std::ffi::OsStr::new("/tmp/a b/Attach.command")]);
        assert!(mac_script(&argv).ends_with("exec '/opt/Cotal'\\''s Node' '/opt/Cotal App/cotal.js' 'attach' 'writer' '--on' 'manager' '--space' 'team'\n"));
    }
}
