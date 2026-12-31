use crate::DesktopRequest;
use std::sync::Arc;
use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore, TryAcquireError};

pub(crate) struct RequestSlots(Arc<Semaphore>);

impl RequestSlots {
    pub(crate) fn new(slots: usize) -> Self {
        Self(Arc::new(Semaphore::new(slots)))
    }

    /// Only reads share the slots. An action the person started takes none, so no number of installs or sign-ins holds up a read
    /// or another action. The watch and the ownership read take none either: they must answer while every slot is taken.
    fn exempt(request: &DesktopRequest) -> bool {
        !request.is_read() || request.is_watch() || request.is_ownership_observation()
    }

    /// Waits for a slot. Requests get slots in the order they asked, and nothing the person sees changes while one waits.
    pub(crate) async fn take(&self, request: &DesktopRequest) -> Result<Option<OwnedSemaphorePermit>, AcquireError> {
        if Self::exempt(request) { return Ok(None); }
        self.0.clone().acquire_owned().await.map(Some)
    }

    /// A slot for a read the app starts on its own timer. It never waits: `None` means every slot is taken, and the read is
    /// skipped; the next scheduled read runs as usual.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn try_take(&self, request: &DesktopRequest) -> Result<Option<Hold>, TryAcquireError> {
        if Self::exempt(request) { return Ok(Some(Hold { _permit: None })); }
        match self.0.clone().try_acquire_owned() {
            Ok(permit) => Ok(Some(Hold { _permit: Some(permit) })),
            Err(TryAcquireError::NoPermits) => Ok(None),
            Err(closed) => Err(closed),
        }
    }
}

/// A slot held by a scheduled read. Dropping it gives the slot back.
pub(crate) struct Hold { _permit: Option<OwnedSemaphorePermit> }

/// A request the app has admitted: it holds its slot and is counted as running.
pub(crate) struct Admitted {
    pub(crate) activity: Result<Option<crate::app_activity::Request>, String>,
    _permit: Option<OwnedSemaphorePermit>,
}

/// Takes the request's slot, then counts it as running. A request that waits for a slot is not running yet, so it does not
/// hold up the drain an update waits for; one that wakes after the replacement began gets the replacement's refusal.
pub(crate) async fn admit(slots: &RequestSlots, activity: &crate::app_activity::Activity, request: &DesktopRequest) -> Result<Admitted, AcquireError> {
    let permit = slots.take(request).await?;
    Ok(Admitted { activity: crate::app_activity::request_activity(activity, request), _permit: permit })
}

/// What an automatic update check finds when it starts.
pub(crate) enum Begin<'a> {
    /// Every slot is taken: skip this round. The gate was not touched.
    Skip,
    /// The gate is taken by another check: the slot is already given back.
    GateBusy,
    /// The slot and the gate are held until these are dropped.
    Go { _slot: Hold, _gate: tokio::sync::MutexGuard<'a, ()> },
}

