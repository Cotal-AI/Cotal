//! One bridge that is loaded before it is needed. Loading takes nearly all of a request's time, so a request that finds one waiting is
//! answered at once. There is at most one, only while the window has the focus, and it serves one request like every other bridge.
use std::{path::Path, sync::Mutex, time::SystemTime};

/// The installed program by its own files. Parts of it are loaded only when needed, and a reinstall can bring the same version in new files.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Installed { runtime: std::path::PathBuf, version: String, bytes: u64, modified: SystemTime, created: Option<SystemTime> }

impl Installed {
    pub(crate) fn read(runtime: &Path) -> Option<Self> {
        let file = runtime.join("package.json");
        let version = serde_json::from_slice::<serde_json::Value>(&std::fs::read(&file).ok()?).ok()?.get("version")?.as_str()?.to_owned();
        let about = file.metadata().ok()?;
        Some(Self { runtime: runtime.into(), version, bytes: about.len(), modified: about.modified().ok()?, created: about.created().ok() })
    }

    /// Only the program that came with this app is known to understand that its request comes later.
    pub(crate) fn came_with(&self, app: &str) -> bool { self.version == app }
}

/// A started bridge that was given no request yet. Dropping it ends it.
pub(crate) trait Unused {
    /// It has said nothing and hasn't ended.
    fn quiet(&mut self) -> bool;
}

struct State<B> { focused: bool, starting: bool, waiting: Option<(Installed, B)> }
pub(crate) struct WaitingBridge<B>(Mutex<State<B>>);

impl<B> Default for WaitingBridge<B> {
    fn default() -> Self { Self(Mutex::new(State { focused: false, starting: false, waiting: None })) }
}

impl<B: Unused> WaitingBridge<B> {
    /// The window got the focus or lost it. Without it nothing waits.
    pub(crate) fn focus(&self, focused: bool) {
        if let Ok(mut state) = self.0.lock() { state.focused = focused; }
        if !focused { drop(self.end()); }
    }

    /// Takes it away, for whoever has to know when it has ended.
    pub(crate) fn end(&self) -> Option<B> { self.0.lock().ok()?.waiting.take().map(|(_, bridge)| bridge) }

    /// The one that waits, for one request. One of another program, or one that has spoken or ended, ends here instead.
    pub(crate) fn take(&self, installed: Option<&Installed>) -> Option<B> {
        let (program, mut bridge) = self.0.lock().ok()?.waiting.take()?;
        (Some(&program) == installed && bridge.quiet()).then_some(bridge)
    }

