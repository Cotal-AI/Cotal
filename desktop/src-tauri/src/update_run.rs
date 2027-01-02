use serde::{Deserialize, Serialize};
use std::{fs, io::{Read, Write}, path::Path, sync::atomic::{AtomicU64, Ordering}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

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
pub fn process_start(pid: u32) -> Option<String> { seen(pid).ok().flatten() }

/// The start token of the process that has this number, or None where no process has it. An error where the system doesn't tell.
#[cfg(target_os = "linux")]
fn seen(pid: u32) -> Result<Option<String>, ()> {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat.rfind(") ").and_then(|after| stat[after + 2..].split_whitespace().nth(19)).map(|start| Some(start.to_string())).ok_or(()),
        // A process that ends between the open and the read answers ESRCH.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(3) => Ok(None),
        Err(_) => Err(()),
    }
}

#[cfg(target_os = "macos")]
fn seen(pid: u32) -> Result<Option<String>, ()> {
    // `ps` refuses a number that no process can have, so it is not asked for one.
    if i32::try_from(pid).is_err() { return Ok(None); }
    let output = std::process::Command::new("ps").args(["-o", "lstart=", "-p", &pid.to_string()]).output().map_err(|_| ())?;
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).map(|text| text.trim().to_string()).map_err(|_| ());
    let (start, trouble) = (text(output.stdout)?, text(output.stderr)?);
    match output.status.code() {
        Some(0) if !start.is_empty() => Ok(Some(start)),
        // `ps` ends with 1 and says nothing where no process has the number. Anything else is a `ps` that didn't tell.
        Some(1) if start.is_empty() && trouble.is_empty() => Ok(None),
        _ => Err(()),
    }
}

#[cfg(all(windows, feature = "desktop"))]
fn seen(pid: u32) -> Result<Option<String>, ()> {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, FILETIME};
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let process = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(process) => process,
            // Windows answers this for a number that no process has.
            Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Ok(None),
            Err(_) => return Err(()),
        };
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let read = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        read.map_err(|_| ())?;
        if exited.dwHighDateTime != 0 || exited.dwLowDateTime != 0 { return Ok(None); }
        Ok(Some(((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)).to_string()))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop"))))]
fn seen(_pid: u32) -> Result<Option<String>, ()> { Err(()) }

pub fn alive(run: &Run) -> bool {
    process_start(run.pid).as_deref() == Some(run.start.as_str())
}

fn saved(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    Ok(Some(bytes))
}

fn parse(bytes: &[u8]) -> Result<Run, String> {
    if bytes.len() > 8192 { return Err("The desktop update record is too large.".into()); }
    let run: Run = serde_json::from_slice(bytes).map_err(|_| "The desktop update record is invalid.")?;
    if run.schema != 1 { return Err("The desktop update record is unsupported.".into()); }
    Ok(run)
}

pub fn read(path: &Path) -> Result<Option<Run>, String> {
    saved(path)?.map(|bytes| parse(&bytes)).transpose()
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

/// Windows refuses to rename a file while another program has it open, as a virus scanner does for a moment with a new file.
fn rename(from: &Path, to: &Path) -> std::io::Result<()> { patiently(|| fs::rename(from, to)) }

/// The names under which old records are kept, so there are never more of them. Nothing reads them as an update.
const KEPT: [&str; 5] = ["previous", "previous-2", "previous-3", "previous-4", "previous-5"];

/// Keeps a record that was judged to be over under another name, in place of the one kept there before. Windows refuses that while the
/// older one is open, and Windows itself can have it open for a long time. The next name is taken then, so what is left of an earlier
/// update doesn't stop this one.
fn set_aside(path: &Path) -> std::io::Result<()> {
    patiently(|| {
        let mut moved = Ok(());
        for name in KEPT {
            moved = fs::rename(path, path.with_extension(name));
            if moved.is_ok() { break; }
        }
        moved
    })
}

fn patiently(act: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    let limit = Instant::now() + Duration::from_secs(3);
    loop {
        match act() {
            Err(error) if cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32)) && Instant::now() < limit => std::thread::sleep(Duration::from_millis(20)),
            result => return result,
        }
    }
}

