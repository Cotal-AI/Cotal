//! The question about Full access for Claude Code, while the main window has it open. The program behind it
//! (`bin/daemon/full-access-review.ts`) holds what is asked and takes one answer. This side starts it with
//! the question and ends it with the question, so at most one is open, and only this window's command has a
//! way to answer it. One whose window goes away while it starts never opens. The page hears when its question
//! is over, whoever ended it. The window can stop both commands like any other request.
use std::sync::{Mutex, MutexGuard};

/// What is open. Closing it, or opening another, drops it, and dropping a question ends its program.
pub(crate) struct Open<T>(Mutex<(u64, Option<T>)>);

impl<T> Default for Open<T> {
    fn default() -> Self { Self(Mutex::new((0, None))) }
}

impl<T> Open<T> {
    fn state(&self) -> MutexGuard<'_, (u64, Option<T>)> { self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) }
    /// Closes what is open. The number belongs to the question that opens next.
    pub(crate) fn begin(&self) -> u64 {
        let mut state = self.state();
        state.1 = None;
        state.0 += 1;
        state.0
    }
    /// Takes a question in once its program asks. `false` if it was closed, or another one began, before that.
    pub(crate) fn keep(&self, number: u64, question: T) -> bool {
        let mut state = self.state();
        let current = state.0 == number;
        if current { state.1 = Some(question); }
        current
    }
    /// Hands over the open question if it is the one that is meant: to its one answer, or to be closed. What comes second, or is about
    /// an earlier question, finds nothing and leaves a later one open.
    pub(crate) fn take(&self, meant: impl FnOnce(&T) -> bool) -> Option<T> {
        let mut state = self.state();
        if state.1.as_ref().is_some_and(meant) { state.1.take() } else { None }
    }
}

/// Hands the yes what the question's program said, and waits until that program has ended, however long it takes. `answer` goes only then:
/// that is how the yes hears of the end.
#[cfg(any(feature = "desktop", test))]
async fn until_ended<T>(mut program: tokio::sync::mpsc::Receiver<T>, said: Option<serde_json::Value>, answer: tokio::sync::mpsc::Sender<serde_json::Value>) -> Option<serde_json::Value> {
    if let Some(said) = &said { let _ = answer.send(said.clone()).await; }
    while program.recv().await.is_some() {}
    said
}

#[cfg(feature = "desktop")]
pub(crate) mod review {
    use super::{until_ended, Open};
    use crate::{app, app_activity::{Activity, Request}, running_requests::{self, RunningRequests}};
    use serde_json::{json, Value};
    use std::{pin::pin, time::Duration};
    use tauri::{async_runtime::{self, channel, Receiver, Sender}, ipc::Channel, AppHandle, Manager, State};
    use tauri_plugin_shell::process::{CommandChild, CommandEvent};

    /// Until the question is there, and until its answer is saved. The program waits up to 10 s for its lock, and on Windows it first asks
    /// the system which program started it.
    const BEGIN: Duration = Duration::from_secs(60);
    const SAVE: Duration = Duration::from_secs(30);

    pub(crate) struct Question { ticket: String, program: CommandChild, says: Receiver<Value> }
    pub(crate) type Review = Open<Question>;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub(crate) enum Choice { Allowed, Undecided }

    fn refused(code: &str, message: &str) -> Value {
        json!({"v":1,"event":"result","ok":false,"error":{"code":code,"message":message,"detail":{"recovery":"check-again"}}})
    }
    fn closed() -> Value { refused("CONFLICT", "This question is no longer open. Nothing was changed.") }

    /// An update waits for this like for any other request.
    fn working(app: &AppHandle) -> Result<Request, String> {
        let activity = app.state::<Activity>();
        #[cfg(feature = "updater-e2e")]
        let request = activity.request("full-access");
        #[cfg(not(feature = "updater-e2e"))]
        let request = activity.request();
        request
    }

    /// The next result that the program writes. Any other line says nothing.
    async fn frame(says: &mut Receiver<CommandEvent>) -> Option<Value> {
        while let Some(event) = says.recv().await {
            let CommandEvent::Stdout(line) = event else { continue };
            let said = serde_json::from_slice::<Value>(&line).ok().filter(|frame| frame["v"] == 1 && frame["event"] == "result");
            if said.is_some() { return said; }
        }
        None
    }

    /// Hears the open question's program until that has ended. The one thing it says is the answer to a yes, also to one that comes just
    /// after its time was up. So the question stays until the page, which `on_end` tells, lets go of it. The page minds only one it still shows.
    async fn hear(mut program: Receiver<CommandEvent>, answer: Sender<Value>, on_end: Channel<Value>) {
        let said = frame(&mut program).await;
        let _ = on_end.send(until_ended(program, said, answer).await.unwrap_or_else(closed));
    }

