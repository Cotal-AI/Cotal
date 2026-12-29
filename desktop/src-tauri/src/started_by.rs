//! Which processes started this one. Windows gives a number again once its process is gone, so a number alone doesn't name a parent.
use std::collections::{HashMap, HashSet};

/// This process and every process that led to it. `began` is when a process started, or None where the system doesn't tell.
/// A parent is older than its child, so a younger process with the parent's number is another one, and the line ends before it.
pub fn started_by(own: u32, parents: &HashMap<u32, u32>, began: impl Fn(u32) -> Option<u64>) -> HashSet<u32> {
    let mut line = HashSet::new();
    let (mut pid, mut oldest) = (own, began(own));
    while pid != 0 && line.insert(pid) {
        pid = parents.get(&pid).copied().unwrap_or(0);
        let start = began(pid);
        if matches!((start, oldest), (Some(start), Some(oldest)) if start > oldest) { break; }
        oldest = start.or(oldest);
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(starts: &[(u32, u64)]) -> Vec<u32> {
        // 40 is this process, 30 its parent, 20 the parent of that one, and 10 the first. 50 is somebody else's.
        let parents = HashMap::from([(40, 30), (30, 20), (20, 10), (10, 0), (50, 10)]);
        let starts: HashMap<u32, u64> = starts.iter().copied().collect();
        let mut found: Vec<u32> = started_by(40, &parents, |pid| starts.get(&pid).copied()).into_iter().collect();
        found.sort_unstable();
        found
    }

    #[test]
    fn every_older_parent_is_in_the_line() {
        assert_eq!(line(&[(10, 1), (20, 2), (30, 3), (40, 4), (50, 5)]), [10, 20, 30, 40]);
    }

    #[test]
    fn a_younger_process_with_a_parents_number_is_not() {
        assert_eq!(line(&[(10, 1), (20, 9), (30, 3), (40, 4)]), [30, 40]);
        assert_eq!(line(&[(10, 1), (20, 2), (30, 9), (40, 4)]), [40]);
    }

    #[test]
    fn a_parent_nobody_may_ask_does_not_end_the_line_or_hide_a_younger_one_behind_it() {
        assert_eq!(line(&[(10, 1), (20, 2), (40, 4)]), [10, 20, 30, 40]);
        assert_eq!(line(&[(10, 1), (20, 9), (40, 4)]), [30, 40]);
    }
}