/// Takes the slot for an automatic update check's reads, then the update gate, so a round that finds every slot taken never
/// touches the gate and a check the person starts at that moment cannot be told that one is already running.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn begin_automatic<'a>(slots: &RequestSlots, request: &DesktopRequest, gate: &'a tokio::sync::Mutex<()>) -> Result<Begin<'a>, TryAcquireError> {
    let Some(hold) = slots.try_take(request)? else { return Ok(Begin::Skip) };
    match gate.try_lock() {
        Ok(guard) => Ok(Begin::Go { _slot: hold, _gate: guard }),
        Err(_) => Ok(Begin::GateBusy),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    async fn settle() {
        for _ in 0..10 { tokio::task::yield_now().await; }
    }

    async fn fill(slots: &RequestSlots) -> Vec<OwnedSemaphorePermit> {
        let mut held = Vec::new();
        for _ in 0..4 { held.push(slots.take(&DesktopRequest::Status {}).await.unwrap().unwrap()); }
        held
    }

    #[test]
    fn a_fifth_request_waits_for_a_slot_and_completes_when_one_is_released() {
        runtime().block_on(async {
            let slots = Arc::new(RequestSlots::new(4));
            let mut held = fill(&slots).await;
            let fifth = { let slots = slots.clone(); tokio::spawn(async move { slots.take(&DesktopRequest::Spaces { refresh: None }).await }) };
            settle().await;
            drop(held.remove(0));
            let got = tokio::time::timeout(Duration::from_secs(5), fifth).await.expect("the fifth request never finished").unwrap();
            assert!(matches!(got, Ok(Some(_))), "the fifth request must wait for a slot, got {got:?}");
        });
    }

    #[test]
    fn requests_that_find_every_slot_taken_get_them_in_the_order_they_arrived() {
        runtime().block_on(async {
            let slots = Arc::new(RequestSlots::new(4));
            let mut held = fill(&slots).await;
            let mut waiting = Vec::new();
            for _ in 0..2 {
                let slots = slots.clone();
                waiting.push(tokio::spawn(async move { slots.take(&DesktopRequest::Spaces { refresh: None }).await }));
                settle().await;
            }
            let second = waiting.pop().unwrap();
            let first = waiting.pop().unwrap();
            drop(held.remove(0));
            let got = tokio::time::timeout(Duration::from_secs(5), first).await.expect("the first waiting request never finished").unwrap();
            assert!(matches!(got, Ok(Some(_))), "the first waiting request must get the first released slot, got {got:?}");
            settle().await;
            assert!(!second.is_finished(), "the second waiting request must still wait: no other slot was released");
            drop(held.remove(0));
            let got = tokio::time::timeout(Duration::from_secs(5), second).await.expect("the second waiting request never finished").unwrap();
            assert!(matches!(got, Ok(Some(_))), "the second waiting request must get the next released slot, got {got:?}");
        });
    }

    // Guard: never red. It was rewritten in the commit that changed try_take, so no earlier head had this form to fail.
    #[test]
    fn a_scheduled_read_with_every_slot_taken_gets_no_slot_and_does_not_wait() {
        runtime().block_on(async {
            let slots = RequestSlots::new(4);
            let _held = fill(&slots).await;
            let got = slots.try_take(&DesktopRequest::UpdatePolicy { auto: None, notify: None });
            assert!(matches!(got, Ok(None)), "a scheduled read must be skipped when every slot is taken");
        });
    }

    // Guard: never red, as above.
    #[test]
    fn a_scheduled_read_with_a_free_slot_holds_it_for_the_read_only() {
        runtime().block_on(async {
            let slots = RequestSlots::new(1);
            let hold = slots.try_take(&DesktopRequest::UpdatePolicy { auto: None, notify: None });
            assert!(matches!(hold, Ok(Some(_))));
            assert!(matches!(slots.try_take(&DesktopRequest::Status {}), Ok(None)), "the slot is held while the read runs");
            drop(hold);
            assert!(matches!(slots.try_take(&DesktopRequest::Status {}), Ok(Some(_))), "the slot is free again after the read");
        });
    }

    // Guard: never red. The functions below were written in this order, so no earlier head had them to fail.
    #[test]
    fn an_automatic_check_that_finds_every_slot_taken_skips_and_leaves_the_gate_free() {
        runtime().block_on(async {
            let slots = RequestSlots::new(4);
            let _held = fill(&slots).await;
            let gate = tokio::sync::Mutex::new(());
            let request = DesktopRequest::UpdatePolicy { auto: None, notify: None };
            assert!(matches!(begin_automatic(&slots, &request, &gate), Ok(Begin::Skip)));
            assert!(gate.try_lock().is_ok(), "a skipped round must not have touched the gate");
        });
    }

    // Guard: never red, as above.
    #[test]
    fn an_automatic_check_that_finds_the_gate_taken_gives_its_slot_back() {
        runtime().block_on(async {
            let slots = RequestSlots::new(1);
            let gate = tokio::sync::Mutex::new(());
            let _other_check = gate.try_lock().unwrap();
            let request = DesktopRequest::UpdatePolicy { auto: None, notify: None };
            assert!(matches!(begin_automatic(&slots, &request, &gate), Ok(Begin::GateBusy)));
            assert!(matches!(slots.try_take(&request), Ok(Some(_))), "the slot must be free again");
        });
    }

    // Guard: never red, as above.
    #[test]
    fn an_automatic_check_holds_the_slot_and_the_gate_until_both_are_dropped() {
        runtime().block_on(async {
            let slots = RequestSlots::new(1);
            let gate = tokio::sync::Mutex::new(());
            let request = DesktopRequest::UpdatePolicy { auto: None, notify: None };
            let begun = begin_automatic(&slots, &request, &gate);
            assert!(matches!(&begun, Ok(Begin::Go { .. })));
            assert!(gate.try_lock().is_err() && matches!(slots.try_take(&request), Ok(None)));
            drop(begun);
            assert!(gate.try_lock().is_ok() && matches!(slots.try_take(&request), Ok(Some(_))));
        });
    }

    // Guard: never red. A request that waits for a slot is not yet counted as running, so it does not hold up the drain an update waits for.
    #[test]
    fn a_request_waiting_for_a_slot_is_not_counted_as_running() {
        runtime().block_on(async {
            let slots = Arc::new(RequestSlots::new(1));
            let activity = Arc::new(crate::app_activity::Activity::default());
            let held = slots.take(&DesktopRequest::Status {}).await.unwrap();
            let waiting = { let (slots, activity) = (slots.clone(), activity.clone()); tokio::spawn(async move { admit(&slots, &activity, &DesktopRequest::Spaces { refresh: None }).await.map(|admitted| admitted.activity.is_ok()) }) };
            settle().await;
            assert!(activity.drained().unwrap(), "a request still waiting for its slot must not count as running");
            drop(held);
            let got = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("the waiting request never finished").unwrap();
            assert!(matches!(got, Ok(true)), "once it has its slot it is admitted and counted");
        });
    }

    // Guard: never red. A request that wakes after the replacement began gets the replacement's refusal, with its slot released on return.
    #[test]
    fn a_request_that_wakes_after_the_replacement_began_is_refused_and_gives_its_slot_back() {
        runtime().block_on(async {
            let slots = Arc::new(RequestSlots::new(1));
            let activity = Arc::new(crate::app_activity::Activity::default());
            let held = slots.take(&DesktopRequest::Status {}).await.unwrap();
            let waiting = { let (slots, activity) = (slots.clone(), activity.clone()); tokio::spawn(async move { admit(&slots, &activity, &DesktopRequest::Spaces { refresh: None }).await.map(|admitted| admitted.activity.err()) }) };
            settle().await;
            let _replacement = activity.replace().unwrap();
            drop(held);
            let got = tokio::time::timeout(Duration::from_secs(5), waiting).await.expect("the waiting request never finished").unwrap();
            assert!(matches!(got, Ok(Some(ref reason)) if reason == crate::app_activity::REPLACING), "got {got:?}");
            assert!(matches!(slots.try_take(&DesktopRequest::Status {}), Ok(Some(_))), "its slot is free once it returns");
        });
    }

    #[test]
    fn actions_take_no_slot_and_leave_every_slot_to_the_reads() {
        runtime().block_on(async {
            let slots = RequestSlots::new(1);
            for action in [DesktopRequest::AgentAppInstall { name: "claude".into(), replace: None }, DesktopRequest::AgentAppInstall { name: "codex".into(), replace: None },
                DesktopRequest::Setup { space: "team".into(), idp: "https://example.com".into() }, DesktopRequest::Stop { confirm: None, agents: None }, DesktopRequest::Connect { space: "team".into() }] {
                assert!(matches!(slots.take(&action).await, Ok(None)), "{action:?} must not hold a slot");
            }
            let _read = slots.take(&DesktopRequest::Status {}).await.unwrap().expect("the read gets the only slot");
            assert!(matches!(slots.take(&DesktopRequest::Stop { confirm: None, agents: None }).await, Ok(None)), "an action must start while every slot is taken");
        });
    }

    #[test]
    fn the_status_watch_and_the_ownership_read_take_no_slot_when_every_slot_is_taken() {
        runtime().block_on(async {
            let slots = RequestSlots::new(4);
            let _held = fill(&slots).await;
            assert!(matches!(slots.take(&DesktopRequest::StatusWatch {}).await, Ok(None)));
            assert!(matches!(slots.take(&DesktopRequest::About { ownership: Some(true) }).await, Ok(None)));
        });
    }
}
