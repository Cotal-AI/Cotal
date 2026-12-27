//! The requests the person can stop. The window numbers each request, and stopping one names its number.
use serde_json::{json, Value};
use std::{collections::HashMap, future::Future, pin::{pin, Pin}, sync::{Arc, Mutex}, task::Poll, time::Duration};
use tokio::sync::{mpsc, oneshot};

/// What the bridge reads as "stop" on its input, after its one request.
pub(crate) const CANCEL_LINE: &[u8] = b"{\"cancel\":true}\n";
/// How long a bridge has to end its installer or sign-in and answer. After that the app ends the bridge.
const STOP_GRACE: Duration = Duration::from_secs(10);
/// How long a program that was told to end gets for that.
const END_GRACE: Duration = Duration::from_secs(5);

/// A stop on its way to its request, with the line on which the request says that it read it.
type Asked = oneshot::Sender<oneshot::Sender<()>>;
/// The numbers in use. Each keeps its one stop until that is sent, and stays in use until its request has ended.
type Numbered = Arc<Mutex<HashMap<u32, Option<Asked>>>>;

#[derive(Default)]
pub(crate) struct RunningRequests(Numbered);

/// One request's side: it completes when the person stops the request. Dropping it ends the numbering.
pub(crate) struct Stop { asked: Option<oneshot::Receiver<oneshot::Sender<()>>>, number: Option<(Numbered, u32)> }

impl RunningRequests {
    /// `None` is a request that nobody can stop, such as the app's own reads.
    pub(crate) fn begin(&self, id: Option<u32>) -> Result<Stop, String> {
        let Some(id) = id else { return Ok(Stop::never()) };
        let mut running = self.0.lock().map_err(|_| "The running requests are unavailable.")?;
        if running.contains_key(&id) { return Err("This request number is already in use.".into()); }
        let (send, receive) = oneshot::channel();
        running.insert(id, Some(send));
        Ok(Stop { asked: Some(receive), number: Some((self.0.clone(), id)) })
    }

    /// Ask one request to stop. `true` once the request has read that; `false` if it isn't running, was asked before, or ended first.
    pub(crate) async fn stop(&self, id: u32) -> bool {
        let Some(asked) = self.0.lock().ok().and_then(|mut running| running.get_mut(&id)?.take()) else { return false };
        let (read, seen) = oneshot::channel();
        asked.send(read).is_ok() && seen.await.is_ok()
    }
}

impl Stop {
    pub(crate) fn never() -> Self { Self { asked: None, number: None } }
}

