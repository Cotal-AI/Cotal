use serde::{Deserialize, Serialize};
use crate::update_receipt::Receipt;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Cache {
    pub v: u8,
    pub checked_at: u64,
    pub phase: String,
    pub reason: Option<String>,
    pub release: Option<serde_json::Value>,
}
impl Cache {
    pub fn restored_reason(&self) -> Option<String> { self.reason.clone() }
    pub fn saved_reason(reason: Option<String>) -> Option<String> { reason }
}
pub(crate) fn setup_view_reason(receipt: &Receipt, reason: String) -> Option<String> {
    (receipt.code == Some(23)).then_some(reason)
}
pub(crate) fn save_before_install(save: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    // A cache write failure must not prevent installing a verified update.
    if let Err(error) = save() { eprintln!("Could not save desktop update check: {error}"); }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update_receipt::reconcile_setup;
    const WAITING: &str = "Automatic updates are off. No app files were changed.";
    fn receipt() -> Receipt {
        serde_json::from_value(serde_json::json!({"schema":1,"from":"0.156.0","target":"0.161.0","phase":"installing","reopen":true,"reason":null})).unwrap()
    }
    #[test]
    fn installer_result_reason_stays_on_receipt() {
        for code in [20, 21, 24, 25] {
            let result = serde_json::json!({"schema":1,"toVersion":"0.161.0","code":code,"message":"installer diagnostic","activeAgents":2});
            check_result(Ok(Some(&result)));
        }
        check_result(Err("Setup result is invalid JSON: expected value"));
        check_result(Ok(None));
    }
    fn check_result(result: Result<Option<&serde_json::Value>, &str>) {
        let (receipt, reason) = reconcile_setup(receipt(), "0.156.0", result);
        let reason = reason.unwrap();
        assert_eq!(receipt.reason.as_deref(), Some(reason.as_str()));
        assert_eq!(setup_view_reason(&receipt, reason), None);
    }
    #[test]
    fn installer_cache_reason_does_not_survive_restart() {
        for code in [20, 21, 24, 25] {
            let result = serde_json::json!({"schema":1,"toVersion":"0.161.0","code":code,"message":"installer diagnostic","activeAgents":2});
            let (receipt, reason) = reconcile_setup(receipt(), "0.156.0", Ok(Some(&result)));
            assert_eq!(roundtrip(setup_view_reason(&receipt, reason.unwrap())), None);
        }
        for result in [Err("Setup result is invalid JSON: expected value"), Ok(None)] {
            let (receipt, reason) = reconcile_setup(receipt(), "0.156.0", result);
            assert_eq!(roundtrip(setup_view_reason(&receipt, reason.unwrap())), None);
        }
        assert_eq!(roundtrip(Some(WAITING.into())), Some(WAITING.into()));
    }
    fn roundtrip(reason: Option<String>) -> Option<String> {
        let cache = Cache { v: 2, checked_at: 1, phase: "available".into(), reason: Cache::saved_reason(reason), release: None };
        let restored: Cache = serde_json::from_str(&serde_json::to_string(&cache).unwrap()).unwrap();
        restored.restored_reason()
    }
    #[test]
    fn apply_clears_saved_reason_before_install() {
        let mut cache = Cache { v: 2, checked_at: 1, phase: "ready".into(), reason: Some(WAITING.into()), release: None };
        save_before_install(|| { cache.reason = None; Ok(()) }).unwrap();
        assert_eq!(cache.reason, None);
        assert_eq!(cache.phase, "ready");
    }
    #[test]
    fn apply_cache_write_failure_does_not_block_install() {
        assert!(save_before_install(|| Err("cache write failed".into())).is_ok());
    }
}
