use serde::{Deserialize, Serialize};
use std::net::Ipv6Addr;
use url::{Host, Url};

#[cfg(feature = "desktop")]
pub mod app;
#[cfg(feature = "desktop")]
mod announcement;
#[cfg(feature = "desktop")]
mod native_presence;
#[cfg(feature = "desktop")]
pub mod updater;
#[cfg(any(test, feature = "desktop"))]
mod full_access;
#[cfg(feature = "desktop")]
mod cloud_window;
#[cfg(any(test, feature = "desktop"))]
mod cloud_pages;

#[cfg(any(test, feature = "desktop"))]
fn in_agent_session(value: impl Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"].iter().any(|key| value(key).is_some_and(|value| !value.is_empty()))
}
#[cfg(any(test, feature = "desktop"))]
mod read_limit;
#[cfg(any(test, feature = "desktop"))]
mod request_slots;
#[cfg(any(test, feature = "desktop"))]
mod running_requests;
#[cfg(any(test, feature = "desktop"))]
mod waiting_bridge;
#[cfg(any(test, feature = "desktop"))]
mod update_view;
pub mod linux_package;
#[cfg(all(feature = "desktop", target_os = "linux"))]
mod linux_update;
#[cfg(any(test, all(feature = "desktop", target_os = "linux")))]
#[cfg_attr(not(all(feature = "desktop", target_os = "linux")), allow(dead_code))]
mod linux_update_decide;
#[cfg(any(test, all(feature = "desktop", target_os = "linux")))]
#[cfg_attr(not(all(feature = "desktop", target_os = "linux")), allow(dead_code))]
mod linux_update_read;
#[cfg(any(test, all(feature = "desktop", target_os = "linux")))]
#[cfg_attr(not(all(feature = "desktop", target_os = "linux")), allow(dead_code))]
mod linux_update_record;
#[cfg(test)]
mod linux_update_unresolved_tests;
#[cfg(test)]
mod linux_update_view_cases;
#[cfg(any(test, all(feature = "desktop", cotal_updater, not(target_os = "linux"))))]
mod update_check_time;
#[cfg(any(test, all(feature = "desktop", cotal_updater, not(target_os = "linux"))))]
mod update_run;
pub mod app_activity;
pub mod command_line;
#[cfg(any(feature = "desktop", test))]
mod terminal;
pub mod update_receipt;
pub mod presence;
pub mod first_paint;
pub mod setup_state;
#[cfg(any(test, windows))]
pub mod started_by;
#[cfg(all(windows, feature = "desktop"))]
pub mod setup_finish;
#[cfg(any(test, all(windows, feature = "desktop", cotal_updater)))]
mod setup_start;

/// The bundled Node executable name, without the platform extension.
pub const NODE_SIDECAR: &str = if cfg!(windows) { "node" } else { "cotal-node" };