    /// Starts the one for the next request, unless one waits already or the window has lost the focus. The start itself runs outside the lock,
    /// since the window's own thread says when the focus changes and must not wait for it.
    pub(crate) fn fill(&self, installed: Installed, start: impl FnOnce() -> Option<B>) {
        {
            let Ok(mut state) = self.0.lock() else { return };
            if !state.focused || state.starting || state.waiting.is_some() { return; }
            state.starting = true;
        }
        let started = start();
        if let Ok(mut state) = self.0.lock() {
            state.starting = false;
            if state.focused { state.waiting = started.map(|bridge| (installed, bridge)); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

    struct Bridge { id: u32, quiet: bool, ended: Arc<AtomicUsize> }
    impl Unused for Bridge { fn quiet(&mut self) -> bool { self.quiet } }
    impl Drop for Bridge { fn drop(&mut self) { self.ended.fetch_add(1, Ordering::SeqCst); } }

    fn program(version: &str, bytes: u64) -> Installed {
        Installed { runtime: "/app/runtime".into(), version: version.into(), bytes, modified: SystemTime::UNIX_EPOCH, created: None }
    }
    fn filled(id: u32, quiet: bool) -> (WaitingBridge<Bridge>, Arc<AtomicUsize>) {
        let (waiting, ended) = (WaitingBridge::default(), Arc::new(AtomicUsize::new(0)));
        waiting.focus(true);
        waiting.fill(program("1.0.0", 10), || Some(Bridge { id, quiet, ended: ended.clone() }));
        (waiting, ended)
    }

    #[test]
    fn one_waits_for_one_request() {
        let (waiting, ended) = filled(1, true);
        waiting.fill(program("1.0.0", 10), || panic!("one waits already"));
        let bridge = waiting.take(Some(&program("1.0.0", 10))).unwrap();
        assert_eq!((bridge.id, ended.load(Ordering::SeqCst)), (1, 0));
        assert!(waiting.take(Some(&program("1.0.0", 10))).is_none(), "no bridge serves two requests");
    }

    #[test]
    fn nothing_waits_without_the_focus() {
        let (waiting, ended) = filled(1, true);
        waiting.focus(false);
        assert_eq!(ended.load(Ordering::SeqCst), 1);
        waiting.fill(program("1.0.0", 10), || panic!("the window has no focus"));
        assert!(waiting.take(Some(&program("1.0.0", 10))).is_none());
    }

    #[test]
    fn another_program_is_never_used() {
        for installed in [Some(program("1.0.1", 10)), Some(program("1.0.0", 11)), None] {
            let (waiting, ended) = filled(1, true);
            assert!(waiting.take(installed.as_ref()).is_none(), "{installed:?}");
            assert_eq!(ended.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn one_that_spoke_or_ended_before_its_request_is_not_used() {
        let (waiting, ended) = filled(1, false);
        assert!(waiting.take(Some(&program("1.0.0", 10))).is_none());
        assert_eq!(ended.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn an_update_ends_it_and_a_failed_start_leaves_none() {
        let (waiting, ended) = filled(1, true);
        drop(waiting.end());
        assert_eq!(ended.load(Ordering::SeqCst), 1);
        waiting.fill(program("1.0.0", 10), || None);
        assert!(waiting.end().is_none());
    }

    #[test]
    fn a_reinstall_of_the_same_version_is_another_program() {
        let runtime = std::env::temp_dir().join(format!("cotal-waiting-{}-{}", std::process::id(), SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&runtime).unwrap();
        assert_eq!(Installed::read(&runtime), None);
        let write = |text: &str, second: u64| {
            let staged = runtime.join("package.json.new");
            std::fs::write(&staged, text).unwrap();
            std::fs::File::options().write(true).open(&staged).unwrap().set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(second)).unwrap();
            std::fs::rename(&staged, runtime.join("package.json")).unwrap();
            Installed::read(&runtime)
        };
        let first = write(r#"{"version":"1.0.0"}"#, 1).unwrap();
        assert!(first.came_with("1.0.0") && !first.came_with("1.0.1"));
        assert_eq!(Installed::read(&runtime).as_ref(), Some(&first), "the same files are the same program");
        assert_ne!(write(r#"{"version":"1.0.0"}"#, 2), Some(first));
        assert_eq!(write("{}", 3), None, "a program without a version is not known");
        std::fs::remove_dir_all(&runtime).unwrap();
    }

    #[test]
    fn losing_the_focus_does_not_wait_for_a_start() {
        let (waiting, ended) = (WaitingBridge::default(), Arc::new(AtomicUsize::new(0)));
        let bridge = |id| Some(Bridge { id, quiet: true, ended: ended.clone() });
        waiting.focus(true);
        waiting.fill(program("1.0.0", 10), || { waiting.focus(false); bridge(1) });
        assert!(waiting.end().is_none());
        assert_eq!(ended.load(Ordering::SeqCst), 1);
        waiting.focus(true);
        waiting.fill(program("1.0.0", 10), || { waiting.fill(program("1.0.0", 10), || bridge(3)); bridge(2) });
        assert_eq!(waiting.take(Some(&program("1.0.0", 10))).map(|bridge| bridge.id), Some(2));
    }
}
