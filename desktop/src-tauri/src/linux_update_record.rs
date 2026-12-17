//! The Linux package worker's run record as the app reads it: the run files under `runs/` and the two pointer files. Every
//! read is bounded and closed; a file that does not read as exactly one record is unreadable, never another file's result.
use serde::Deserialize;
use std::{fs, io::{ErrorKind, Read}, path::Path};

const RUN_KIND: &str = "cotal-linux-package-update-run";
const POINTER_KIND: &str = "cotal-linux-package-update-pointer";
const MAX_BYTES: u64 = 4096;
const MAX_RUNS: usize = 64;

/// One run file. Every field is required, so a missing `null` is a refusal like an unknown field.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Run {
    kind: String,
    schema: u8,
    pub run: String,
    mode: String,
    pub started: u64,
    state: String,
    stage: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub outcome: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub code: Option<String>,
    changed: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub installed_before: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub candidate: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub installed_after: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    resolved_by: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub ended: Option<u64>,
}

impl Run {
    fn valid(&self, name: &str) -> bool {
        let ended = self.state == "ended";
        self.kind == RUN_KIND && self.schema == 1 && id(&self.run) && self.run == name
            && one_of(&self.mode, &["scheduled", "check", "install", "admin-install"])
            && one_of(&self.state, &["waiting", "running", "ended"])
            && one_of(&self.stage, &["lock", "check", "download", "verify", "install"])
            && one_of(&self.changed, &["no", "yes", "maybe"])
            && self.outcome.as_deref().map_or(!ended, |outcome| ended
                && one_of(outcome, &["none", "newer-available", "installed", "refused", "failed", "interrupted"]))
            && self.ended.is_some() == ended
            && self.code.as_deref().map_or(true, |code| one_of(code, &["opted-out", "held", "unsupported", "network", "metadata", "signature", "install"]))
            && [&self.installed_before, &self.candidate, &self.installed_after].iter().all(|value| value.as_deref().map_or(true, version))
            && self.resolved_by.as_deref().map_or(true, id)
    }

    /// Whether this run ended installed with both versions read: the only run a last-installed pointer may prove.
    pub(crate) fn installed(&self) -> bool {
        self.outcome.as_deref() == Some("installed") && self.installed_before.is_some() && self.installed_after.is_some()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PointerFile { kind: String, schema: u8, run: String }

/// A pointer file: absent, naming one run, or present and not one exact pointer.
pub(crate) enum Pointer { Absent, Names(String), Unreadable }

fn one_of(word: &str, words: &[&str]) -> bool { words.iter().any(|w| *w == word) }

fn id(text: &str) -> bool { text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) }

/// A package version: three parts of at most 10 digits, never 0.0.0.
fn version(text: &str) -> bool {
    let parts: Vec<&str> = text.split('.').collect();
    parts.len() == 3 && parts.iter().all(|part| (1..=10).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()))
        && parts.iter().any(|part| part.bytes().any(|b| b != b'0'))
}

/// A regular file of at most 4096 bytes, never through a symbolic link. Ok(None) is absent.
fn bounded(path: &Path) -> Result<Option<Vec<u8>>, ()> {
    let link = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !link.file_type().is_file() { return Err(()); }
    let file = fs::File::open(path).map_err(drop)?;
    if !same_file(&link, &file.metadata().map_err(drop)?) { return Err(()); }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(drop)?;
    if bytes.len() as u64 > MAX_BYTES { return Err(()); }
    Ok(Some(bytes))
}

/// The opened file is the regular file the path named when it was checked, so a link swapped in between is refused.
#[cfg(unix)]
fn same_file(checked: &fs::Metadata, opened: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    opened.is_file() && checked.dev() == opened.dev() && checked.ino() == opened.ino()
}

#[cfg(not(unix))]
fn same_file(_: &fs::Metadata, opened: &fs::Metadata) -> bool { opened.is_file() }