/// This is a closed operation list, never a command line supplied by the webview.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "op", deny_unknown_fields)]
pub enum DesktopRequest {
    #[serde(rename = "update-policy")]
    UpdatePolicy {
        #[serde(skip_serializing_if = "Option::is_none")]
        auto: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        notify: Option<bool>,
    },
    #[serde(rename = "update-release")]
    UpdateRelease { version: String },
    /// The newest released desktop version, read from the release feed without the background service.
    #[serde(rename = "update-latest")]
    UpdateLatest {},
    #[serde(rename = "update-settings")]
    UpdateSettings {
        #[serde(skip_serializing_if = "Option::is_none")]
        auto: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        notify: Option<bool>,
    },
    #[serde(rename = "about")]
    About {
        #[serde(skip_serializing_if = "Option::is_none")]
        ownership: Option<bool>,
    },
    /// On Linux, point the shell installer's own `cotal` launcher at this app's command.
    #[serde(rename = "command-line")]
    CommandLine {},
    #[serde(rename = "status")]
    Status {},
    #[serde(rename = "status-watch")]
    StatusWatch {},
    /// The end of the background service's own log, or of one space's agent host.
    #[serde(rename = "log")]
    Log {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        space: Option<String>,
    },
    /// `acceptsPending`: the window can say that a service of another version changes over once its agents have finished.
    #[serde(rename = "install", rename_all = "camelCase")]
    Install {
        #[serde(default, deserialize_with = "deserialize_present_bool", skip_serializing_if = "Option::is_none")]
        accepts_pending: Option<bool>,
    },
    #[serde(rename = "start")]
    Start {},
    #[serde(rename = "service")]
    Service {},
    #[serde(rename = "restart")]
    Restart {
        #[serde(skip_serializing_if = "Option::is_none")]
        confirm: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agents: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run: Option<AskedRun>,
    },
    #[serde(rename = "remove-service")]
    RemoveService {
        #[serde(skip_serializing_if = "Option::is_none")]
        confirm: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agents: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run: Option<AskedRun>,
    },
    #[serde(rename = "stop")]
    Stop {
        #[serde(skip_serializing_if = "Option::is_none")]
        confirm: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agents: Option<Vec<String>>,
    },
    #[serde(rename = "name")]
    Name {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    #[serde(rename = "spaces")]
    Spaces {
        #[serde(skip_serializing_if = "Option::is_none")]
        refresh: Option<bool>,
    },
    #[serde(rename = "login")]
    Login { idp: String },
    #[serde(rename = "logout-review", rename_all = "camelCase")]
    LogoutReview {
        idp: String,
        #[serde(default, deserialize_with = "deserialize_present_bool", skip_serializing_if = "Option::is_none")]
        local_only: Option<bool>,
    },
    #[serde(rename = "logout-repair")]
    LogoutRepair { idp: String, targets: Vec<AccessTarget> },
    #[serde(rename = "logout", rename_all = "camelCase")]
    Logout {
        idp: String,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        delete_damaged_session: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stop_agents: Option<bool>,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        reviewed: Option<ReviewedLogout>,
        #[serde(default, deserialize_with = "deserialize_present_bool", skip_serializing_if = "Option::is_none")]
        local_only: Option<bool>,
    },
    #[serde(rename = "setup")]
    Setup { space: String, idp: String },
    #[serde(rename = "space-recover")]
    SpaceRecover { space: String, candidate: String, holder: String },
    /// Let the account's space have the name of an entry added by hand, as the person saw both.
    #[serde(rename = "space-replace")]
    SpaceReplace { space: String, owner: String, id: String, entry: String },
    #[serde(rename = "space-intent")]
    SpaceIntent { space: String, enabled: bool },
    #[serde(rename = "agent-stop", rename_all = "camelCase")]
    AgentStop { space: String, lifecycle_uid: String },
    #[serde(rename = "agent-terminal", rename_all = "camelCase")]
    AgentTerminal { space: String, lifecycle_uid: String },
    #[serde(rename = "connect-check")]
    ConnectCheck { space: String },
    #[serde(rename = "register")]
    Register { space: String },
    #[serde(rename = "register-again")]
    RegisterAgain { space: String },
    #[serde(rename = "service-connect")]
    Connect { space: String },
    #[serde(rename = "service-disconnect")]
    Disconnect {
        space: String,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        reviewed: Option<ReviewedDisconnect>,
    },
    #[serde(rename = "service-disconnect-review")]
    DisconnectReview { space: String },
    #[serde(rename = "service-status")]
    ServiceStatus { space: String },
    #[serde(rename = "manager-start")]
    ManagerStart { space: String },
    #[serde(rename = "agent-apps")]
    AgentApps {},
    #[serde(rename = "agent-app-install")]
    AgentAppInstall {
        name: String,
        #[serde(default, deserialize_with = "deserialize_present_bool", skip_serializing_if = "Option::is_none")]
        replace: Option<bool>,
    },
    #[serde(rename = "agent-app-update")]
    AgentAppUpdate { name: String },
    #[serde(rename = "agent-app-remove")]
    AgentAppRemove { name: String },
    #[serde(rename = "agent-app-sign-in")]
    AgentAppSignIn { name: String },
    #[serde(rename = "agent-app-sign-out")]
    AgentAppSignOut {
        name: String,
        #[serde(default, deserialize_with = "deserialize_present_bool", skip_serializing_if = "Option::is_none")]
        check: Option<bool>,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        stop: Option<Vec<AppSignOutTarget>>,
    },
    /// Cancels a waiting service sign-in by the attempt the service named on its first progress frame.
    #[serde(rename = "agent-app-sign-in-cancel")]
    AgentAppSignInCancel { attempt: String },
    #[serde(rename = "agent-app-setup")]
    AgentAppSetup {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        space: Option<String>,
    },
    #[serde(rename = "repair-plan")]
    RepairPlan {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        space: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handover: Option<Handover>,
    },
    /// The choice about Full access for Claude Code: a look, Never, or the end of the Allowed decision that `record` names. A form that would
    /// allow anything doesn't exist here. The window's own question does that (`full_access.rs`).
    #[serde(rename = "full-access")]
    FullAccess {
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        choice: Option<String>,
        #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
        record: Option<String>,
    },
    #[serde(rename = "repair-apply")]
    RepairApply {
        digest: String,
        consent: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        space: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handover: Option<Handover>,
    },
}

/// The version an installed update hands the background service over to, and the deadline (epoch ms) the session set.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Handover {
    pub target: String,
    pub until: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppSignOutTarget {
    space: String,
    lifecycle_uid: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum AccessKind { File, Folder }

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccessTarget {
    path: String,
    kind: AccessKind,
    from: String,
    to: String,
}

impl AccessTarget {
    fn valid(&self) -> bool {
        let path = &self.path;
        if path.is_empty() || path.len() > 4096 || path.chars().any(|c| c.is_control() || c == '\\')
            || matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
            || path != "." && path.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return false;
        }
        let mode = |value: &str| {
            if value.len() != 4 || !value.bytes().all(|c| (b'0'..=b'7').contains(&c)) { return None; }
            u16::from_str_radix(value, 8).ok()
        };
        matches!((mode(&self.from), mode(&self.to)), (Some(from), Some(to))
            if from != to && (from & to) == from && ((from ^ to) & !0o700) == 0)
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum LogoutMode { Ordinary, Local, LocalOnly }

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
enum LogoutAccount { SignedIn { owner: String }, Absent {} }

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewedLogout {
    idp: String,
    mode: LogoutMode,
    account: LogoutAccount,
    spaces: Vec<ReviewedSpace>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ReviewedSpace {
    space: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    agents: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewedDisconnect {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    agents: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_present", skip_serializing_if = "Option::is_none")]
    custody: Option<String>,
}

/// Which run of the background service the person was asked about: the one that answered then, or none.
#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum AskedRun {
    Run(ServiceRun),
    None(NoRun),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceRun {
    version: String,
    pid: u32,
    started_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub enum NoRun {
    #[serde(rename = "none")]
    None,
}

impl AskedRun {
    fn valid(&self) -> bool {
        match self {
            Self::None(_) => true,
            Self::Run(run) => !run.version.is_empty() && run.version.len() <= 64 && run.pid > 0 && !run.started_at.is_empty() && run.started_at.len() <= 40,
        }
    }
}

fn validate_reviewed_agents(agents: &[String]) -> Result<(), String> {
    let mut ids = std::collections::HashSet::new();
    if agents.iter().any(|id| id.is_empty() || id.len() > 128
        || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') || !ids.insert(id)) {
        return Err("Invalid agent ids in review.".into());
    }
    Ok(())
}

impl ReviewedLogout {
    fn validate(&self) -> Result<(), String> {
        let provider = browser_url(&self.idp)?;
        let normalized = provider.origin().ascii_serialization() + provider.path().trim_end_matches('/');
        if self.idp != normalized || provider.query().is_some() || provider.fragment().is_some() {
            return Err("Invalid provider in sign-out review.".into());
        }
        match &self.account {
            LogoutAccount::SignedIn { owner } if owner.len() != 64 || !owner.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) => {
                return Err("Invalid account in sign-out review.".into());
            }
            _ => {}
        }
        let mut spaces = std::collections::HashSet::new();
        for row in &self.spaces {
            DesktopRequest::ConnectCheck { space: row.space.clone() }.validate()?;
            if !spaces.insert(&row.space) { return Err("Duplicate space in sign-out review.".into()); }
            if let Some(agents) = &row.agents {
                validate_reviewed_agents(agents)?;
            }
        }
        Ok(())
    }
}

fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

// Omission means no option was sent. An explicit null is not a boolean.
fn deserialize_present_bool<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    bool::deserialize(deserializer).map(Some)
}

impl DesktopRequest {
    #[cfg(all(feature = "updater-e2e", any(test, feature = "desktop")))]
    fn operation_name(&self) -> &'static str {
        match self {
            Self::UpdatePolicy { .. } => "update-policy",
            Self::UpdateRelease { .. } => "update-release",
            Self::UpdateLatest {} => "update-latest",
            Self::UpdateSettings { .. } => "update-settings",
            Self::About { .. } => "about",
            Self::CommandLine {} => "command-line",
            Self::Status {} => "status",
            Self::StatusWatch {} => "status-watch",
            Self::Log { .. } => "log",
            Self::Install { .. } => "install",
            Self::Start {} => "start",
            Self::Service {} => "service",
            Self::Restart { .. } => "restart",
            Self::RemoveService { .. } => "remove-service",
            Self::Stop { .. } => "stop",
            Self::Name { .. } => "name",
            Self::Spaces { .. } => "spaces",
            Self::Login { .. } => "login",
            Self::LogoutReview { .. } => "logout-review",
            Self::LogoutRepair { .. } => "logout-repair",
            Self::Logout { .. } => "logout",
            Self::Setup { .. } => "setup",
            Self::SpaceRecover { .. } => "space-recover",
            Self::SpaceReplace { .. } => "space-replace",
            Self::SpaceIntent { .. } => "space-intent",
            Self::AgentStop { .. } => "agent-stop",
            Self::AgentTerminal { .. } => "agent-terminal",
            Self::ConnectCheck { .. } => "connect-check",
            Self::Register { .. } => "register",
            Self::RegisterAgain { .. } => "register-again",
            Self::Connect { .. } => "service-connect",
            Self::Disconnect { .. } => "service-disconnect",
            Self::DisconnectReview { .. } => "service-disconnect-review",
            Self::ServiceStatus { .. } => "service-status",
            Self::ManagerStart { .. } => "manager-start",
            Self::AgentApps { .. } => "agent-apps",
            Self::AgentAppInstall { .. } => "agent-app-install",
            Self::AgentAppUpdate { .. } => "agent-app-update",
            Self::AgentAppRemove { .. } => "agent-app-remove",
            Self::AgentAppSignIn { .. } => "agent-app-sign-in",
            Self::AgentAppSignOut { .. } => "agent-app-sign-out",
            Self::AgentAppSignInCancel { .. } => "agent-app-sign-in-cancel",
            Self::AgentAppSetup { .. } => "agent-app-setup",
            Self::RepairPlan { .. } => "repair-plan",
            Self::RepairApply { .. } => "repair-apply",
            Self::FullAccess { .. } => "full-access",
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Stop { confirm, agents } => match (confirm, agents) {
                (None, None) => {},
                (Some(true), Some(names)) if names.iter().all(|name| !name.is_empty() && name.encode_utf16().count() <= 512) => {},
                _ => return Err("Invalid background service confirmation.".into()),
            },
            // The yes names the run it is for, so that the service can tell another one that took its place.
            Self::Restart { confirm, agents, run } => match (confirm, agents, run) {
                (None, None, None) => {},
                (Some(true), Some(names), Some(run)) if run.valid() && names.iter().all(|name| !name.is_empty() && name.encode_utf16().count() <= 512) => {},
                _ => return Err("Invalid background service confirmation.".into()),
            },
            Self::RemoveService { confirm, agents, run } => match (confirm, agents, run) {
                (Some(true), Some(names), Some(run)) if run.valid() && names.iter().all(|name| !name.is_empty() && name.encode_utf16().count() <= 512) => {},
                _ => return Err("Invalid background service removal confirmation.".into()),
            },
            Self::FullAccess { choice, record } => match (choice.as_deref(), record) {
                (None | Some("never"), None) => {},
                (Some("undecided"), Some(record)) if record.len() == 64 && record.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) => {},
                _ => return Err("Invalid Full access choice.".into()),
            },
            Self::SpaceRecover { space, candidate, holder } => {
                Self::ConnectCheck { space: space.clone() }.validate()?;
                if candidate.len() != 64 || !candidate.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) || holder.len() > 2048 {
                    return Err("Invalid custody recovery.".into());
                }
                browser_url(holder)?;
            }
            Self::SpaceReplace { space, owner, id, entry } => {
                Self::ConnectCheck { space: space.clone() }.validate()?;
                let digest = |value: &String| value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
                if !digest(owner) || !digest(entry) || id.is_empty() || id.len() > 256 {
                    return Err("Invalid space replacement.".into());
                }
            }
            Self::Install { accepts_pending: Some(false) } => return Err("Invalid install request.".into()),
            Self::UpdatePolicy { auto: Some(_), notify: Some(_) } => {
                return Err("Update one preference at a time.".into());
            }
            Self::UpdateRelease { version } => {
                let parts: Vec<_> = version.split('.').collect();
                if parts.len() != 3 || parts.iter().any(|part| part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit())) || version.len() > 64 {
                    return Err("Invalid release version.".into());
                }
            }
            Self::Login { idp } | Self::LogoutReview { idp, .. } | Self::LogoutRepair { idp, .. } | Self::Logout { idp, .. } | Self::Setup { idp, .. } => {
                let u = browser_url(idp)?;
                if u.query().is_some() || u.fragment().is_some() {
                    return Err("A provider URL cannot contain a query or fragment.".into());
                }
            }
            Self::Log { space: Some(space) } | Self::RepairPlan { space: Some(space), .. } | Self::RepairApply { space: Some(space), .. } => {
                Self::ConnectCheck { space: space.clone() }.validate()?;
            }
            Self::SpaceIntent { space, .. }
            | Self::AgentStop { space, .. }
            | Self::AgentTerminal { space, .. }
            | Self::ConnectCheck { space }
            | Self::Register { space }
            | Self::RegisterAgain { space }
            | Self::Connect { space }
            | Self::Disconnect { space, .. }
            | Self::DisconnectReview { space }
            | Self::ServiceStatus { space }
            | Self::ManagerStart { space } => {
                if space.is_empty()
                    || space.len() > 64
                    || !space
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                {
                    return Err("Invalid space name.".into());
                }
            }
            _ => {}
        }
        if let Self::Setup { space, .. } = self {
            Self::ConnectCheck { space: space.clone() }.validate()?;
        }
        if let Self::AgentStop { lifecycle_uid, .. } | Self::AgentTerminal { lifecycle_uid, .. } = self {
            validate_reviewed_agents(std::slice::from_ref(lifecycle_uid))?;
        }
        if let Self::Disconnect { reviewed: Some(reviewed), .. } = self {
            if serde_json::to_vec(self).map_err(|_| "The removal request could not be encoded.")?.len() >= 64 * 1024 {
                return Err("The removal request is too large.".into());
            }
            if let Some(agents) = &reviewed.agents { validate_reviewed_agents(agents)?; }
            if let Some(custody) = &reviewed.custody {
                if custody.len() != 64 || !custody.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
                    return Err("Invalid custody in space removal review.".into());
                }
            }
        }
        if let Self::Disconnect { provider: Some(provider), .. } = self {
            let url = browser_url(provider)?;
            if provider.len() > 2048 || url.query().is_some() || url.fragment().is_some() {
                return Err("Invalid provider in space removal request.".into());
            }
        }
        if let Self::Logout { delete_damaged_session: Some(digest), stop_agents, reviewed, local_only, .. } = self {
            if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                || stop_agents.is_some() || reviewed.is_some() || local_only.is_some() {
                return Err("Invalid damaged sign-in deletion request.".into());
            }
        }
        if let Self::Logout { reviewed: Some(reviewed), .. } = self {
            // Same line limit as the bundled command's stdin reader, including its newline.
            if serde_json::to_vec(self).map_err(|_| "The sign-out request could not be encoded.")?.len() >= 64 * 1024 {
                return Err("The sign-out request is too large.".into());
            }
            reviewed.validate()?;
        }
        if let Self::LogoutRepair { targets, .. } = self {
            let mut paths = std::collections::HashSet::new();
            if targets.is_empty() || targets.iter().any(|target| !target.valid() || !paths.insert(&target.path))
                || serde_json::to_vec(self).map_err(|_| "The file access request could not be encoded.")?.len() >= 64 * 1024 {
                return Err("Invalid file access request.".into());
            }
        }
        // The bridge owns installer selection; the webview can only name an app and consent to replacing Codex.
        if let Self::AgentAppInstall { name, .. } | Self::AgentAppUpdate { name } | Self::AgentAppRemove { name } | Self::AgentAppSignIn { name } | Self::AgentAppSetup { name, .. } = self {
            let bytes = name.as_bytes();
            if bytes.is_empty()
                || bytes.len() > 64
                || !bytes[0].is_ascii_alphanumeric()
                || !bytes.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
            {
                return Err("Invalid application name.".into());
            }
        }
        if let Self::AgentAppSetup { space: Some(space), .. } = self {
            Self::ConnectCheck { space: space.clone() }.validate()?;
        }
        if let Self::AgentAppSignOut { name, check, stop } = self {
            if !matches!(name.as_str(), "claude" | "codex") || !matches!((check, stop), (Some(true), None) | (None, Some(_))) {
                return Err("Invalid application sign-out.".into());
            }
            if serde_json::to_vec(self).map_err(|_| "The sign-out request could not be encoded.")?.len() >= 64 * 1024 {
                return Err("The sign-out request is too large.".into());
            }
            if let Some(targets) = stop {
                let mut seen = std::collections::HashSet::new();
                if targets.len() > 256 { return Err("Too many agents in the sign-out review.".into()); }
                for target in targets {
                    Self::AgentStop { space: target.space.clone(), lifecycle_uid: target.lifecycle_uid.clone() }.validate()?;
                    if !seen.insert((&target.space, &target.lifecycle_uid)) { return Err("Duplicate agent in the sign-out review.".into()); }
                }
            }
        }
        // Only the attempt form the service mints: 22 characters of A-Z, a-z, 0-9, `_` or `-`.
        if let Self::AgentAppSignInCancel { attempt } = self {
            if attempt.len() != 22 || !attempt.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') {
                return Err("Invalid sign-in attempt.".into());
            }
        }
        if let Self::AgentAppInstall { name, replace: Some(replace) } = self {
            if name != "codex" || !replace {
                return Err("Invalid Codex replacement consent.".into());
            }
        }
        if let Self::RepairApply { digest, consent, .. } = self {
            if digest.len() != 64
                || !digest.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                || consent.len() > 4 + (consent.iter().any(|item| item == "fix-file-access") as usize)
                || !consent.iter().all(|item| matches!(item.as_str(), "takeover" | "start-stopped" | "remove-old-registration" | "replace-service-registration" | "fix-file-access"))
            {
                return Err("Invalid repair approval.".into());
            }
        }
        Ok(())
    }

    pub fn is_watch(&self) -> bool {
        matches!(self, Self::StatusWatch {})
    }

    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn check_window(&self, label: &str, value: impl Fn(&str) -> Option<std::ffi::OsString>) -> Result<(), String> {
        let (doing, page) = match self {
            Self::AgentAppSignOut { .. } => ("sign out", "Agent apps"),
            Self::SpaceReplace { .. } => ("use that space", "Home"),
            _ => return Ok(()),
        };
        if in_agent_session(value) { return Err(format!("Cotal was opened from an agent's session. Quit Cotal and open it yourself to {doing}.")); }
        if label != "main" { return Err(format!("Use {page} in Cotal's main window.")); }
        Ok(())
    }

    /// The bridge refuses these unless the app says that they came from its main window.
    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn main_window_only(&self) -> bool {
        matches!(self, Self::AgentAppSignOut { .. } | Self::SpaceReplace { .. })
    }

    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn is_ownership_observation(&self) -> bool {
        matches!(self, Self::About { ownership: Some(true) })
    }

    /// Reads answer quickly and share a few slots. Everything else is something the person started: it runs in the background for
    /// as long as it needs, and holds nothing that a read or another action waits for.
    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn is_read(&self) -> bool {
        matches!(self, Self::UpdatePolicy { .. } | Self::UpdateRelease { .. } | Self::UpdateLatest {} | Self::UpdateSettings { .. } | Self::About { .. }
            | Self::CommandLine {} | Self::Status {} | Self::StatusWatch {} | Self::Log { .. } | Self::Service {} | Self::Name { .. } | Self::Spaces { .. }
            | Self::FullAccess { choice: None, .. } | Self::LogoutReview { .. } | Self::ConnectCheck { .. } | Self::DisconnectReview { .. } | Self::ServiceStatus { .. } | Self::AgentApps { .. } | Self::AgentAppSignOut { check: Some(true), .. } | Self::RepairPlan { .. })
    }

    /// Reads that leave everything as it was, so one that is given up is as good as never sent.
    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn changes_nothing(&self) -> bool {
        match self {
            Self::UpdatePolicy { auto, notify } | Self::UpdateSettings { auto, notify } => auto.is_none() && notify.is_none(),
            Self::Name { name } => name.is_none(),
            Self::Spaces { refresh } => *refresh != Some(true),
            Self::CommandLine {} => false,
            _ => self.is_read(),
        }
    }

    /// The bridge ends these itself when the person stops them: an installer or a sign-in page is still running elsewhere. Stopping any
    /// other request ends the bridge.
    #[cfg(any(test, feature = "desktop"))]
    pub(crate) fn stops_itself(&self) -> bool {
        matches!(self, Self::Install { .. } | Self::Login { .. } | Self::Setup { .. } | Self::AgentAppInstall { .. } | Self::AgentAppUpdate { .. }
            | Self::AgentAppRemove { .. } | Self::AgentAppSignIn { .. } | Self::AgentAppSignOut { stop: Some(_), .. } | Self::AgentAppSetup { .. })
    }

    pub fn timeout_seconds(&self) -> u64 {
        // An installer may run for 15 minutes and a browser sign-in for 10; the service stops either first.
        if matches!(self, Self::Login { .. } | Self::Setup { .. } | Self::ManagerStart { .. } | Self::AgentAppInstall { .. } | Self::AgentAppUpdate { .. } | Self::AgentAppRemove { .. } | Self::AgentAppSignIn { .. } | Self::AgentAppSignOut { .. } | Self::AgentAppSetup { .. } | Self::RepairApply { .. } | Self::Restart { .. } | Self::RemoveService { .. }) {
            1200
        } else if matches!(self, Self::Stop { .. }) {
            300
        } else {
            150
        }
    }
}

