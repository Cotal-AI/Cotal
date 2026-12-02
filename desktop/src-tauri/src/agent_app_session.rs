use crate::{agent_app_request::AgentAppRequest, daemon_env_key, NODE_SIDECAR};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{async_runtime::Receiver, AppHandle, Manager};
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};
use tokio::sync::Mutex;

const MAX_FRAME: usize = 64 * 1024;
const UNCONFIRMED: &str = "Cotal couldn’t confirm the operation. Choose Check again before trying again.";

#[derive(Default)]
pub(crate) struct AgentAppSession(Mutex<Option<Session>>);

struct Session {
    next: u64,
    child: CommandChild,
    events: Receiver<CommandEvent>,
}

impl Session {
    fn open(app: &AppHandle) -> Result<Self, String> {
        let install = app.path().resource_dir().map_err(|_| "The packaged runtime is unavailable.")?;
        if crate::setup_state::interrupted(&install).unwrap_or(true) {
            return Err("Run the installer again to finish updating Cotal.".into());
        }
        let entry = install.join("runtime").join("dist").join("cotal.js");
        if !entry.is_file() { return Err("Reinstall the complete Cotal application.".into()); }
        let (events, child) = app.shell().sidecar(NODE_SIDECAR)
            .map_err(|_| "The packaged Node runtime is unavailable.")?
            .env_clear()
            .envs(std::env::vars().filter(|(key, _)| daemon_env_key(key)))
            .env("DO_NOT_TRACK", "1")
            .args([entry.to_string_lossy().as_ref(), "daemon", "desktop-agent-app-session"])
            // Dropping the writer closes stdin and lets the host cancel and reap its maker process.
            .kill_on_drop(false)
            .set_process_group(false)
            .spawn().map_err(|_| "The agent app session could not start.")?;
        Ok(Self { next: 0, child, events })
    }

    async fn request(&mut self, request: AgentAppRequest) -> Result<Value, String> {
        self.next = self.next.checked_add(1).ok_or(UNCONFIRMED)?;
        let id = self.next.to_string();
        let mut input = serde_json::to_vec(&json!({"v":1,"id":id,"request":request})).map_err(|_| UNCONFIRMED)?;
        input.push(b'\n');
        if input.len() > MAX_FRAME { return Err(UNCONFIRMED.into()); }
        let sent = self.child.write(&input);
        input.fill(0);
        sent.map_err(|_| UNCONFIRMED)?;
        let receive = async {
            let mut stderr_bytes = 0usize;
            while let Some(event) = self.events.recv().await {
                match event {
                    CommandEvent::Stdout(bytes) if bytes.len() <= MAX_FRAME => {
                        let frame: Value = serde_json::from_slice(&bytes).map_err(|_| UNCONFIRMED)?;
                        if frame.get("v").and_then(Value::as_u64) != Some(1) || frame.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                            return Err(UNCONFIRMED);
                        }
                        return match frame.get("ok").and_then(Value::as_bool) {
                            Some(true) => frame.get("result").cloned().ok_or(UNCONFIRMED),
                            _ => Err(UNCONFIRMED),
                        };
                    },
                    CommandEvent::Stderr(bytes) => {
                        stderr_bytes += bytes.len();
                        if stderr_bytes > MAX_FRAME { return Err(UNCONFIRMED); }
                    },
                    _ => return Err(UNCONFIRMED),
                }
            }
            Err(UNCONFIRMED)
        };
        // A fresh list may include a verified service read with its own 90-second limit.
        tokio::time::timeout(Duration::from_secs(95), receive).await.map_err(|_| UNCONFIRMED)?.map_err(str::to_owned)
    }
}

#[tauri::command]
pub(crate) async fn agent_app_request(
    app: AppHandle, session: tauri::State<'_, AgentAppSession>, request: AgentAppRequest,
) -> Result<Value, String> {
    request.validate()?;
    let _activity = app.state::<crate::app_activity::Activity>().request()?;
    let mut slot = session.0.try_lock().map_err(|_| "Wait for the current agent app request.")?;
    if slot.is_none() {
        // An expired handle must not silently move to a new process or replay a mutation.
        if !matches!(&request, AgentAppRequest::List { .. }) { return Err(UNCONFIRMED.into()); }
        *slot = Some(Session::open(&app)?);
    }
    // Take ownership while awaiting a reply. If the invoke is cancelled, dropping this
    // local writer closes the pipe instead of leaving an orphan reply for the next request.
    let mut active = slot.take().ok_or(UNCONFIRMED)?;
    let result = active.request(request).await;
    if result.is_ok() { *slot = Some(active); }
    result
}
