use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    pub phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason_code: Option<UpdateReasonCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub move_required: Option<bool>,
    /// The Linux package's automatic-install policy word: on, off or unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<&'static str>,
    /// Linux: set only when the package worker pauses installs because an earlier install's result is unresolved. Display only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unresolved: Option<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum UpdateReasonCode {
    #[cfg_attr(not(any(test, all(cotal_updater, target_os = "windows"))), allow(dead_code))]
    StatusTimeout,
    #[cfg(any(test, all(cotal_updater, target_os = "windows")))]
    AgentsRunning,
}

impl UpdateView {
    pub fn disabled() -> Self {
        Self { phase: "unconfigured", version: None, checked_at: None, downloaded: None, total: None, move_required: None, reason_code: None, policy: None, unresolved: None,
            reason: Some(if cfg!(target_os = "linux") { "This Linux build cannot update itself because installing a deb or rpm requires administrator rights. Use the matching package installer." } else { "This build cannot update itself. Use the installer to update Cotal." }.into()) }
    }
}

#[cfg(any(test, all(cotal_updater, not(target_os = "linux"))))]
#[derive(serde::Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Cache {
    pub(crate) v: u8,
    pub(crate) checked_at: u64,
    pub(crate) phase: String,
    pub(crate) reason: Option<String>,
    pub(crate) release: Option<serde_json::Value>,
}

#[cfg(any(test, all(cotal_updater, not(target_os = "linux"))))]
impl Cache {
    pub(crate) fn from_view(view: &UpdateView, release: Option<serde_json::Value>) -> Self {
        Self {
            v: 2,
            checked_at: view.checked_at.unwrap_or(0),
            phase: view.phase.into(),
            reason: view.reason.clone(),
            release,
        }
    }
}

#[cfg(test)]
#[test]
fn reason_codes_do_not_change_base_cache_bytes() {
    let mut view = UpdateView {
        phase: "failed", checked_at: Some(123), reason: Some("fixture".into()), ..UpdateView::disabled()
    };
    let release = Some(serde_json::json!({"version":"0.165.0"}));
    let base = br#"{"v":2,"checked_at":123,"phase":"failed","reason":"fixture","release":{"version":"0.165.0"}}"#;
    assert_eq!(serde_json::to_vec(&Cache::from_view(&view, release.clone())).unwrap().as_slice(), base);
    for (code, wire) in [(UpdateReasonCode::StatusTimeout, "status-timeout"), (UpdateReasonCode::AgentsRunning, "agents-running")] {
        view.reason_code = Some(code);
        assert_eq!(serde_json::to_value(&view).unwrap()["reasonCode"], wire);
        assert_eq!(serde_json::to_vec(&Cache::from_view(&view, release.clone())).unwrap().as_slice(), base);
    }
}