/// Only web URLs reach the operating-system opener. Never file, custom protocol or credentials.
pub fn browser_url(value: &str) -> Result<Url, String> {
    if value.len() > 4096 {
        return Err("The browser URL is too long.".into());
    }
    let u = Url::parse(value).map_err(|_| "Invalid browser URL.".to_string())?;
    let loopback = matches!(u.host(), Some(Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(u.host(), Some(Host::Ipv6(ip)) if ip == Ipv6Addr::LOCALHOST);
    if !u.username().is_empty()
        || u.password().is_some()
        || u.host().is_none()
        || !(u.scheme() == "https" || (u.scheme() == "http" && loopback))
    {
        return Err(
            "Use an HTTPS page or a literal loopback HTTP address, without credentials.".into(),
        );
    }
    Ok(u)
}

/// The stock daemon receives OS integration variables, never a terminal's agent/provider secrets.
pub fn daemon_env_key(key: &str) -> bool {
    if cfg!(windows) && (key.eq_ignore_ascii_case("COTAL_CODEX_BIN") || key.eq_ignore_ascii_case("CODEX_HOME")) { return true; }
    matches!(
        key.to_ascii_uppercase().as_str(),
        "PATH"
            | "HOME"
            | "USER"
            | "LOGNAME"
            | "LANG"
            | "LANGUAGE"
            | "LC_ALL"
            | "LC_CTYPE"
            | "XDG_RUNTIME_DIR"
            | "XDG_CONFIG_HOME"
            | "XDG_DATA_HOME"
            | "XDG_CACHE_HOME"
            | "XDG_STATE_HOME"
            | "DBUS_SESSION_BUS_ADDRESS"
            | "DISPLAY"
            | "WAYLAND_DISPLAY"
            | "SYSTEMROOT"
            | "WINDIR"
            | "USERPROFILE"
            | "LOCALAPPDATA"
            | "APPDATA"
            | "TEMP"
            | "TMP"
            | "COMSPEC"
            | "PATHEXT"
            | "NUMBER_OF_PROCESSORS"
            | "PROCESSOR_ARCHITECTURE"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_app_sign_out_refuses_either_agent_session_marker() {
        let req = DesktopRequest::AgentAppSignOut { name: "claude".into(), check: None, stop: Some(vec![]) };
        for marker in ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"] {
            assert!(req.check_window("main", |key| (key == marker).then(|| "fixture".into())).unwrap_err().contains("agent's session"), "{marker}");
        }
        assert!(req.check_window("main", |_| None).is_ok());
        assert!(req.check_window("other", |_| None).is_err());
    }

    #[test]
    fn space_replacement_takes_what_was_shown_from_the_main_window_only() {
        let ask = |owner: &str, id: &str, entry: &str| DesktopRequest::SpaceReplace { space: "team".into(), owner: owner.into(), id: id.into(), entry: entry.into() };
        let (owner, entry) = ("a".repeat(64), "b".repeat(64));
        for (req, valid) in [
            (ask(&owner, "space-1", &entry), true),
            (ask("local", "space-1", &entry), false),
            (ask(&owner, "", &entry), false),
            (ask(&owner, &"x".repeat(257), &entry), false),
            (ask(&owner, "space-1", &"B".repeat(64)), false),
        ] {
            assert_eq!(req.validate().is_ok(), valid, "{req:?}");
        }
        let req = ask(&owner, "space-1", &entry);
        for marker in ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE"] {
            assert!(req.check_window("main", |key| (key == marker).then(|| "fixture".into())).unwrap_err().contains("agent's session"), "{marker}");
        }
        assert!(req.check_window("main", |_| None).is_ok());
        assert!(req.check_window("other", |_| None).is_err());
        assert!(req.main_window_only() && !req.is_read() && !req.stops_itself());
    }

    #[test]
    fn agent_app_sign_out_takes_only_a_look_or_a_named_confirmation() {
        for input in [
            r#"{"op":"agent-app-sign-out","name":"claude","check":true}"#,
            r#"{"op":"agent-app-sign-out","name":"codex","stop":[]}"#,
            r#"{"op":"agent-app-sign-out","name":"codex","stop":[{"space":"team","lifecycleUid":"uid-writer"}]}"#,
        ] {
            let request = serde_json::from_str::<DesktopRequest>(input).unwrap();
            assert!(request.validate().is_ok(), "{input}");
            assert_eq!(serde_json::to_value(request).unwrap(), serde_json::from_str::<serde_json::Value>(input).unwrap());
        }
        let stop = |uid: &str| format!(r#"{{"op":"agent-app-sign-out","name":"codex","stop":[{{"space":"team","lifecycleUid":"{uid}"}}]}}"#);
        assert!(serde_json::from_str::<DesktopRequest>(&stop(&"a".repeat(128))).unwrap().validate().is_ok());
        let plain = |op: &str, uid: &str| format!(r#"{{"op":"{op}","space":"team","lifecycleUid":"{uid}"}}"#);
        for input in [
            r#"{"op":"agent-app-sign-out","name":"claude"}"#.to_string(),
            r#"{"op":"agent-app-sign-out","name":"claude","check":true,"stop":null}"#.to_string(),
            r#"{"op":"agent-app-sign-out","name":"claude","stop":null}"#.to_string(),
            stop(""), stop("a/b"), stop("a b"), stop(&"a".repeat(129)),
            plain("agent-stop", ""), plain("agent-stop", "a/b"), plain("agent-terminal", &"a".repeat(129)),
        ] {
            assert!(serde_json::from_str::<DesktopRequest>(&input).map_or(true, |request| request.validate().is_err()), "{input}");
        }
    }

    #[test]
    fn native_app_version_uses_the_package_info_without_the_bridge() {
        // Windows checks the source out with CRLF line ends.
        let source = include_str!("app.rs").replace("\r\n", "\n");
        assert!(source.contains("fn app_version(app: AppHandle) -> String {\n    app.package_info().version.to_string()\n}"));
        assert!(source.contains("            app_version,"));
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["version"], "../../bin/package.json");
    }
    #[test]
    fn runtime_sidecar_matches_bundle_configuration() {
        let config: serde_json::Value = serde_json::from_str(if cfg!(windows) {
            include_str!("../tauri.windows.conf.json")
        } else {
            include_str!("../tauri.conf.json")
        })
        .unwrap();
        assert_eq!(
            config["bundle"]["externalBin"],
            serde_json::json!([format!("binaries/{NODE_SIDECAR}")])
        );
    }
    #[test]
    fn custody_recovery_validates_the_candidate_and_holder() {
        for (candidate, holder, valid) in [
            ("b".repeat(64), "https://example.test/api/auth", true),
            ("B".repeat(64), "https://example.test/api/auth", false),
            ("b".repeat(64), "file:///tmp/auth", false),
        ] {
            assert_eq!(DesktopRequest::SpaceRecover { space: "team".into(), candidate, holder: holder.into() }.validate().is_ok(), valid);
        }
    }
    #[test]
    fn background_service_stop_accepts_only_plain_stop_or_named_confirmation() {
        for input in [r#"{"op":"stop"}"#, r#"{"op":"stop","confirm":true,"agents":[]}"#, r#"{"op":"stop","confirm":true,"agents":["alpha","beta"]}"#] {
            let request = serde_json::from_str::<DesktopRequest>(input).unwrap();
            assert!(request.validate().is_ok());
            assert_eq!(serde_json::to_value(request).unwrap(), serde_json::from_str::<serde_json::Value>(input).unwrap());
        }
        for input in [r#"{"op":"stop","force":true}"#, r#"{"op":"stop","confirm":false}"#, r#"{"op":"stop","confirm":true}"#, r#"{"op":"stop","agents":["alpha"]}"#, r#"{"op":"stop","confirm":true,"agents":[""]}"#] {
            assert!(serde_json::from_str::<DesktopRequest>(input).map_or(true, |request| request.validate().is_err()), "{input}");
        }
    }
    #[test]
    fn register_again_accepts_only_a_space_name() {
        let input = r#"{"op":"register-again","space":"team"}"#;
        let request = serde_json::from_str::<DesktopRequest>(input).unwrap();
        assert!(request.validate().is_ok());
        assert_eq!(serde_json::to_value(request).unwrap(), serde_json::from_str::<serde_json::Value>(input).unwrap());
        for input in [r#"{"op":"register-again","space":"../team"}"#, r#"{"op":"register-again","space":"team","requestId":"foreign"}"#] {
            assert!(serde_json::from_str::<DesktopRequest>(input).map_or(true, |request| request.validate().is_err()));
        }
    }
    #[test]
    fn only_closed_requests_are_admitted() {
        let status = serde_json::from_str::<DesktopRequest>(r#"{"op":"status"}"#).unwrap();
        assert!(!status.is_watch());
        let watch = serde_json::from_str::<DesktopRequest>(r#"{"op":"status-watch"}"#).unwrap();
        assert!(watch.is_watch());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"log"}"#).is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"log","path":"/foreign"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"log","limit":1000000}"#).is_err());
        assert!(DesktopRequest::Log { space: None }.validate().is_ok());
        assert_eq!(serde_json::to_value(DesktopRequest::Log { space: None }).unwrap(), serde_json::json!({"op": "log"}));
        let space_log = serde_json::from_str::<DesktopRequest>(r#"{"op":"log","space":"team"}"#).unwrap();
        assert!(space_log.validate().is_ok());
        assert_eq!(serde_json::to_value(space_log).unwrap(), serde_json::json!({"op": "log", "space": "team"}));
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"log","space":"../team"}"#).unwrap().validate().is_err());
        // The window's own tests hold every request it sends against the same list (test/stage.ts).
        let sent: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../test/window-requests.json")).unwrap();
        assert!(sent.len() > 40, "{}", sent.len());
        // Its stand-in answers a stopped request by these two lists.
        let stops: serde_json::Value = serde_json::from_str(include_str!("../../test/window-stops.json")).unwrap();
        let listed = |list: &str, body: &serde_json::Value| stops[list].as_array().unwrap().contains(body);
        assert_eq!(sent.iter().filter(|body| listed("reads", body) || listed("stopsItself", body)).count(), stops["reads"].as_array().unwrap().len() + stops["stopsItself"].as_array().unwrap().len());
        for body in sent {
            let request: DesktopRequest = serde_json::from_value(body.clone()).unwrap_or_else(|error| panic!("{body}: {error}"));
            request.validate().unwrap_or_else(|error| panic!("{body}: {error}"));
            assert_eq!((request.changes_nothing(), request.stops_itself()), (listed("reads", &body), listed("stopsItself", &body)), "{body}");
            assert_eq!(serde_json::to_value(request).unwrap(), body);
        }
        for op in ["agent-app-update", "agent-app-remove"] {
            let extra = serde_json::json!({"op": op, "name": "codex", "path": "elsewhere"});
            assert!(serde_json::from_value::<DesktopRequest>(extra).is_err());
            let bad_name = serde_json::json!({"op": op, "name": "../codex"});
            assert!(serde_json::from_value::<DesktopRequest>(bad_name).unwrap().validate().is_err());
        }
        let record = "a".repeat(64);
        for allows in [r#"{"op":"full-access","choice":"allowed"}"#.to_string(), format!(r#"{{"op":"full-access","choice":"allowed","record":"{record}"}}"#), r#"{"op":"full-access","choice":"undecided"}"#.into(), format!(r#"{{"op":"full-access","choice":"never","record":"{record}"}}"#), format!(r#"{{"op":"full-access","record":"{record}"}}"#)] {
            assert!(serde_json::from_str::<DesktopRequest>(&allows).unwrap().validate().is_err(), "{allows}");
        }
        assert!(serde_json::from_str::<DesktopRequest>(&format!(r#"{{"op":"full-access","choice":"undecided","record":"{record}","ticket":"any"}}"#)).is_err());
        for nothing in [r#"{"op":"full-access","choice":null}"#, r#"{"op":"full-access","choice":"never","record":null}"#] {
            assert!(serde_json::from_str::<DesktopRequest>(nothing).is_err(), "{nothing}: a field that is there says something");
        }
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"install","acceptsPending":false}"#).unwrap().validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"install","acceptsPending":null}"#).is_err());
        let start = serde_json::from_str::<DesktopRequest>(r#"{"op":"start"}"#).unwrap();
        assert!(start.validate().is_ok());
        assert_eq!(serde_json::to_value(start).unwrap(), serde_json::json!({"op": "start"}));
        let manager_start = serde_json::from_str::<DesktopRequest>(r#"{"op":"manager-start","space":"team"}"#).unwrap();
        assert!(manager_start.validate().is_ok());
        assert_eq!(serde_json::to_value(manager_start).unwrap(), serde_json::json!({"op":"manager-start","space":"team"}));
        let service = serde_json::from_str::<DesktopRequest>(r#"{"op":"service"}"#).unwrap();
        assert!(service.validate().is_ok());
        let remove = serde_json::from_str::<DesktopRequest>(r#"{"op":"remove-service"}"#).unwrap();
        assert!(remove.validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"restart"}"#).unwrap().validate().is_ok());
        for op in ["restart", "remove-service"] {
            let asked = |run: &str| serde_json::from_str::<DesktopRequest>(&format!(r#"{{"op":"{op}","confirm":true,"agents":["alpha"]{run}}}"#)).map(|request| (request.validate().is_ok(), serde_json::to_value(request).unwrap()));
            for run in [r#","run":"none""#, r#","run":{"version":"0.231.0","pid":7,"startedAt":"2026-12-25T20:00:00.000Z"}"#] {
                let (valid, forwarded) = asked(run).unwrap();
                assert!(valid, "{op}{run}");
                assert_eq!(forwarded, serde_json::from_str::<serde_json::Value>(&format!(r#"{{"op":"{op}","confirm":true,"agents":["alpha"]{run}}}"#)).unwrap());
            }
            // A yes that names no run, or not a whole one, goes no further.
            for run in ["", r#","run":null"#, r#","run":{"version":"0.231.0","pid":0,"startedAt":"2026-12-25T20:00:00.000Z"}"#] {
                assert!(!asked(run).unwrap().0, "{op}{run}");
            }
            for run in [r#","run":"any""#, r#","run":{"version":"0.231.0","pid":7}"#, r#","run":{"version":"0.231.0","pid":7,"startedAt":"","more":1}"#] {
                assert!(asked(run).is_err(), "{op}{run}");
            }
        }
        for input in [
            r#"{"op":"remove-service","path":"/tmp/foreign"}"#,
            r#"{"op":"service","path":"/tmp/foreign"}"#,
            r#"{"op":"exec","command":"sh"}"#,
            r#"{"op":"status","args":[]}"#,
            r#"{"op":"status-watch","args":[]}"#,
            r#"{"op":"install","path":"/tmp/foreign"}"#,
            r#"{"op":"start","path":"/tmp/foreign"}"#,
            r#"{"op":"setup","space":"team","idp":"https://example.com","PATH":"/foreign"}"#,
            r#"{"op":"setup","space":"team","idp":"https://example.com","command":"sh"}"#,
            r#"{"op":"agent-app-install","name":"claude","script":"https://example.com/x.sh"}"#,
            r#"{"op":"agent-app-install"}"#,
            r#"{"op":"agent-app-install","name":"codex","replace":null}"#,
            r#"{"op":"agent-app-sign-in","name":"claude","args":["auth","login"]}"#,
            r#"{"op":"agent-app-sign-in","name":"codex","replace":true}"#,
            r#"{"op":"agent-apps","path":"/foreign"}"#,
        ] {
            assert!(serde_json::from_str::<DesktopRequest>(input).is_err());
        }
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"logout","idp":"https://example.com/api/auth"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"logout","idp":"https://example.com/api/auth","stopAgents":true}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"logout","idp":"https://example.com/api/auth","stopAgents":"yes"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"logout","idp":"https://example.com/api/auth","local":true}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-apps"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","path":"/foreign"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","space":"team"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","space":"/foreign"}"#).unwrap().validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","handover":{"target":"0.198.0","until":1800000000000}}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","handover":{"target":"0.198.0","until":1,"path":"/foreign"}}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"repair-plan","handover":{"target":"0.198.0","until":-1}}"#).is_err());
        let digest = "a".repeat(64);
        for (consent, valid) in [(vec![], true), (vec!["takeover"], true), (vec!["takeover", "start-stopped"], true), (vec!["remove-old-registration"], true), (vec!["replace-service-registration"], true), (vec!["uninstall"], false), (vec!["takeover"; 5], false)] {
            let request = DesktopRequest::RepairApply { digest: digest.clone(), consent: consent.iter().map(|item| item.to_string()).collect(), space: None, handover: None };
            assert_eq!(request.validate().is_ok(), valid, "{consent:?}");
        }
        assert!(DesktopRequest::RepairApply { digest: "A".repeat(64), consent: vec![], space: None, handover: None }.validate().is_err());
        assert!(DesktopRequest::RepairApply { digest: "a".repeat(63), consent: vec![], space: None, handover: None }.validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-apps","refresh":true}"#).is_err());
        let replace = serde_json::json!({"op": "agent-app-install", "name": "codex", "replace": true});
        let request: DesktopRequest = serde_json::from_value(replace.clone()).unwrap();
        assert!(request.validate().is_ok());
        assert_eq!(serde_json::to_value(request).unwrap(), replace);
        for (name, replace) in [("codex", false), ("claude", true)] {
            assert!(DesktopRequest::AgentAppInstall { name: name.into(), replace: Some(replace) }.validate().is_err());
        }
        for (name, valid) in [("claude", true), ("connector-2", true), ("", false), ("-x", false), ("Claude", false), ("a b", false), ("../x", false), (&"a".repeat(65)[..], false)] {
            assert_eq!(DesktopRequest::AgentAppInstall { name: name.into(), replace: None }.validate().is_ok(), valid, "{name}");
            assert_eq!(DesktopRequest::AgentAppSignIn { name: name.into() }.validate().is_ok(), valid, "{name}");
        }
        // A cancel names only the attempt form the service mints, and waits at least as long as the bridge's 90 s.
        for (attempt, valid) in [("aaaaaaaaaaaaaaaaaaaaaa", true), ("A0_-zZ9aaaaaaaaaaaaaaa", true), (&"a".repeat(21)[..], false), (&"a".repeat(23)[..], false),
            ("aaaaaaaaaaaaaaaaaaaaa.", false), ("aaaaaaaaaaaaaaaaaaaaa é", false), ("", false)] {
            assert_eq!(DesktopRequest::AgentAppSignInCancel { attempt: attempt.into() }.validate().is_ok(), valid, "{attempt}");
        }
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-sign-in-cancel","attempt":"aaaaaaaaaaaaaaaaaaaaaa","name":"claude"}"#).is_err());
        assert!(DesktopRequest::AgentAppSignInCancel { attempt: "a".repeat(22) }.timeout_seconds() >= 90);
        for (space, idp, valid) in [
            ("team", "https://example.com/api/auth", true),
            ("a b", "https://example.com", false),
            ("team", "file:///tmp/auth", false),
            ("team", "https://example.com?token=x", false),
        ] {
            assert_eq!(DesktopRequest::Setup { space: space.into(), idp: idp.into() }.validate().is_ok(), valid);
        }
        assert!(DesktopRequest::Connect {
            space: "--help".into()
        }
        .validate()
        .is_ok());
        assert!(DesktopRequest::Connect {
            space: "a b".into()
        }
        .validate()
        .is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy"}"#).is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy","auto":false}"#).is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy","notify":false}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy","auto":true,"notify":false}"#).unwrap().validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy","auto":"off"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-policy","path":"/foreign"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-settings","auto":false,"notify":true}"#).is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-settings","notify":"on"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-check"}"#).is_err());
        assert!(DesktopRequest::UpdateRelease { version: "0.160.5".into() }.validate().is_ok());
        assert!(DesktopRequest::UpdateRelease { version: "../latest".into() }.validate().is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"command-line"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"command-line","launcher":"/tmp/cotal"}"#).is_err(), "the window never names a launcher");
        let latest: DesktopRequest = serde_json::from_str(r#"{"op":"update-latest"}"#).unwrap();
        assert!(latest.validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"update-latest","url":"https://evil.example"}"#).is_err(), "the feed address is never supplied by the window");
        // Names are stdin JSON values, never concatenated into argv or interpreted by a shell.
    }
    fn assert_native_logout_forwards(input: serde_json::Value) {
        let request = serde_json::from_value::<DesktopRequest>(input.clone()).unwrap();
        request.validate().unwrap();
        let forwarded = serde_json::to_vec(&request).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&forwarded).unwrap(),
            input,
            "native logout must forward the request without adding fields"
        );
    }

    #[test]
    fn service_disconnect_accepts_only_a_closed_review_and_forwards_it() {
        use serde_json::json;
        assert_native_logout_forwards(json!({"op":"service-disconnect-review","space":"team"}));
        assert_native_logout_forwards(json!({"op":"service-disconnect","space":"team"}));
        assert_native_logout_forwards(json!({"op":"service-disconnect","space":"team","provider":"https://cotal.cloud/api/auth","reviewed":{"agents":[]}}));
        assert_native_logout_forwards(json!({"op":"service-disconnect","space":"team","provider":"https://cotal.cloud/api/auth","reviewed":{"agents":[],"custody":"a".repeat(64)}}));
        for agents in [json!(null), json!([]), json!(["uid_writer"])] {
            assert_native_logout_forwards(json!({"op":"service-disconnect","space":"team","reviewed":{"agents":agents}}));
        }
        for input in [
            json!({"op":"service-disconnect-review","space":"team","reviewed":{}}),
            json!({"op":"service-disconnect","space":"team","reviewed":null}),
            json!({"op":"service-disconnect","space":"team","reviewed":{}}),
            json!({"op":"service-disconnect","space":"team","provider":null}),
            json!({"op":"service-disconnect-review","space":"team","provider":"https://cotal.cloud/api/auth"}),
            json!({"op":"service-disconnect","space":"team","reviewed":{"agents":null,"space":"team"}}),
            json!({"op":"service-disconnect","space":"team","reviewed":{"agents":[],"custody":null}}),
        ] {
            assert!(serde_json::from_value::<DesktopRequest>(input).is_err());
        }
        for agents in [json!(["uid_writer","uid_writer"]), json!(["bad/id"]), json!(["a".repeat(129)])] {
            let request = serde_json::from_value::<DesktopRequest>(json!({"op":"service-disconnect","space":"team","reviewed":{"agents":agents}})).unwrap();
            assert!(request.validate().is_err());
        }
    }

    #[test]
    fn a_request_that_is_given_up_is_called_stopped_only_if_it_changes_nothing() {
        let request = |body: &str| serde_json::from_str::<DesktopRequest>(body).unwrap();
        for body in [r#"{"op":"agent-apps"}"#, r#"{"op":"status-watch"}"#, r#"{"op":"about","ownership":true}"#, r#"{"op":"status"}"#, r#"{"op":"log"}"#,
            r#"{"op":"update-policy"}"#, r#"{"op":"update-settings"}"#, r#"{"op":"name"}"#, r#"{"op":"spaces"}"#] {
            assert!(request(body).changes_nothing() && !request(body).stops_itself(), "{body}");
        }
        for body in [r#"{"op":"update-policy","auto":true}"#, r#"{"op":"update-settings","notify":false}"#, r#"{"op":"name","name":"desk"}"#, r#"{"op":"spaces","refresh":true}"#,
            r#"{"op":"command-line"}"#, r#"{"op":"stop"}"#, r#"{"op":"start"}"#, r#"{"op":"restart"}"#, r#"{"op":"manager-start","space":"team"}"#] {
            assert!(!request(body).changes_nothing() && !request(body).stops_itself(), "{body}");
        }
    }

    #[test]
    fn agent_app_setup_validates_the_application_name() {
        for (name, valid) in [("claude", true), ("connector-2", true), ("", false), ("-x", false), ("Claude", false), ("a b", false), ("../x", false), (&"a".repeat(65)[..], false)] {
            assert_eq!(DesktopRequest::AgentAppSetup { name: name.into(), space: None }.validate().is_ok(), valid, "{name}");
        }
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-setup","name":"claude"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-setup","name":"claude","args":["x"]}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-setup"}"#).is_err());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-setup","name":"claude","space":"team"}"#).unwrap().validate().is_ok());
        assert!(serde_json::from_str::<DesktopRequest>(r#"{"op":"agent-app-setup","name":"claude","space":"a b"}"#).unwrap().validate().is_err());
        assert_eq!(DesktopRequest::AgentAppSetup { name: "claude".into(), space: None }.timeout_seconds(), 1200);
    }

    #[test]
    fn logout_review_and_reviewed_cross_the_native_request_boundary() {
        let idp = "https://example.com/api/auth";
        assert_native_logout_forwards(serde_json::json!({"op":"logout-review","idp":idp}));
        for flag in [true, false] {
            assert_native_logout_forwards(serde_json::json!({"op":"logout-review","idp":idp,"localOnly":flag}));
        }
        assert_native_logout_forwards(serde_json::json!({"op":"logout","idp":idp,"stopAgents":true,"reviewed":{
            "idp":idp,"mode":"ordinary","account":{"kind":"signed-in","owner":"a".repeat(64)},
            "spaces":[{"space":"team","agents":["uid_123"]},{"space":"research","agents":null},{"space":"empty","agents":[]}]
        }}));
        assert_native_logout_forwards(serde_json::json!({"op":"logout","idp":idp,"localOnly":true,"stopAgents":true,"reviewed":{
            "idp":idp,"mode":"local-only","account":{"kind":"absent"},"spaces":[]
        }}));
    }

    #[test]
    fn logout_local_only_crosses_native_request_boundary() {
        for flag in [true, false] {
            assert_native_logout_forwards(serde_json::json!({"op":"logout","idp":"https://example.com/api/auth","localOnly":flag}));
        }
    }

    #[test]
    fn logout_recovery_rejects_non_boolean_and_unknown_fields() {
        for (field, value, reason) in [
            ("fixPermissions", "true", "unknown field"),
            ("localOnly", "1", "invalid type"),
            ("fixPermissions", "false", "unknown field"),
            ("localOnly", "null", "invalid type"),
            ("setAsideSession", "true", "unknown field"),
            ("path", r#""other""#, "unknown field"),
        ] {
            let input = format!(
                r#"{{"op":"logout","idp":"https://example.com/api/auth","{field}":{value}}}"#
            );
            let error = serde_json::from_str::<DesktopRequest>(&input).unwrap_err();
            assert!(error.to_string().contains(reason), "{field}: {error}");
        }
    }

    #[test]
    fn logout_review_requests_are_closed_and_bounded() {
        use serde_json::json;
        let idp = "https://example.com/api/auth";
        for extra in [json!({"local":true}), json!({"localOnly":null}), json!({"stopAgents":true}), json!({"reviewed":{}})] {
            let mut input = json!({"op":"logout-review","idp":idp});
            input.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            assert!(serde_json::from_value::<DesktopRequest>(input).is_err());
        }
        let base = json!({"idp":idp,"mode":"ordinary","account":{"kind":"absent"},"spaces":[]});
        for reviewed in [
            json!(null),
            json!({"idp":idp,"mode":"local-only","account":{"kind":"unreadable"},"spaces":[]}),
            json!({"idp":idp,"mode":"other","account":{"kind":"absent"},"spaces":[]}),
            json!({"idp":idp,"mode":"ordinary","account":{"kind":"absent","owner":"extra"},"spaces":[]}),
            json!({"idp":idp,"mode":"ordinary","account":{"kind":"absent"},"spaces":[{"space":"team"}]}),
            json!({"idp":idp,"mode":"ordinary","account":{"kind":"absent"},"spaces":[{"space":"team","agents":null,"extra":true}]}),
        ] {
            assert!(serde_json::from_value::<DesktopRequest>(json!({"op":"logout","idp":idp,"stopAgents":true,"reviewed":reviewed})).is_err());
        }
        for (field, invalid) in [
            ("idp", json!("https://example.com/api/auth/")),
            ("account", json!({"kind":"signed-in","owner":"short"})),
            ("spaces", json!([{"space":"team","agents":["a","a"]}])),
            ("spaces", json!([{"space":"team","agents":null},{"space":"team","agents":[]}])),
            ("spaces", json!([{"space":"team","agents":["a".repeat(129)]}])),
            ("spaces", json!([{"space":"team","agents":(0..600).map(|id| format!("{id:0128}")).collect::<Vec<_>>()}])),
        ] {
            let mut reviewed = base.clone();
            reviewed[field] = invalid;
            let request = serde_json::from_value::<DesktopRequest>(json!({"op":"logout","idp":idp,"stopAgents":true,"reviewed":reviewed})).unwrap();
            assert!(request.validate().is_err(), "invalid {field}");
        }
    }

    #[test]
    fn logout_repair_forwards_only_a_closed_list_of_relative_targets() {
        use serde_json::json;
        let target = json!({"path":".","kind":"folder","from":"2010","to":"2510"});
        let input = json!({"op":"logout-repair","idp":"https://example.com/api/auth","targets":[target]});
        assert_native_logout_forwards(input.clone());
        let mut extra = input.clone();
        extra["localOnly"] = json!(true);
        assert!(serde_json::from_value::<DesktopRequest>(extra).is_err());
        let mut extra = input.clone();
        extra["targets"][0]["owner"] = json!(true);
        assert!(serde_json::from_value::<DesktopRequest>(extra).is_err());
        for path in ["", "/etc/a", "a/../b", "..", "a\nb", "C:/a", "a\\b"] {
            let mut invalid = input.clone();
            invalid["targets"][0]["path"] = json!(path);
            assert!(serde_json::from_value::<DesktopRequest>(invalid).unwrap().validate().is_err(), "{path:?}");
        }
        let mut invalid = input.clone();
        invalid["targets"][0]["to"] = json!("2800");
        assert!(serde_json::from_value::<DesktopRequest>(invalid).unwrap().validate().is_err());
        let mut invalid = input.clone();
        invalid["targets"] = json!([target, target]);
        assert!(serde_json::from_value::<DesktopRequest>(invalid).unwrap().validate().is_err());
        assert!(serde_json::from_value::<DesktopRequest>(json!({"op":"repair-apply","digest":"a".repeat(64),"consent":["fix-file-access"]})).unwrap().validate().is_ok());
    }

    #[test]
    fn browser_refuses_non_web_and_credential_urls() {
        for input in [
            "file:///tmp/key",
            "javascript:alert(1)",
            "https://u:p@example.com",
            "http://example.com",
            "http://127.0.0.1.example.com",
        ] {
            assert!(browser_url(input).is_err());
        }
        for input in [
            "https://example.com/approve?code=ABC",
            "http://127.0.0.1:8080/approve",
            "http://127.0.0.2:8080/approve",
            "http://[::1]:8080/approve",
        ] {
            assert!(browser_url(input).is_ok());
        }
    }
    #[test]
    fn inherited_provider_and_mesh_authority_are_not_forwarded() {
        for key in [
            "COTAL_TOKEN",
            "COTAL_SPACE",
            // Setup looks for the service's files in the person's own Cotal folder.
            "COTAL_HOME",
            "COTAL_MANAGED_HANDOFF_FILE",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "NODE_OPTIONS",
            "NODE_PATH",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
        ] {
            assert!(!daemon_env_key(key));
        }
        for key in [
            "HOME",
            "PATH",
            "XDG_RUNTIME_DIR",
            "SystemRoot",
            "LOCALAPPDATA",
        ] {
            assert!(daemon_env_key(key));
        }
        assert_eq!(daemon_env_key("CODEX_HOME"), cfg!(windows));
        assert_eq!(daemon_env_key("Codex_Home"), cfg!(windows));
    }
}
