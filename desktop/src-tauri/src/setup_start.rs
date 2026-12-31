//! Starts a downloaded Windows setup and keeps this process, and with it Cotal's window, until setup shows a window of its own. The updater library
//! ends the process as soon as setup was started, and setup needs some seconds before anything of it can be seen.
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind { Nsis, Msi }

/// Which of the two setups these bytes are, by how such a file begins.
pub fn kind(bytes: &[u8]) -> Option<Kind> {
    if bytes.starts_with(b"MZ") { Some(Kind::Nsis) }
    else if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) { Some(Kind::Msi) }
    else { None }
}

/// What setup is started with, as the updater library starts it: an update that shows its progress and asks nothing. With `reopen` it opens the app
/// again with the arguments this process had.
pub fn parameters(kind: Kind, file: &str, args: &[String], reopen: bool) -> String {
    match kind {
        Kind::Nsis if !reopen => "/P /UPDATE".into(),
        Kind::Nsis => ["/P /UPDATE /R /ARGS".into()].into_iter().chain(args.iter().map(|arg| nsis_argument(arg))).collect::<Vec<_>>().join(" "),
        Kind::Msi => {
            let install = format!("/i \"{file}\" /passive /promptrestart");
            if !reopen { return install; }
            format!("{install} AUTOLAUNCHAPP=True LAUNCHAPPARGS=\"{}\"", args.iter().map(|arg| msi_argument(arg)).collect::<Vec<_>>().join(" "))
        }
    }
}

/// Quoted as Windows programs read their arguments. A slash is quoted too, or setup takes it for an option of its own.
fn nsis_argument(arg: &str) -> String {
    let quote = arg.is_empty() || arg.contains([' ', '\t', '/']);
    let (mut out, mut backslashes) = (String::new(), 0);
    if quote { out.push('"'); }
    for letter in arg.chars() {
        if letter == '\\' { backslashes += 1; }
        else {
            if letter == '"' { out.extend(std::iter::repeat_n('\\', backslashes + 1)); }
            backslashes = 0;
        }
        out.push(letter);
    }
    if quote {
        out.extend(std::iter::repeat_n('\\', backslashes));
        out.push('"');
    }
    out
}

/// Quoted inside the quoted value of an installer property.
fn msi_argument(arg: &str) -> String {
    if arg.is_empty() { return "\"\"\"\"".into(); }
    if !arg.contains([' ', '"']) { return arg.into(); }
    let arg = arg.replace('"', "\"\"\"\"\"\"");
    match arg.split_once('=') {
        Some((name, value)) if arg.starts_with('-') => format!("{name}=\"\"{value}\"\""),
        _ => format!("\"\"{arg}\"\""),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shown { Window, Ended, Late }

/// Wait until setup has a window. A setup that ended is looked at once more, because it may have shown one between the two looks.
pub fn wait(mut window: impl FnMut() -> bool, mut ended: impl FnMut() -> bool, limit: Duration, step: Duration) -> Shown {
    let from = Instant::now();
    loop {
        let over = ended();
        if window() { return Shown::Window; }
        if over { return Shown::Ended; }
        if from.elapsed() >= limit { return Shown::Late; }
        std::thread::sleep(step);
    }
}

/// Start the setup in `bytes`, which the caller has verified, and return once it can be seen, or after half a minute. An error means that it did not
/// start or ended before it showed anything.
#[cfg(all(windows, feature = "desktop", cotal_updater))]
pub fn start(app: &str, version: &str, bytes: &[u8], reopen: bool) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    let kind = kind(bytes).ok_or_else(|| Error::new(ErrorKind::InvalidData, "the download is not a Windows setup"))?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis());
    let folder = std::env::temp_dir().join(format!("{app}-{version}-updater-{}-{stamp}", std::process::id()));
    std::fs::create_dir(&folder)?;
    let started = native::start(kind, &folder.join(format!("{app}-{version}-installer.{}", if kind == Kind::Msi { "msi" } else { "exe" })), bytes, reopen);
    if started.is_err() { let _ = std::fs::remove_dir_all(&folder); }
    started
}

#[cfg(all(windows, feature = "desktop", cotal_updater))]
mod native {
    use super::{parameters, wait, Kind, Shown};
    use std::{io::Error, path::{Path, PathBuf}, time::Duration};
    use windows::core::{w, BOOL, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{GetProcessId, WaitForSingleObject};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, EnumWindows, GetWindowThreadProcessId, IsWindowVisible, SW_SHOW};