pub(crate) fn read_pointer(path: &Path) -> Pointer {
    let pointer = match bounded(path) {
        Ok(None) => return Pointer::Absent,
        Ok(Some(bytes)) => serde_json::from_slice::<PointerFile>(&bytes).ok(),
        Err(()) => None,
    };
    match pointer {
        Some(p) if p.kind == POINTER_KIND && p.schema == 1 && id(&p.run) => Pointer::Names(p.run),
        _ => Pointer::Unreadable,
    }
}

/// The run `runs/<id>.json`. A missing, refused or mismatched file is an error.
pub(crate) fn read_run(state: &Path, run: &str) -> Result<Run, ()> {
    let bytes = bounded(&state.join("runs").join(format!("{run}.json")))?.ok_or(())?;
    let record: Run = serde_json::from_slice(&bytes).map_err(drop)?;
    if record.valid(run) { Ok(record) } else { Err(()) }
}

/// Every run file in `runs/`, by its exact name. Any file that does not read, more than 64 files, or a folder that cannot be
/// listed makes the set unknown. A missing folder holds no runs.
pub(crate) fn read_runs(state: &Path) -> Result<Vec<Run>, ()> {
    let entries = match fs::read_dir(state.join("runs")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(()),
    };
    let mut runs = Vec::new();
    for entry in entries {
        let name = entry.map_err(drop)?.file_name();
        let Some(run) = name.to_str().and_then(|name| name.strip_suffix(".json")).filter(|run| id(run)) else { continue };
        if runs.len() == MAX_RUNS { return Err(()); }
        runs.push(read_run(state, run)?);
    }
    Ok(runs)
}

#[cfg(test)]
mod tests {
    //! The shared contract, run through the reader the window uses. Every `parse` case of the fixture the CLI also grades is
    //! written as a run file and read by `read_run`, and its reading is compared with the case's expected one.
    use super::read_run;
    use std::{fs, path::PathBuf, sync::atomic::{AtomicUsize, Ordering}};

    const RESULT_CASES: &str = include_str!("../installers/linux-update/test/result-cases.json");

    /// A folder this test created, removed when the test ends.
    struct State(PathBuf);
    impl Drop for State {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn state() -> State {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("cotal-linux-record-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        fs::create_dir_all(dir.join("runs")).unwrap();
        State(dir)
    }

    /// The reading the window's reader gives one file: `valid` when `read_run` accepts it, `unreadable` when it refuses it.
    fn reading(name: &str, file: &serde_json::Value) -> &'static str {
        let state = state();
        let bytes = serde_json::to_vec(file).unwrap();
        fs::write(state.0.join("runs").join(name), bytes).unwrap();
        let run = name.strip_suffix(".json").unwrap_or(name);
        if read_run(&state.0, run).is_ok() { "valid" } else { "unreadable" }
    }

    #[test]
    fn every_parse_case_of_the_shared_contract_reads_as_expected() {
        let doc: serde_json::Value = serde_json::from_str(RESULT_CASES).expect("result-cases.json parses");
        let cases: Vec<&serde_json::Value> = doc["cases"].as_array().expect("cases").iter().filter(|case| case["kind"] == "parse").collect();
        let expected_count = cases.len();
        let mut ran = 0;
        let mut wrong = Vec::new();
        for case in &cases {
            let name = case["name"].as_str().expect("a case name");
            let file_name = case["input"]["name"].as_str().expect("an input file name");
            let expect = case["expect"]["reading"].as_str().expect("an expected reading");
            let got = reading(file_name, &case["input"]["file"]);
            ran += 1;
            if got != expect { wrong.push(format!("{name}: expected {expect}, read {got}")); }
        }
        println!("linux_update_record contract: ran {ran} of {expected_count} parse cases, {} disagree", wrong.len());
        assert_eq!(ran, expected_count, "every parse case of the fixture is run");
        assert!(wrong.is_empty(), "{} of {ran} parse cases read otherwise:\n{}", wrong.len(), wrong.join("\n"));
    }
}
