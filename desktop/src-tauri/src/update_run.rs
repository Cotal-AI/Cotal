use serde::{Deserialize, Serialize};
use std::{fs, io::{Read, Write}, path::Path, sync::atomic::{AtomicU64, Ordering}, time::{SystemTime, UNIX_EPOCH}};

pub const FILE: &str = "desktop-update-run.json";

/// The record of one app update, shared by every caller: the Update button, `cotal update --self` and a second press of either.
/// The process that created it owns it and is the only writer. Phases: starting, downloading, installing, handed-off
/// (Windows: the installer took over), installed, current, failed. The last four are terminal.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Run {
    pub schema: u8,
    pub id: String,
    pub pid: u32,
    pub start: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
}

pub enum Begin {
    Started(Run),
    Joined,
}

pub fn is_terminal(phase: &str) -> bool {
    matches!(phase, "installed" | "current" | "failed" | "handed-off")
}

fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("{}-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// The same token `recoveryProcessStartToken` reads in the CLI, so either side can tell that a pid was reused.
#[cfg(target_os = "linux")]
pub fn process_start(pid: u32) -> Option<String> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after = stat.rfind(") ")?;
    stat[after + 2..].split_whitespace().nth(19).map(str::to_string)
}

#[cfg(target_os = "macos")]
pub fn process_start(pid: u32) -> Option<String> {
    let output = std::process::Command::new("ps").args(["-o", "lstart=", "-p", &pid.to_string()]).output().ok()?;
    let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

#[cfg(all(windows, feature = "desktop"))]
pub fn process_start(pid: u32) -> Option<String> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let read = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        read.ok()?;
        if exited.dwHighDateTime != 0 || exited.dwLowDateTime != 0 { return None; }
        Some(((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop"))))]
pub fn process_start(_pid: u32) -> Option<String> { None }

pub fn alive(run: &Run) -> bool {
    process_start(run.pid).as_deref() == Some(run.start.as_str())
}

pub fn read(path: &Path) -> Result<Option<Run>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() > 8192 { return Err("The desktop update record is too large.".into()); }
    let run: Run = serde_json::from_slice(&bytes).map_err(|_| "The desktop update record is invalid.")?;
    if run.schema != 1 { return Err("The desktop update record is unsupported.".into()); }
    Ok(Some(run))
}

fn stage(path: &Path, run: &Run) -> std::io::Result<std::path::PathBuf> {
    if let Some(directory) = path.parent() { fs::create_dir_all(directory)?; }
    let temporary = path.with_extension(format!("{}.new", unique()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temporary)?;
    file.write_all(&serde_json::to_vec(run).map_err(std::io::Error::other)?)?;
    file.sync_all()?;
    Ok(temporary)
}

/// Publishes a complete record only if none exists: a hard link fails when the name is taken, and no reader sees a partial file.
fn create(path: &Path, run: &Run) -> std::io::Result<()> {
    let temporary = stage(path, run)?;
    let linked = fs::hard_link(&temporary, path);
    let _ = fs::remove_file(&temporary);
    linked
}

/// Rewrites the record. Only the process that created it calls this.
pub fn write(path: &Path, run: &Run) -> Result<(), String> {
    let temporary = stage(path, run).map_err(|error| error.to_string())?;
    fs::rename(temporary, path).map_err(|error| error.to_string())
}

/// Starts this process's update, or joins the live one. A finished record is moved aside. A record whose owner is gone before a
/// terminal phase is never taken over: it is an unconfirmed outcome that the next `cotal update --self` reports and sets aside.
pub fn begin(path: &Path, pid: u32, start: String) -> Result<Begin, String> {
    for _ in 0..3 {
        let run = Run { schema: 1, id: unique(), pid, start: start.clone(), phase: "starting".into(), target: None, reason: None, code: None };
        match create(path, &run) {
            Ok(()) => return Ok(Begin::Started(run)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.to_string()),
        }
        match read(path)? {
            None => {}
            Some(held) if is_terminal(&held.phase) => { let _ = fs::rename(path, path.with_extension("previous")); }
            Some(held) if alive(&held) => return Ok(Begin::Joined),
            Some(_) => return Err("An earlier update stopped before it finished. Run `cotal update --self` to see its result.".into()),
        }
    }
    Err("The desktop update record kept changing.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("cotal-update-run-{}", unique()));
        fs::create_dir_all(&root).unwrap();
        root.join(FILE)
    }
    fn own() -> (u32, String) {
        (std::process::id(), process_start(std::process::id()).unwrap_or_else(|| "unavailable".into()))
    }
    fn held(path: &Path) -> Run { read(path).unwrap().unwrap() }

    #[test]
    fn the_first_caller_starts_and_the_record_is_complete() {
        let path = scratch();
        let (pid, start) = own();
        let Begin::Started(run) = begin(&path, pid, start.clone()).unwrap() else { panic!("started") };
        assert_eq!(held(&path), run);
        assert_eq!((run.phase.as_str(), run.pid, run.start.as_str()), ("starting", pid, start.as_str()));
    }

    #[test]
    #[cfg(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop")))]
    fn a_second_caller_joins_a_live_owner_and_changes_nothing() {
        let path = scratch();
        let (pid, start) = own();
        let Begin::Started(first) = begin(&path, pid, start.clone()).unwrap() else { panic!("started") };
        assert!(matches!(begin(&path, pid, start).unwrap(), Begin::Joined));
        assert_eq!(held(&path), first);
    }

    #[test]
    fn an_owner_that_is_gone_before_a_terminal_phase_is_never_taken_over() {
        let path = scratch();
        let gone = Run { schema: 1, id: "old".into(), pid: u32::MAX - 1, start: "never".into(), phase: "downloading".into(), target: Some("9.9.9".into()), reason: None, code: None };
        write(&path, &gone).unwrap();
        let (pid, start) = own();
        assert!(begin(&path, pid, start).is_err());
        assert_eq!(held(&path), gone);
    }

    #[test]
    fn a_finished_record_is_moved_aside_by_the_next_update() {
        let path = scratch();
        for phase in ["installed", "current", "failed", "handed-off"] {
            let done = Run { schema: 1, id: format!("old-{phase}"), pid: u32::MAX - 1, start: "never".into(), phase: phase.into(), target: None, reason: None, code: None };
            write(&path, &done).unwrap();
            let (pid, start) = own();
            let Begin::Started(run) = begin(&path, pid, start).unwrap() else { panic!("started") };
            assert_ne!(run.id, done.id);
            assert_eq!(held(&path).phase, "starting");
            fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn a_damaged_record_is_refused_and_left_alone() {
        let path = scratch();
        fs::write(&path, b"{ not json").unwrap();
        let (pid, start) = own();
        assert!(begin(&path, pid, start).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{ not json");
    }

    #[test]
    fn the_file_carries_exactly_the_fields_the_cli_reads() {
        let run = Run { schema: 1, id: "a".into(), pid: 7, start: "s".into(), phase: "failed".into(), target: Some("1.2.3".into()), reason: Some("why".into()), code: Some(20) };
        assert_eq!(serde_json::to_value(&run).unwrap(), serde_json::json!({"schema":1,"id":"a","pid":7,"start":"s","phase":"failed","target":"1.2.3","reason":"why","code":20}));
        assert!(is_terminal("handed-off") && !is_terminal("installing"));
    }
}
