/// Version 1 stored the time of any attempt, even when no manifest was read.
pub(crate) fn cached_success(version: u8, phase: &str, checked: u64) -> Option<u64> {
    (checked != 0 && (version == 2 || matches!(phase, "current" | "available" | "ready")))
        .then_some(checked)
}

pub(crate) fn last_success(previous: Option<u64>, completed: Option<u64>) -> Option<u64> {
    completed.or(previous)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_checks_do_not_advance_the_last_success() {
        assert_eq!(last_success(None, None), None);
        assert_eq!(last_success(Some(100), None), Some(100));
        assert_eq!(last_success(Some(100), Some(120)), Some(120));
    }

    #[test]
    fn old_retry_cache_does_not_restore_an_attempt_as_a_success() {
        assert_eq!(cached_success(1, "preparing", 100), None);
        assert_eq!(cached_success(1, "failed", 100), None);
        assert_eq!(cached_success(1, "current", 100), Some(100));
    }

    #[test]
    fn new_retry_cache_restores_the_previous_success_if_any() {
        assert_eq!(cached_success(2, "preparing", 100), Some(100));
        assert_eq!(cached_success(2, "failed", 0), None);
    }
}