/// Rewrites the record. Only the process that created it calls this.
pub fn write(path: &Path, run: &Run) -> Result<(), String> {
    let temporary = stage(path, run).map_err(|error| error.to_string())?;
    rename(&temporary, path).map_err(|error| { let _ = fs::remove_file(&temporary); error.to_string() })
}

/// One caller at a time judges the record that is there and puts its own in place, so nobody moves aside one that they did not read.
/// The system lets go of the lock when the file is closed, also when the process ends.
fn alone(path: &Path) -> std::io::Result<fs::File> {
    if let Some(directory) = path.parent() { fs::create_dir_all(directory)?; }
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let file = options.open(path.with_extension("lock"))?;
    file.lock()?;
    Ok(file)
}

/// Starts this process's update, or joins the live one. A record that is finished, that makes no sense or whose process is gone is
/// moved aside. A process is gone when no process has its number, or when the one that has it started at another time. The caller runs
/// no update itself, so a record of its own process is one whose end could not be written.
pub fn begin(path: &Path, pid: u32, start: String) -> Result<Begin, String> { begin_seeing(path, pid, start, seen) }

fn begin_seeing(path: &Path, pid: u32, start: String, seen: impl Fn(u32) -> Result<Option<String>, ()>) -> Result<Begin, String> {
    let _alone = alone(path).map_err(|error| format!("The record of the last update could not be locked: {error}"))?;
    for _ in 0..3 {
        let run = Run { schema: 1, id: unique(), pid, start: start.clone(), phase: "starting".into(), target: None, reason: None, code: None };
        match create(path, &run) {
            Ok(()) => return Ok(Begin::Started(run)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.to_string()),
        }
        let Some(bytes) = saved(path)? else { continue };
        if let Some(held) = parse(&bytes).ok().filter(|held| !is_terminal(&held.phase)) {
            match seen(held.pid) {
                _ if held.pid == pid && held.start == start => {}
                Ok(now) if now.as_ref() == Some(&held.start) => return Ok(Begin::Joined),
                Ok(_) => {}
                Err(()) => return Err("An earlier update may still be running, so no new one was started. Restart this computer, then try again.".into()),
            }
        }
        match set_aside(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(format!("The record of the last update could not be moved aside: {error}")),
            _ => {}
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
    /// The number of a process that has ended.
    #[cfg(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop")))]
    fn ended() -> u32 {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
        assert!(child.wait().unwrap().success());
        child.id()
    }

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
        let Begin::Started(first) = begin(&path, pid, start).unwrap() else { panic!("started") };
        assert!(matches!(begin(&path, 1, "another".into()).unwrap(), Begin::Joined));
        assert_eq!(held(&path), first);
    }

    #[test]
    fn an_update_of_this_process_whose_end_could_not_be_written_is_not_waited_for() {
        let path = scratch();
        let (pid, start) = own();
        let Begin::Started(first) = begin(&path, pid, start.clone()).unwrap() else { panic!("started") };
        let Begin::Started(second) = begin(&path, pid, start).unwrap() else { panic!("started") };
        assert_ne!(first.id, second.id);
        assert_eq!((held(&path), held(&path.with_extension("previous"))), (second, first));
    }

    #[test]
    #[cfg(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop")))]
    fn a_record_whose_process_is_gone_is_kept_aside_and_the_next_update_starts() {
        let path = scratch();
        for phase in ["starting", "downloading", "installing"] {
            let gone = Run { schema: 1, id: format!("old-{phase}"), pid: ended(), start: "never".into(), phase: phase.into(), target: Some("9.9.9".into()), reason: None, code: None };
            write(&path, &gone).unwrap();
            let (pid, start) = own();
            let Begin::Started(run) = begin(&path, pid, start).unwrap() else { panic!("started") };
            assert_eq!(held(&path), run);
            assert_eq!(held(&path.with_extension("previous")), gone);
            fs::remove_file(&path).unwrap();
        }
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
    fn a_number_that_another_process_has_now_is_not_the_update_and_one_the_system_hides_may_be() {
        let path = scratch();
        let old = Run { schema: 1, id: "old".into(), pid: 7408, start: "8:59".into(), phase: "starting".into(), target: None, reason: None, code: None };
        write(&path, &old).unwrap();
        assert!(matches!(begin_seeing(&path, 9, "now".into(), |_| Ok(Some("8:59".into()))).unwrap(), Begin::Joined));
        let refused = begin_seeing(&path, 9, "now".into(), |_| Err(())).err().unwrap();
        assert_eq!(refused, "An earlier update may still be running, so no new one was started. Restart this computer, then try again.");
        assert_eq!(held(&path), old);
        let Begin::Started(run) = begin_seeing(&path, 9, "now".into(), |pid| { assert_eq!(pid, 7408); Ok(Some("12:00".into())) }).unwrap() else { panic!("started") };
        assert_eq!((held(&path), held(&path.with_extension("previous"))), (run, old));
    }

    #[test]
    #[cfg(any(target_os = "linux", target_os = "macos", all(windows, feature = "desktop")))]
    fn the_system_tells_a_running_process_from_a_number_that_none_has() {
        assert!(matches!(seen(std::process::id()), Ok(Some(_))));
        assert_eq!([seen(ended()), seen(u32::MAX - 1)], [Ok(None), Ok(None)]);
    }

    #[test]
    fn of_many_callers_that_find_an_old_record_one_starts_and_the_others_join_it() {
        let dead = Run { schema: 1, id: "old".into(), pid: 7408, start: "8:59".into(), phase: "starting".into(), target: None, reason: None, code: None };
        let done = Run { phase: "failed".into(), ..dead.clone() };
        for old in [serde_json::to_vec(&dead).unwrap(), serde_json::to_vec(&done).unwrap(), b"{ not json".to_vec()] {
            for _ in 0..20 {
                let path = scratch();
                fs::write(&path, &old).unwrap();
                let ready = std::sync::Barrier::new(16);
                let started: Vec<Run> = std::thread::scope(|scope| {
                    let callers: Vec<_> = (1..=16).map(|pid: u32| {
                        let (path, ready) = (&path, &ready);
                        scope.spawn(move || {
                            ready.wait();
                            begin_seeing(path, pid, pid.to_string(), |other| Ok(Some(other.to_string()))).unwrap()
                        })
                    }).collect();
                    callers.into_iter().filter_map(|caller| match caller.join().unwrap() { Begin::Started(run) => Some(run), Begin::Joined => None }).collect()
                });
                assert_eq!(started, [held(&path)]);
                assert_eq!(fs::read(path.with_extension("previous")).unwrap(), old);
                fs::remove_dir_all(path.parent().unwrap()).unwrap();
            }
        }
    }

    #[test]
    fn a_damaged_record_is_kept_aside_and_the_next_update_starts() {
        let path = scratch();
        fs::write(&path, b"{ not json").unwrap();
        let (pid, start) = own();
        assert!(matches!(begin(&path, pid, start).unwrap(), Begin::Started(_)));
        assert_eq!(fs::read(path.with_extension("previous")).unwrap(), b"{ not json");
    }

    /// Another program that reads the record without letting it be replaced meanwhile, as PowerShell's Get-Content does.
    #[cfg(windows)]
    fn held_open(path: &Path, time: Duration) -> std::thread::JoinHandle<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let file = fs::OpenOptions::new().read(true).share_mode(1 | 2).open(path).unwrap();
        assert!(fs::rename(path, path.with_extension("control")).is_err(), "the file is held");
        std::thread::spawn(move || { std::thread::sleep(time); drop(file); })
    }

    #[test]
    #[cfg(windows)]
    fn a_record_another_program_has_open_for_a_moment_is_still_written_and_set_aside() {
        let path = scratch();
        let mut run = Run { schema: 1, id: "a".into(), pid: u32::MAX - 1, start: "never".into(), phase: "starting".into(), target: None, reason: None, code: None };
        write(&path, &run).unwrap();
        run.phase = "handed-off".into();
        let reader = held_open(&path, Duration::from_millis(400));
        write(&path, &run).unwrap();
        reader.join().unwrap();
        assert_eq!(held(&path), run);
        let reader = held_open(&path, Duration::from_millis(400));
        assert!(matches!(begin(&path, std::process::id(), "now".into()).unwrap(), Begin::Started(_)));
        reader.join().unwrap();
        // The reader can close the file between two of the names that are tried, so any of them can be the one that takes it.
        let kept: Vec<Run> = KEPT.iter().filter_map(|name| read(&path.with_extension(name)).unwrap()).collect();
        assert_eq!(kept, [run]);
    }

    /// The record kept under each name, by its id.
    fn kept(path: &Path) -> Vec<Option<String>> {
        KEPT.iter().map(|name| read(&path.with_extension(name)).unwrap().map(|run| run.id)).collect()
    }
    fn over(id: &str) -> Run { Run { schema: 1, id: id.into(), pid: u32::MAX - 1, start: "never".into(), phase: "handed-off".into(), target: None, reason: None, code: None } }

    #[test]
    #[cfg(windows)]
    fn an_older_record_that_another_program_keeps_open_does_not_stop_the_next_update() {
        let path = scratch();
        write(&path.with_extension("previous"), &over("older")).unwrap();
        write(&path, &over("old")).unwrap();
        let program = held_open(&path.with_extension("previous"), Duration::from_secs(8));
        // The answer that stopped the update.
        assert_eq!(fs::rename(&path, path.with_extension("previous")).unwrap_err().raw_os_error(), Some(5));
        // The record itself is open for a moment as well.
        let reader = held_open(&path, Duration::from_millis(400));
        let began = Instant::now();
        let Begin::Started(new) = begin(&path, std::process::id(), "now".into()).unwrap() else { panic!("started") };
        assert!(began.elapsed() < Duration::from_secs(3), "after {:?}", began.elapsed());
        reader.join().unwrap();
        assert_eq!((held(&path), kept(&path)), (new, vec![Some("older".into()), Some("old".into()), None, None, None]));
        // The one after it takes the same name again.
        write(&path, &over("newer")).unwrap();
        assert!(matches!(begin(&path, std::process::id(), "now".into()).unwrap(), Begin::Started(_)));
        assert_eq!(kept(&path), [Some("older".into()), Some("newer".into()), None, None, None]);
        assert!(!program.is_finished(), "the older record is still open");
        program.join().unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn with_every_kept_record_open_the_update_is_refused_and_no_record_is_lost() {
        let path = scratch();
        let programs: Vec<_> = KEPT.iter().map(|name| { let kept = path.with_extension(name); write(&kept, &over(name)).unwrap(); held_open(&kept, Duration::from_secs(8)) }).collect();
        write(&path, &over("old")).unwrap();
        let refused = begin(&path, std::process::id(), "now".into()).err().unwrap();
        assert!(refused.starts_with("The record of the last update could not be moved aside: "), "{refused}");
        assert_eq!((held(&path), kept(&path)), (over("old"), KEPT.map(|name| Some(name.into())).to_vec()));
        assert!(programs.iter().all(|program| !program.is_finished()), "all of them are still open");
        for program in programs { program.join().unwrap(); }
        assert!(matches!(begin(&path, std::process::id(), "now".into()).unwrap(), Begin::Started(_)));
    }

    #[test]
    fn an_old_record_never_replaces_a_folder_and_the_next_update_starts() {
        let path = scratch();
        write(&path, &over("old")).unwrap();
        fs::create_dir_all(path.with_extension("previous").join("inside")).unwrap();
        let (pid, start) = own();
        let Begin::Started(new) = begin(&path, pid, start).unwrap() else { panic!("started") };
        assert_eq!((held(&path), held(&path.with_extension("previous-2"))), (new, over("old")));
        assert!(path.with_extension("previous").join("inside").is_dir());
    }

    #[test]
    fn the_file_carries_exactly_the_fields_the_cli_reads() {
        let run = Run { schema: 1, id: "a".into(), pid: 7, start: "s".into(), phase: "failed".into(), target: Some("1.2.3".into()), reason: Some("why".into()), code: Some(20) };
        assert_eq!(serde_json::to_value(&run).unwrap(), serde_json::json!({"schema":1,"id":"a","pid":7,"start":"s","phase":"failed","target":"1.2.3","reason":"why","code":20}));
        assert!(is_terminal("handed-off") && !is_terminal("installing"));
    }
}