impl Future for Stop {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> Poll<()> {
        let Some(asked) = &mut self.asked else { return Poll::Pending };
        match Pin::new(asked).poll(cx) {
            Poll::Ready(Ok(read)) => { self.asked = None; let _ = read.send(()); Poll::Ready(()) }
            Poll::Ready(Err(_)) => { self.asked = None; Poll::Pending }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for Stop {
    fn drop(&mut self) {
        if let Some((running, id)) = self.number.take() { if let Ok(mut running) = running.lock() { running.remove(&id); } }
    }
}

/// The answer for a request that was stopped and has changed nothing: it had not begun, or it only reads.
pub(crate) fn stopped() -> Value {
    json!({"v":1,"event":"result","ok":false,"error":{"code":"USAGE_INVALID","message":"You stopped this.","native":{"code":"CANCELLED"}}})
}

/// The answer for a change the app no longer waits for, whose end it did not see.
pub(crate) fn unconfirmed() -> Value {
    json!({"v":1,"event":"result","ok":false,"error":{"code":"OPERATION_UNKNOWN","message":"Cotal stopped waiting, and can’t tell whether this finished. Check where it stands before you try again."}})
}

/// The same where the program that was told to end hasn't: what it was doing may still happen.
pub(crate) fn unfinished() -> Value {
    let mut frame = unconfirmed();
    frame["error"]["detail"] = json!({"stillRunning":true});
    frame
}

/// What the app says when it lost sight of a request before the end: it took too long, or its bridge died. A request that could change
/// something is marked, so the window looks how things stand before anybody does it again.
pub(crate) fn unseen(changes_nothing: bool, error: String) -> String {
    if changes_nothing { error } else { format!("OPERATION_UNKNOWN: {error}") }
}

/// The work's result, or `None` if the person stopped it first.
pub(crate) async fn unless_stopped<T>(mut work: Pin<&mut impl Future<Output = T>>, stop: &mut Stop) -> Option<T> {
    std::future::poll_fn(|cx| {
        if let Poll::Ready(result) = work.as_mut().poll(cx) { return Poll::Ready(Some(result)); }
        Pin::new(&mut *stop).poll(cx).map(|()| None)
    }).await
}

/// Wait for a bridge's answer. When the person stops it, a bridge that stops itself is told so and gets a moment to answer; any
/// other one is given up at once. Without an answer of its own the request ends as `given_up` says. The caller ends the bridge
/// afterwards in every case.
pub(crate) async fn until_stopped(answer: impl Future<Output = Result<Value, String>>, stop: &mut Stop, stops_itself: bool, given_up: fn() -> Value, tell: impl FnOnce(&[u8]) -> bool) -> Result<Value, String> {
    let mut answer = pin!(answer);
    if let Some(answered) = unless_stopped(answer.as_mut(), stop).await { return answered; }
    if stops_itself && tell(CANCEL_LINE) {
        if let Ok(Ok(answered)) = tokio::time::timeout(STOP_GRACE, answer).await { return Ok(answered); }
    }
    Ok(given_up())
}

/// Waits until a program has ended: only then do its events stop. Telling it to end says nothing yet about what it still writes. One that
/// can't end, because a file system it waits for is gone, is given up on: `false`.
pub(crate) async fn ended<T>(events: &mut mpsc::Receiver<T>) -> bool { tokio::time::timeout(END_GRACE, async { while events.recv().await.is_some() {} }).await.is_ok() }

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap()
    }
    fn code(frame: &Value) -> Option<&str> { frame["error"]["code"].as_str() }

    /// Both at once, as the window's `cancel_request` runs beside the request it names.
    async fn beside<A, B>(first: impl Future<Output = A>, second: impl Future<Output = B>) -> (A, B) {
        let (mut first, mut second) = (pin!(first), pin!(second));
        let (mut a, mut b) = (None, None);
        std::future::poll_fn(|cx| {
            if a.is_none() { if let Poll::Ready(value) = first.as_mut().poll(cx) { a = Some(value); } }
            if b.is_none() { if let Poll::Ready(value) = second.as_mut().poll(cx) { b = Some(value); } }
            if a.is_some() && b.is_some() { Poll::Ready(()) } else { Poll::Pending }
        }).await;
        (a.unwrap(), b.unwrap())
    }

