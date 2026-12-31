use std::{future::Future, time::Duration};

/// How long a read the automatic update check makes may take before it counts as unanswered.
const LIMIT: Duration = Duration::from_secs(5);

/// Runs a read the update check makes while it holds the update gate and a request slot. `None`: the read did not answer in time.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn limited<T>(read: impl Future<Output = T>) -> Option<T> {
    tokio::time::timeout(LIMIT, read).await.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().start_paused(true).build().unwrap()
    }

    #[test]
    fn a_read_that_does_not_answer_is_cut_off_at_five_seconds() {
        runtime().block_on(async {
            let outcome = tokio::time::timeout(Duration::from_secs(6), limited(std::future::pending::<()>())).await;
            assert!(matches!(outcome, Ok(None)), "a read that never answers must end at five seconds, still waiting at six: {outcome:?}");
        });
    }

    #[test]
    fn a_read_that_answers_in_time_is_returned() {
        runtime().block_on(async {
            let read = async { tokio::time::sleep(Duration::from_secs(4)).await; 7 };
            let outcome = tokio::time::timeout(Duration::from_secs(6), limited(read)).await;
            assert!(matches!(outcome, Ok(Some(7))), "{outcome:?}");
        });
    }

    #[test]
    fn a_read_that_answers_after_five_seconds_is_cut_off() {
        runtime().block_on(async {
            let read = async { tokio::time::sleep(Duration::from_secs(5) + Duration::from_millis(1)).await; 7 };
            let outcome = tokio::time::timeout(Duration::from_secs(6), limited(read)).await;
            assert!(matches!(outcome, Ok(None)), "a read slower than the limit must not be waited for: {outcome:?}");
        });
    }
}
