//! The requests the person can stop. The window numbers each request, and stopping one names its number.
use serde_json::{json, Value};
use std::{collections::HashMap, future::Future, pin::{pin, Pin}, sync::{Arc, Mutex}, task::Poll, time::Duration};
use tokio::sync::oneshot;

/// What the bridge reads as "stop" on its input, after its one request.
pub(crate) const CANCEL_LINE: &[u8] = b"{\"cancel\":true}\n";
/// How long a bridge has to end its installer or sign-in and answer. After that the app ends the bridge.
const STOP_GRACE: Duration = Duration::from_secs(10);

type Numbered = Arc<Mutex<HashMap<u32, oneshot::Sender<()>>>>;

#[derive(Default)]
pub(crate) struct RunningRequests(Numbered);

/// One request's side: it completes when the person stops the request. Dropping it ends the numbering.
pub(crate) struct Stop { asked: Option<oneshot::Receiver<()>>, number: Option<(Numbered, u32)> }

impl RunningRequests {
    /// `None` is a request that nobody can stop, such as the app's own reads.
    pub(crate) fn begin(&self, id: Option<u32>) -> Result<Stop, String> {
        let Some(id) = id else { return Ok(Stop::never()) };
        let mut running = self.0.lock().map_err(|_| "The running requests are unavailable.")?;
        if running.contains_key(&id) { return Err("This request number is already in use.".into()); }
        let (send, receive) = oneshot::channel();
        running.insert(id, send);
        Ok(Stop { asked: Some(receive), number: Some((self.0.clone(), id)) })
    }

    pub(crate) fn stop(&self, id: u32) -> bool {
        self.0.lock().ok().and_then(|mut running| running.remove(&id)).is_some_and(|asked| asked.send(()).is_ok())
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
            Poll::Ready(Ok(())) => { self.asked = None; Poll::Ready(()) }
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

/// The answer for a request that was stopped before it could answer.
pub(crate) fn stopped() -> Value {
    json!({"v":1,"event":"result","ok":false,"error":{"code":"USAGE_INVALID","message":"You stopped this.","native":{"code":"CANCELLED"}}})
}

/// The work's result, or `None` if the person stopped it first.
pub(crate) async fn unless_stopped<T>(mut work: Pin<&mut impl Future<Output = T>>, stop: &mut Stop) -> Option<T> {
    std::future::poll_fn(|cx| {
        if let Poll::Ready(result) = work.as_mut().poll(cx) { return Poll::Ready(Some(result)); }
        Pin::new(&mut *stop).poll(cx).map(|()| None)
    }).await
}

/// Wait for a bridge's answer. When the person stops it, a bridge that stops itself is told so and gets a moment to answer; any
/// other one is given up at once. The caller ends the bridge afterwards in every case.
pub(crate) async fn until_stopped(answer: impl Future<Output = Result<Value, String>>, stop: &mut Stop, stops_itself: bool, tell: impl FnOnce(&[u8]) -> bool) -> Result<Value, String> {
    let mut answer = pin!(answer);
    if let Some(answered) = unless_stopped(answer.as_mut(), stop).await { return answered; }
    if !stops_itself || !tell(CANCEL_LINE) { return Ok(stopped()); }
    match tokio::time::timeout(STOP_GRACE, answer).await {
        Ok(Ok(answered)) => Ok(answered),
        _ => Ok(stopped()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap()
    }
    fn code(frame: &Value) -> Option<&str> { frame["error"]["native"]["code"].as_str() }

    #[test]
    fn stopping_names_one_request_and_leaves_the_others_running() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let (mut first, mut second) = (running.begin(Some(1)).unwrap(), running.begin(Some(2)).unwrap());
            assert!(running.stop(1));
            assert!(unless_stopped(pin!(std::future::pending::<()>()), &mut first).await.is_none());
            assert!(tokio::time::timeout(Duration::from_secs(60), &mut second).await.is_err(), "the second request keeps running");
            assert!(!running.stop(1), "a request stops once");
            assert!(!running.stop(3), "an unknown number stops nothing");
        });
    }

    #[test]
    fn a_number_is_free_again_once_its_request_ended_and_not_before() {
        let running = RunningRequests::default();
        let first = running.begin(Some(7)).unwrap();
        assert!(running.begin(Some(7)).is_err());
        drop(first);
        assert!(!running.stop(7));
        assert!(running.begin(Some(7)).is_ok());
    }

    #[test]
    fn a_bridge_that_stops_itself_is_told_and_its_own_answer_counts() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let mut stop = running.begin(Some(1)).unwrap();
            let (send, told) = oneshot::channel::<()>();
            running.stop(1);
            let answer = async { told.await.unwrap(); Ok(json!({"ok":true,"late":"finished first"})) };
            let frame = until_stopped(answer, &mut stop, true, |line| { assert_eq!(line, CANCEL_LINE); send.send(()).is_ok() }).await.unwrap();
            assert_eq!(frame["late"], "finished first");
        });
    }

    #[test]
    fn a_bridge_that_does_not_answer_is_given_up_after_the_grace() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let mut stop = running.begin(Some(1)).unwrap();
            running.stop(1);
            let began = tokio::time::Instant::now();
            let frame = until_stopped(std::future::pending(), &mut stop, true, |_| true).await.unwrap();
            assert_eq!(code(&frame), Some("CANCELLED"));
            assert_eq!(began.elapsed().as_secs(), STOP_GRACE.as_secs());
        });
    }

    #[test]
    fn any_other_request_ends_at_once_and_is_told_nothing() {
        runtime().block_on(async {
            let running = RunningRequests::default();
            let mut stop = running.begin(Some(1)).unwrap();
            running.stop(1);
            let began = tokio::time::Instant::now();
            let frame = until_stopped(std::future::pending(), &mut stop, false, |_| panic!("nothing is written to it")).await.unwrap();
            assert_eq!(code(&frame), Some("CANCELLED"));
            assert_eq!(began.elapsed().as_secs(), 0);
        });
    }

    #[test]
    fn a_request_without_a_number_runs_to_its_own_end() {
        runtime().block_on(async {
            let frame = until_stopped(async { Ok(json!({"ok":true})) }, &mut Stop::never(), true, |_| panic!("nobody stopped it")).await.unwrap();
            assert_eq!(frame["ok"], true);
        });
    }
}