    /// Ask the person. The answer carries the text to show and the ticket, or says why there is no question: another decision stands there
    /// than `record`, which the window showed. `id` is the window's own number for this, which `cancel_request` names. `on_end` hears of the
    /// end of this one question.
    #[tauri::command]
    pub(crate) async fn open_full_access_review(app: AppHandle, review: State<'_, Review>, running: State<'_, RunningRequests>, id: u32, choice: Choice, record: String, on_end: Channel<Value>) -> Result<Value, String> {
        let mut stop = running.begin(Some(id))?;
        let number = review.begin();
        // The program gets none of these variables, so the app looks itself.
        if ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"].iter().any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty())) {
            return Ok(refused("USAGE_INVALID", "Cotal was opened from an agent's session, and an agent can't answer for you. Quit Cotal and open it yourself."));
        }
        let _working = working(&app)?;
        let runtime = match app::packaged_runtime(&app)? { Ok(runtime) => runtime, Err(refusal) => return Ok(refusal) };
        let entry = runtime.join("dist").join("daemon").join("full-access-review.js");
        let choice = match choice { Choice::Allowed => "allowed", Choice::Undecided => "undecided" };
        let (mut says, program) = app::packaged_node(&app)?
            .args([entry.to_string_lossy().as_ref(), choice, record.as_str()])
            .spawn()
            .map_err(|_| "Part of Cotal couldn't start. Quit Cotal and open it again.")?;
        #[cfg(windows)]
        app::bridge_job::adopt(program.pid());
        // Before it has an answer the program saves nothing, so stopping it here changes nothing.
        let Some(asked) = running_requests::unless_stopped(pin!(tokio::time::timeout(BEGIN, frame(&mut says))), &mut stop).await else { return Ok(running_requests::stopped()) };
        let asked = asked.ok().flatten().ok_or("Cotal couldn't open this question.")?;
        if let Some(ticket) = asked["result"]["ticket"].as_str() {
            let (answer, heard) = channel(1);
            if !review.keep(number, Question { ticket: ticket.into(), program, says: heard }) { return Ok(running_requests::stopped()); }
            async_runtime::spawn(hear(says, answer, on_end));
        }
        Ok(asked)
    }

    /// The person's yes. Closing the question and answering it take the same thing, so only one of them has it.
    #[tauri::command]
    pub(crate) async fn answer_full_access_review(app: AppHandle, review: State<'_, Review>, running: State<'_, RunningRequests>, id: u32, ticket: String) -> Result<Value, String> {
        let mut stop = running.begin(Some(id))?;
        let Some(Question { mut program, mut says, .. }) = review.take(|open| open.ticket == ticket) else { return Ok(closed()) };
        let _working = working(&app)?;
        // From here on it may be saved, whatever becomes of the answer. A program whose time was up just now takes no yes, and why is
        // there to read already.
        let sent = program.write(format!("{ticket}\n").as_bytes()).is_ok();
        let nothing: fn() -> Value = if sent { running_requests::unconfirmed } else { closed };
        let answer = async { Ok(tokio::time::timeout(SAVE, says.recv()).await.ok().flatten().unwrap_or_else(nothing)) };
        let answered = running_requests::until_stopped(answer, &mut stop, false, nothing, |_| false).await;
        // The window looks next, and until the program has ended it may still save the choice. What it said itself stands either way.
        let _ = program.kill();
        let open = !running_requests::ended(&mut says).await && answered.as_ref().is_ok_and(|frame| frame["error"]["code"] == "OPERATION_UNKNOWN");
        if open { Ok(running_requests::unfinished()) } else { answered }
    }

    /// The person left this question. Nothing can answer it any more.
    #[tauri::command]
    pub(crate) fn close_full_access_review(review: State<'_, Review>, ticket: String) { drop(review.take(|open| open.ticket == ticket)); }

    /// The window that shows it is hidden, loads again or goes away.
    pub(crate) fn close(app: &AppHandle) { app.state::<Review>().begin(); }
}

#[cfg(test)]
mod tests {
    use super::{until_ended, Open};
    use crate::running_requests::{ended, unconfirmed};
    use std::rc::Rc;
    use tokio::sync::mpsc;

    #[test]
    fn a_yes_hears_of_the_end_only_once_the_program_has_ended() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap();
        // It hangs, with an answer or without one.
        for said in [None, Some(unconfirmed())] {
            runtime.block_on(async {
                let ((program, events), (answer, mut says)) = (mpsc::channel::<()>(1), mpsc::channel(1));
                let hearing = tokio::spawn(until_ended(events, said.clone(), answer));
                if said.is_some() { assert_eq!(says.recv().await, said); }
                // The second look begins when the time that one look takes is over already.
                for _ in 0..2 { assert!(!ended(&mut says).await, "it still runs"); }
                drop(program);
                assert!(ended(&mut says).await);
                assert_eq!(hearing.await.unwrap(), said);
            });
        }
    }

    #[test]
    fn a_question_has_one_answer() {
        let open = Open::default();
        let number = open.begin();
        assert!(open.keep(number, "first"));
        assert_eq!(open.take(|_| true), Some("first"));
        assert_eq!(open.take(|_| true), None, "a second answer finds nothing");
    }

    #[test]
    fn what_is_about_an_earlier_question_leaves_the_open_one_alone() {
        let open = Open::default();
        open.begin();
        let number = open.begin();
        assert!(open.keep(number, "second"));
        assert_eq!(open.take(|open| *open == "first"), None, "a late answer or a late close");
        assert_eq!(open.take(|open| *open == "second"), Some("second"), "control: it is still open");
    }

    #[test]
    fn closing_a_question_lets_go_of_its_program() {
        let open = Open::default();
        // Stands for the handle on the program. That letting go of a real one ends it is the shell plugin's part (`kill_on_drop`).
        let program = Rc::new(());
        let number = open.begin();
        assert!(open.keep(number, program.clone()));
        assert_eq!(Rc::strong_count(&program), 2, "control: it is held while the question is open");
        open.begin();
        assert_eq!(Rc::strong_count(&program), 1);
        assert_eq!(open.take(|_| true), None);
    }

    #[test]
    fn a_question_that_was_closed_or_replaced_while_it_started_never_opens() {
        let open = Open::default();
        let (first, second) = (open.begin(), open.begin());
        assert!(!open.keep(first, "first"));
        assert_eq!(open.take(|_| true), None);
        assert!(open.keep(second, "second"));
        assert!(!open.keep(first, "first"), "a late start doesn't take the place of the one that is open");
        assert_eq!(open.take(|_| true), Some("second"));
    }
}
