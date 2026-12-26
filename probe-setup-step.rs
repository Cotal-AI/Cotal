// Runs setup's PowerShell helper from Node, as the app runs setup's last step: without a console, in a job that keeps every child ("job") or in
// one that lets children out ("breakaway"), or in no job ("none"). Writes one line for each run.
#![windows_subsystem = "windows"]
use std::ffi::c_void;
use std::io::Write;
use std::os::windows::{io::AsRawHandle, process::CommandExt};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(security: *const c_void, name: *const u16) -> *mut c_void;
    fn SetInformationJobObject(job: *mut c_void, class: i32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn TerminateJobObject(job: *mut c_void, code: u32) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (mode, count, node, step, out) = (args[1].as_str(), args[2].parse::<u32>().unwrap(), &args[3], &args[4], &args[5]);
    let keep = ["PATH", "SYSTEMROOT", "WINDIR", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "COMSPEC", "PATHEXT"];
    for round in 0..count {
        let from = Instant::now();
        let mut child = Command::new(node).arg(step).arg(out).arg(mode).arg(round.to_string()).env_clear()
            .envs(std::env::vars_os().filter(|(key, _)| key.to_str().is_some_and(|key| keep.contains(&key.to_ascii_uppercase().as_str()))))
            .creation_flags(0x08000000).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let mut job = std::ptr::null_mut();
        let mut joined = 0;
        if mode != "none" {
            unsafe {
                job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                let mut limits = [0u64; 18];
                limits[2] = if mode == "job" { 0x2000 } else { 0x3000 };
                assert!(SetInformationJobObject(job, 9, limits.as_ptr().cast(), 144) != 0);
                joined = AssignProcessToJobObject(job, child.as_raw_handle());
            }
        }
        while matches!(child.try_wait(), Ok(None)) && from.elapsed() < Duration::from_secs(60) { std::thread::sleep(Duration::from_millis(200)); }
        let ended = child.try_wait().ok().flatten().and_then(|status| status.code());
        if !job.is_null() { unsafe { TerminateJobObject(job, 1); CloseHandle(job); } }
        let mut file = std::fs::OpenOptions::new().append(true).create(true).open(out).unwrap();
        writeln!(file, "{{\"runner\":\"{mode}\",\"round\":{round},\"joined\":{joined},\"ended\":{},\"ms\":{}}}", ended.map_or("null".into(), |code| code.to_string()), from.elapsed().as_millis()).unwrap();
    }
}
