use std::sync::{Arc, Mutex};

#[cfg(all(feature = "updater-e2e", any(test, all(feature = "desktop", cotal_updater, not(target_os = "linux")))))]
pub(crate) fn write_drain_timeout_record(dir: &std::path::Path, names: &[&str]) -> Result<(), String> {
    let failure = |_| "Updater proof could not record the drain timeout.".to_string();
    std::fs::create_dir_all(dir).map_err(failure)?;
    let json = serde_json::to_vec(names).map_err(|_| "Updater proof could not encode the operation names.")?;
    let temporary = dir.join("desktop-update-inflight.tmp");
    std::fs::write(&temporary, json).map_err(failure)?;
    std::fs::rename(temporary, dir.join("desktop-update-inflight.json")).map_err(failure)
}

#[derive(Default)]
struct State {
    requests: usize,
    #[cfg(feature = "updater-e2e")]
    request_names: std::collections::BTreeMap<&'static str, usize>,
    replacing: bool,
    show_requested: bool,
    quit_requested: bool,
    finishing: bool,
    #[cfg(any(all(windows, feature = "desktop"), test))]
    unconfirmed_read_exits: Vec<Box<dyn Fn() -> bool + Send>>,
    #[cfg(any(all(windows, feature = "desktop"), test))]
    reads: Vec<Arc<ContainedRead>>,
}