    #[test]
    fn stopping_names_one_request_and_leaves_the_others_running() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let (mut first, mut second) = (running.begin(Some(1)).unwrap(), running.begin(Some(2)).unwrap());
            let (asked, ended) = beside(running.stop(1), unless_stopped(pin!(std::future::pending::<()>()), &mut first)).await;
            assert!(asked && ended.is_none());
            assert!(tokio::time::timeout(Duration::from_secs(60), &mut second).await.is_err(), "the second request keeps running");
            assert!(!running.stop(1).await, "a request stops once");
            assert!(!running.stop(3).await, "an unknown number stops nothing");
        });
    }

    #[test]
    fn only_a_change_whose_end_nobody_saw_is_marked_as_unconfirmed() {
        assert_eq!(unseen(false, "The daemon client timed out.".into()), "OPERATION_UNKNOWN: The daemon client timed out.");
        assert_eq!(unseen(true, "The daemon client timed out.".into()), "The daemon client timed out.");
    }

    #[test]
    fn a_number_is_free_again_once_its_request_ended_and_not_before() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let first = running.begin(Some(7)).unwrap();
            assert!(running.begin(Some(7)).is_err());
            drop(first);
            assert!(!running.stop(7).await);
            assert!(running.begin(Some(7)).is_ok());
        });
    }

    #[test]
    fn a_stopped_request_keeps_its_number_while_its_bridge_ends() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let mut first = running.begin(Some(1)).unwrap();
            let ending = async {
                let frame = until_stopped(std::future::pending(), &mut first, true, unconfirmed, |_| true).await.unwrap();
                drop(first);
                frame
            };
            let meanwhile = async {
                assert!(running.stop(1).await);
                assert!(running.begin(Some(1)).is_err(), "the first request still ends its installer");
                assert!(!running.stop(1).await, "and it was stopped already");
            };
            beside(ending, meanwhile).await;
            let mut next = running.begin(Some(1)).unwrap();
            let (asked, ended) = beside(running.stop(1), unless_stopped(pin!(std::future::pending::<()>()), &mut next)).await;
            assert!(asked && ended.is_none(), "the next request with this number can be stopped");
        });
    }

    #[test]
    fn a_stop_counts_only_once_the_request_has_read_it() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let ends_first = running.begin(Some(1)).unwrap();
            let (asked, ()) = beside(running.stop(1), async { tokio::time::sleep(Duration::from_secs(5)).await; drop(ends_first); }).await;
            assert!(!asked);
        });
    }

    #[test]
    fn a_bridge_that_stops_itself_is_told_and_its_own_answer_counts() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let mut stop = running.begin(Some(1)).unwrap();
            let (send, told) = oneshot::channel::<()>();
            let answer = async { told.await.unwrap(); Ok(json!({"ok":true,"late":"finished first"})) };
            let (asked, frame) = beside(running.stop(1), until_stopped(answer, &mut stop, true, unconfirmed, |line| { assert_eq!(line, CANCEL_LINE); send.send(()).is_ok() })).await;
            assert!(asked);
            assert_eq!(frame.unwrap()["late"], "finished first");
        });
    }

    #[test]
    fn a_change_whose_end_nobody_saw_is_not_called_stopped() {
        runtime().block_on(async {
            for (ends, grace) in [("too late", 10), ("lost", 0), ("not told", 0)] {
                let running = RunningRequests::default();
                let mut stop = running.begin(Some(1)).unwrap();
                let began = tokio::time::Instant::now();
                let answer = async {
                    if ends != "lost" { return std::future::pending().await; }
                    tokio::task::yield_now().await;
                    Err("the bridge ended".into())
                };
                let (asked, frame) = beside(running.stop(1), until_stopped(answer, &mut stop, true, unconfirmed, |_| ends != "not told")).await;
                assert!(asked, "{ends}");
                assert_eq!(code(&frame.unwrap()), Some("OPERATION_UNKNOWN"), "{ends}");
                assert_eq!(began.elapsed().as_secs(), grace, "{ends}");
            }
        });
    }

    #[test]
    fn any_other_request_ends_at_once_and_is_told_nothing() {
        runtime().block_on(async {
            for (given_up, expected) in [(stopped as fn() -> Value, "USAGE_INVALID"), (unconfirmed as fn() -> Value, "OPERATION_UNKNOWN")] {
                let running = RunningRequests::default();
                let mut stop = running.begin(Some(1)).unwrap();
                let began = tokio::time::Instant::now();
                let (asked, frame) = beside(running.stop(1), until_stopped(std::future::pending(), &mut stop, false, given_up, |_| panic!("nothing is written to it"))).await;
                assert!(asked);
                assert_eq!(code(&frame.unwrap()), Some(expected));
                assert_eq!(began.elapsed().as_secs(), 0);
            }
        });
    }

    #[test]
    fn a_program_has_ended_only_once_its_events_stop() {
        runtime().block_on(async {
            let (events, mut program) = mpsc::channel(1);
            events.send("its last word").await.unwrap();
            let began = tokio::time::Instant::now();
            assert!(!ended(&mut program).await);
            assert_eq!(began.elapsed().as_secs(), END_GRACE.as_secs(), "it was told to end and still runs, so it is waited for, and not for ever");
            drop(events);
            let began = tokio::time::Instant::now();
            assert!(ended(&mut program).await);
            assert_eq!(began.elapsed().as_secs(), 0, "control: now it has ended");
            assert_eq!((code(&unfinished()), &unfinished()["error"]["detail"]["stillRunning"]), (code(&unconfirmed()), &json!(true)));
        });
    }

    #[test]
    fn a_request_without_a_number_runs_to_its_own_end() {
        runtime().block_on(async {
            let frame = until_stopped(async { Ok(json!({"ok":true})) }, &mut Stop::never(), true, unconfirmed, |_| panic!("nobody stopped it")).await.unwrap();
            assert_eq!(frame["ok"], true);
        });
    }
}