    pub fn start(kind: Kind, file: &Path, bytes: &[u8], reopen: bool) -> std::io::Result<()> {
        std::fs::write(file, bytes)?;
        let program = match kind {
            Kind::Nsis => file.to_path_buf(),
            Kind::Msi => std::env::var_os("SYSTEMROOT").map_or_else(|| PathBuf::from("msiexec.exe"), |root| PathBuf::from(root).join("System32\\msiexec.exe")),
        };
        let args: Vec<String> = std::env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
        let (program, parameters) = (HSTRING::from(program.as_path()), HSTRING::from(parameters(kind, &file.to_string_lossy(), &args, reopen)));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            lpVerb: w!("open"),
            lpFile: PCWSTR(program.as_ptr()),
            lpParameters: PCWSTR(parameters.as_ptr()),
            nShow: SW_SHOW.0,
            ..Default::default()
        };
        unsafe { ShellExecuteExW(&mut info) }.map_err(|error| refused(error.code().0 as u32))?;
        // Windows may start a program without telling which process it is. Then nothing can be waited for.
        if info.hProcess.is_invalid() { return Ok(()); }
        let process = info.hProcess;
        let pid = unsafe { GetProcessId(process) };
        // Only the program in front may hand that place on.
        unsafe { let _ = AllowSetForegroundWindow(pid); }
        let shown = wait(|| visible(pid), || unsafe { WaitForSingleObject(process, 0) } == WAIT_OBJECT_0, Duration::from_secs(30), Duration::from_millis(50));
        unsafe { let _ = CloseHandle(process); }
        if shown == Shown::Ended { Err(Error::other("setup ended before it showed a window")) } else { Ok(()) }
    }

    /// The plain Windows error in the shell's answer. A person who says no to its question refuses the permission.
    fn refused(code: u32) -> Error {
        let plain = if code & 0xFFFF_0000 == 0x8007_0000 { code & 0xFFFF } else { code };
        Error::from_raw_os_error(if plain == 1223 { 5 } else { plain as i32 })
    }

    fn visible(pid: u32) -> bool {
        struct Look { pid: u32, found: bool }
        unsafe extern "system" fn each(window: HWND, look: LPARAM) -> BOOL {
            let look = unsafe { &mut *(look.0 as *mut Look) };
            let mut owner = 0;
            unsafe { GetWindowThreadProcessId(window, Some(&mut owner)); }
            look.found = owner == look.pid && unsafe { IsWindowVisible(window) }.as_bool();
            BOOL::from(!look.found)
        }
        let mut look = Look { pid, found: false };
        // Ending the walk at the window that was looked for is reported as an error.
        unsafe { let _ = EnumWindows(Some(each), LPARAM(&mut look as *mut Look as isize)); }
        look.found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(args: &[&str]) -> Vec<String> { args.iter().map(|arg| arg.to_string()).collect() }

    #[test]
    fn a_setup_is_told_by_how_its_file_begins() {
        assert_eq!(kind(b"MZ\x90\0"), Some(Kind::Nsis));
        assert_eq!(kind(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0]), Some(Kind::Msi));
        for other in [&b""[..], b"M", b"PK\x03\x04", &[0xD0, 0xCF, 0x11, 0xE0]] { assert_eq!(kind(other), None); }
    }

    #[test]
    fn setup_gets_what_the_updater_library_gives_it() {
        let file = "C:\\Temp\\Cotal setup.msi";
        assert_eq!(parameters(Kind::Nsis, file, &[], true), "/P /UPDATE /R /ARGS");
        assert_eq!(parameters(Kind::Nsis, file, &list(&["--background"]), true), "/P /UPDATE /R /ARGS --background");
        assert_eq!(parameters(Kind::Nsis, file, &list(&["--background"]), false), "/P /UPDATE");
        assert_eq!(parameters(Kind::Msi, file, &[], false), "/i \"C:\\Temp\\Cotal setup.msi\" /passive /promptrestart");
        assert_eq!(parameters(Kind::Msi, file, &list(&["--background"]), true),
            "/i \"C:\\Temp\\Cotal setup.msi\" /passive /promptrestart AUTOLAUNCHAPP=True LAUNCHAPPARGS=\"--background\"");
    }

    #[test]
    fn an_argument_reaches_the_reopened_app_whole() {
        for (arg, nsis) in [("cotal://open?a=b", "\"cotal://open?a=b\""), ("", "\"\""), ("two words", "\"two words\""), ("a\\b", "a\\b"), ("end \\", "\"end \\\\\""), ("a\"b", "a\\\"b"), ("a\\\"b", "a\\\\\\\"b")] {
            assert_eq!(nsis_argument(arg), nsis, "{arg}");
        }
        for (arg, msi) in [("cotal://open?a=b", "cotal://open?a=b"), ("", "\"\"\"\""), ("two words", "\"\"two words\"\""), ("--name=two words", "--name=\"\"two words\"\""), ("a\"b", "\"\"a\"\"\"\"\"\"b\"\"")] {
            assert_eq!(msi_argument(arg), msi, "{arg}");
        }
    }

    #[test]
    fn the_wait_ends_with_the_window_with_setup_or_with_its_limit() {
        let step = Duration::from_millis(1);
        let mut looks = 0;
        assert_eq!(wait(|| { looks += 1; looks == 3 }, || false, Duration::from_secs(60), step), Shown::Window);
        assert_eq!(looks, 3);
        assert_eq!(wait(|| false, || true, Duration::from_secs(60), step), Shown::Ended);
        // It showed its window and ended before anybody looked again.
        assert_eq!(wait(|| true, || true, Duration::from_secs(60), step), Shown::Window);
        assert_eq!(wait(|| false, || false, Duration::from_millis(5), step), Shown::Late);
    }
}