/// Coordinates this app's own work only. It never fences daemon or Manager activity.
#[derive(Clone, Default)]
pub struct Activity(Arc<Mutex<State>>);
pub struct Request(Activity, #[cfg(feature = "updater-e2e")] &'static str);
pub struct Replacement(Activity);

pub(crate) const REPLACING: &str = "Cotal is finishing an update. Wait for it to complete.";

#[cfg(any(all(windows, feature = "desktop"), test))]
pub(crate) trait ReadJob: Send + Sync {
    fn terminate(&self) -> bool;
    fn empty(&self) -> bool;
}

#[cfg(any(all(windows, feature = "desktop"), test))]
pub(crate) fn cancellable_read(request: &crate::DesktopRequest) -> bool {
    matches!(request, crate::DesktopRequest::AgentApps { refresh: None | Some(false) })
        || request.is_watch() || request.is_ownership_observation()
}

#[cfg(any(all(windows, feature = "desktop"), test))]
pub(crate) struct ContainedRead {
    job: Box<dyn ReadJob>,
    cancel: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    counted_for_automatic: bool,
}

#[cfg(any(all(windows, feature = "desktop"), test))]
impl ContainedRead {
    pub(crate) fn while_live<T>(&self, f: impl FnOnce() -> T) -> Option<T> {
        let cancel = self.cancel.lock().ok()?;
        cancel.as_ref().map(|_| f())
    }
}

#[cfg(any(test, feature = "desktop"))]
pub(crate) fn request_activity(activity: &Activity, request: &crate::DesktopRequest) -> Result<Option<Request>, String> {
    #[cfg(feature = "updater-e2e")]
    let guard = activity.request(request.operation_name())?;
    #[cfg(not(feature = "updater-e2e"))]
    let guard = activity.request()?;
    Ok((cfg!(windows) || !request.is_watch() && !request.is_ownership_observation()).then_some(guard))
}

impl Activity {
    pub fn request(&self, #[cfg(feature = "updater-e2e")] operation: &'static str) -> Result<Request, String> {
        let mut state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        if state.replacing { return Err(REPLACING.into()); }
        state.requests += 1;
        #[cfg(feature = "updater-e2e")]
        { *state.request_names.entry(operation).or_default() += 1; }
        #[cfg(feature = "updater-e2e")]
        let request = Request(self.clone(), operation);
        #[cfg(not(feature = "updater-e2e"))]
        let request = Request(self.clone());
        Ok(request)
    }

    #[cfg(all(feature = "updater-e2e", any(test, all(feature = "desktop", cotal_updater, not(target_os = "linux")))))]
    pub(crate) fn request_names(&self) -> Result<Vec<&'static str>, String> {
        Ok(self.0.lock().map_err(|_| "App activity is unavailable.")?.request_names.keys().copied().collect())
    }

    #[cfg(all(windows, feature = "desktop", feature = "updater-e2e", cotal_updater))]
    pub(crate) fn automatic_request_names(&self) -> Result<Vec<&'static str>, String> {
        let state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        let mut names: std::collections::BTreeSet<_> = state.request_names.keys().copied().collect();
        if state.reads.iter().any(|read| read.counted_for_automatic && (Arc::strong_count(read) > 1 || !read.job.empty())) {
            names.insert("agent-apps");
        }
        Ok(names.into_iter().collect())
    }

    /// Stop new app work first. Existing requests are allowed to drain under a bounded caller wait.
    pub fn replace(&self) -> Result<Replacement, String> {
        let mut state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        if state.replacing { return Err("An app update is already finishing.".into()); }
        state.replacing = true;
        Ok(Replacement(self.clone()))
    }
    pub fn drained(&self) -> Result<bool, String> {
        let state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        #[cfg(any(all(windows, feature = "desktop"), test))]
        let state = {
            let mut state = state;
            state.unconfirmed_read_exits.retain(|exited| !exited());
            if !state.unconfirmed_read_exits.is_empty() { return Ok(false); }
            state
        };
        Ok(state.requests == 0)
    }

    #[cfg(any(all(windows, feature = "desktop"), test))]
    pub(crate) fn track_unconfirmed_read_exit(&self, exited: impl Fn() -> bool + Send + 'static) {
        if let Ok(mut state) = self.0.lock() { state.unconfirmed_read_exits.push(Box::new(exited)); }
    }

    #[cfg(any(all(windows, feature = "desktop"), test))]
    pub(crate) fn promote_read(&self, job: Box<dyn ReadJob>, cancel: Box<dyn FnOnce() + Send>, counted_for_automatic: bool) -> Result<Arc<ContainedRead>, Box<dyn ReadJob>> {
        let Ok(mut state) = self.0.lock() else { return Err(job); };
        if state.replacing { return Err(job); }
        state.reads.retain(|read| Arc::strong_count(read) > 1 || !read.job.empty());
        let read = Arc::new(ContainedRead { job, cancel: Mutex::new(Some(cancel)), counted_for_automatic });
        state.reads.push(read.clone());
        Ok(read)
    }

    #[cfg(any(all(windows, feature = "desktop"), test))]
    pub(crate) fn automatic_reads_drained(&self) -> Result<bool, String> {
        let state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        Ok(state.reads.iter().all(|read| !read.counted_for_automatic || Arc::strong_count(read) == 1 && read.job.empty()))
    }

    #[cfg(any(all(windows, feature = "desktop"), test))]
    pub(crate) fn terminate_reads(&self, explicit: bool) -> bool {
        let reads = match self.0.lock() {
            Ok(state) => state.reads.clone(),
            Err(_) => return false,
        };
        reads.iter().filter(|read| explicit || !read.counted_for_automatic).all(|read| {
            let Ok(mut cancel) = read.cancel.lock() else { return false; };
            if let Some(notify) = cancel.take() { notify(); }
            read.job.empty() || read.job.terminate()
        })
    }

    #[cfg(any(all(windows, feature = "desktop"), test))]
    pub(crate) fn reads_exited(&self) -> bool {
        self.0.lock().is_ok_and(|state| state.reads.iter().all(|read| read.job.empty()))
    }
    /// Runs `work` unless an update is replacing the app, which can't begin before `work` has ended.
    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn unless_replacing(&self, work: impl FnOnce()) {
        if let Ok(state) = self.0.lock() { if !state.replacing { work(); } }
    }
    pub fn show(&self, show: impl FnOnce()) -> Result<(), String> {
        let mut state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        if state.replacing { state.show_requested = true; } else { show(); }
        Ok(())
    }
    pub fn request_exit(&self) -> bool {
        let Ok(mut state) = self.0.lock() else { return false; };
        if state.replacing && !state.finishing { state.quit_requested = true; return false; }
        true
    }
    /// Returns whether the person asked to quit. That intent wins over relaunch or reopen.
    pub fn finish(&self) -> Result<bool, String> {
        let mut state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        if !state.replacing { return Err("No replacement owns this completion.".into()); }
        state.finishing = true;
        Ok(state.quit_requested)
    }
    pub fn take_show_request(&self) -> Result<bool, String> {
        let mut state = self.0.lock().map_err(|_| "App activity is unavailable.")?;
        Ok(std::mem::take(&mut state.show_requested))
    }
}
impl Drop for Request {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.0.lock() {
            state.requests -= 1;
            #[cfg(feature = "updater-e2e")]
            if let std::collections::btree_map::Entry::Occupied(mut name) = state.request_names.entry(self.1) {
                *name.get_mut() -= 1;
                if *name.get() == 0 { name.remove(); }
            }
        }
    }
}
impl Drop for Replacement {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.0.lock() { state.replacing = false; state.finishing = false; state.quit_requested = false; }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unconfirmed_read_exit_blocks_only_until_confirmed() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let activity = Activity::default();
        let exited = Arc::new(AtomicBool::new(false));
        let exit_probe = exited.clone();
        activity.track_unconfirmed_read_exit(move || exit_probe.load(Ordering::SeqCst));
        {
            let _replacement = activity.replace().unwrap();
            assert!(!activity.drained().unwrap());
        }
        exited.store(true, Ordering::SeqCst);
        let _retry = activity.replace().unwrap();
        assert!(activity.drained().unwrap());
        assert_eq!(Arc::strong_count(&exited), 1, "confirmation releases the retained probe");
    }

    #[cfg(feature = "updater-e2e")]
    #[test]
    fn drain_timeout_record_preserves_an_empty_snapshot() {
        let dir = std::env::temp_dir().join(format!("cotal-drain-record-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        let record = write_drain_timeout_record(&dir, &[])
            .and_then(|()| std::fs::read_to_string(dir.join("desktop-update-inflight.json")).map_err(|error| error.to_string()));
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(record.unwrap(), "[]");
    }
    use crate::DesktopRequest;

    #[test]
    fn contained_listing_does_not_hold_explicit_update_admission() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct FakeJob(Arc<AtomicBool>);
        impl ReadJob for FakeJob {
            fn terminate(&self) -> bool { true }
            fn empty(&self) -> bool { self.0.load(Ordering::SeqCst) }
        }
        let activity = Activity::default();
        let listing = DesktopRequest::AgentApps { refresh: None };
        assert!(cancellable_read(&listing));
        assert!(!cancellable_read(&DesktopRequest::AgentApps { refresh: Some(true) }));
        let request = request_activity(&activity, &listing).unwrap();
        assert!(!activity.drained().unwrap(), "without containment the listing remains counted");
        let exited = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let notify = cancelled.clone();
        let read = activity.promote_read(Box::new(FakeJob(exited.clone())), Box::new(move || notify.store(true, Ordering::SeqCst)), true).ok().unwrap();
        drop(request);
        let _replacement = activity.replace().unwrap();
        assert!(activity.drained().unwrap(), "a contained agent-app listing must not hold explicit update admission");
        assert!(!activity.automatic_reads_drained().unwrap());
        assert!(request_activity(&activity, &listing).is_err());
        assert!(activity.terminate_reads(true));
        assert!(cancelled.load(Ordering::SeqCst));
        assert!(read.while_live(|| ()).is_none());
        assert!(!activity.reads_exited(), "a kill request is not an exit receipt");
        exited.store(true, Ordering::SeqCst);
        assert!(activity.reads_exited());
        drop(_replacement);
        let _refresh = request_activity(&activity, &DesktopRequest::AgentApps { refresh: Some(true) }).unwrap();
        assert!(!activity.drained().unwrap());
    }

    #[test]
    fn ownership_observation_requires_containment_on_windows() {
        let activity = Activity::default();
        let observation = serde_json::from_str::<DesktopRequest>(r#"{"op":"about","ownership":true}"#).unwrap();
        let in_flight = request_activity(&activity, &observation).unwrap();
        let _replacement = activity.replace().unwrap();
        assert_eq!(activity.drained().unwrap(), !cfg!(windows));
        assert_eq!(in_flight.is_none(), !cfg!(windows));
        assert_eq!(serde_json::to_value(DesktopRequest::Status {}).unwrap(), serde_json::json!({"op":"status"}));
        let ordinary_about = serde_json::from_str::<DesktopRequest>(r#"{"op":"about"}"#).unwrap();
        assert!(!ordinary_about.is_ownership_observation());
        for op in ["status", "status-watch", "install"] {
            assert!(serde_json::from_value::<DesktopRequest>(serde_json::json!({"op":op,"ownership":true})).is_err());
        }
    }

    #[test]
    fn automatic_update_drains_listing_without_cancelling_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct FakeJob(Arc<AtomicBool>);
        impl ReadJob for FakeJob {
            fn terminate(&self) -> bool { self.0.store(true, Ordering::SeqCst); true }
            fn empty(&self) -> bool { self.0.load(Ordering::SeqCst) }
        }
        let activity = Activity::default();
        let listed = Arc::new(AtomicBool::new(false));
        let watched = Arc::new(AtomicBool::new(false));
        let listing = activity.promote_read(Box::new(FakeJob(listed.clone())), Box::new(|| panic!("automatic apply cannot cancel a listing")), true).ok().unwrap();
        let _watch = activity.promote_read(Box::new(FakeJob(watched.clone())), Box::new(|| {}), false).ok().unwrap();
        let _replacement = activity.replace().unwrap();
        assert!(!activity.automatic_reads_drained().unwrap());
        drop(listing);
        assert!(!activity.automatic_reads_drained().unwrap(), "a live process still counts without a Rust request");
        listed.store(true, Ordering::SeqCst);
        assert!(activity.automatic_reads_drained().unwrap());
        assert!(activity.terminate_reads(false));
        assert!(watched.load(Ordering::SeqCst));
        assert!(activity.reads_exited());
    }

    fn request(activity: &Activity) -> Result<Request, String> {
        #[cfg(feature = "updater-e2e")]
        return activity.request("status");
        #[cfg(not(feature = "updater-e2e"))]
        return activity.request();
    }

    #[cfg(feature = "updater-e2e")]
    #[test]
    fn request_names_only_include_operations_still_in_flight() {
        let activity = Activity::default();
        let first = activity.request("status").unwrap();
        let second = activity.request("spaces").unwrap();
        assert_eq!(activity.request_names().unwrap(), vec!["spaces", "status"]);
        drop(first);
        assert_eq!(activity.request_names().unwrap(), vec!["spaces"]);
        let duplicate = activity.request("spaces").unwrap();
        drop(second);
        assert_eq!(activity.request_names().unwrap(), vec!["spaces"]);
        drop(duplicate);
        assert!(activity.request_names().unwrap().is_empty());
    }
    #[test]
    fn nothing_new_is_prepared_while_an_update_replaces_the_app() {
        let (activity, mut prepared) = (Activity::default(), 0);
        activity.unless_replacing(|| prepared += 1);
        let replacement = activity.replace().unwrap();
        activity.unless_replacing(|| prepared += 10);
        drop(replacement);
        activity.unless_replacing(|| prepared += 100);
        assert_eq!(prepared, 101);
    }

    #[test]
    fn admission_blocks_new_work_and_drains_existing_requests() {
        let activity = Activity::default();
        let first = request(&activity).unwrap();
        let second = request(&activity).unwrap();
        let replacement = activity.replace().unwrap();
        assert!(request(&activity).is_err());
        assert!(!activity.drained().unwrap());
        drop(first);
        assert!(!activity.drained().unwrap());
        drop(second);
        assert!(activity.drained().unwrap());
        assert!(activity.replace().is_err());
        drop(replacement);
        assert!(request(&activity).is_ok());
    }
    #[test]
    fn remembered_quit_wins_but_download_has_no_admission() {
        let activity = Activity::default();
        assert!(activity.request_exit(), "download does not take replacement admission");
        let replacement = activity.replace().unwrap();
        assert!(!activity.request_exit());
        activity.show(|| panic!("must not show old files during installation")).unwrap();
        assert!(activity.take_show_request().unwrap());
        assert!(activity.finish().unwrap(), "finish must exit rather than restart");
        assert!(activity.request_exit());
        drop(replacement);
        let replacement = activity.replace().unwrap();
        assert!(!activity.finish().unwrap());
        drop(replacement);
    }
}
