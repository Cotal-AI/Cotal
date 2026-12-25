/** The window in every state a person meets, as data for `playNative`. A scene may press what it is about before it is drawn. One that
 *  `waits` asks before a change to the background service or a registration, so nothing of that may have been sent. */
const CLOUD = "https://cotal.cloud/api/auth", SELF = "https://cloud.example.com/api/auth";
const connected = { space: "acme", desired: true, observed: "connected" };
const account = (spaces = [], more = {}) => ({ idpUrl: CLOUD, label: "ada@example.com", mode: "account", hostSupport: "supported", spaces, ...more });
const host = (space, connectors = [{ agent: "claude", state: "available" }]) => ({ space, state: "answering", instanceId: `host-${space}`, connectors });
const listed = (space, label, kind = "team", idp = CLOUD) => ({ space, label, kind, idp, mode: "user", catalogId: `catalog-${space}` });
const catalog = [listed("acme", "Acme Research"), listed("personal", "Ada's space", "personal"), listed("launch", "Launch week")];
const agent = (name, more = {}) => ({ name, lifecycleUid: `uid-${name}`, application: "claude-code", model: "opus", cwd: "/Users/ada/projects/storefront", startedAt: new Date(Date.now() - 7_500_000).toISOString(), state: "running", ...more });
const agents = [{ space: "acme", state: "read", agents: [agent("reviewer", { terminal: false }), agent("release-notes", { application: "codex", model: "gpt-6", cwd: "/Users/ada/projects/a-much-longer-folder-name-than-usual/storefront-checkout", startedAt: new Date().toISOString() })] }];
const app = (name, title, state, more = {}) => ({ name, title, state, install: { source: `${name}.example` }, ...more });
const missing = [app("opencode", "OpenCode", "missing", { install: { source: "opencode.ai" } }), app("pi", "pi", "missing", { install: { source: "pi.dev" } }), app("jcode", "Jcode", "missing", { install: { source: "jcode.sh" } }), app("hermes", "Hermes", "missing", { missing: ["uv"], install: { source: "astral.sh" } })];
const apps = [app("claude", "Claude Code", "signed-in", { version: "2.1.332" }), app("codex", "Codex", "signed-in", { version: "0.174.0" }), ...missing];
const none = [app("claude", "Claude Code", "missing", { install: { source: "claude.ai" } }), app("codex", "Codex", "missing", { install: { source: "chatgpt.com" } }), ...missing];

const working = { status: { state: "ready", account: account([connected]), managers: [host("acme")], agents, agentTerminal: true }, spaces: catalog, apps };
const fresh = { status: { agents: [] }, spaces: [], apps: none, refusals: { status: { code: "NOT_RUNNING", message: "No service.", detail: { installed: false } } } };
const silent = (code, detail) => ({ ...working, status: undefined, refusals: { status: { code, message: "The background service did not answer.", detail } } });
const portrait = { availability: "running", version: "0.230.0", location: "/Applications/Cotal.app", kind: "app", own: true, identityKnown: true, agents: ["reviewer (Claude Code)"], lines: [{ id: "a", label: "reviewer (Claude Code)", kind: "agent" }, { id: "h", label: "Acme Research's agent host", kind: "host" }] };
const unread = { service: { code: "OPERATION_FAILED", message: "no" } };
const lost = { "agent-app-install": { code: "DAEMON_LOST", message: "The background service ended." } };
const step = (name, space, consent, found, change) => ({ step: name, outcome: "fix", space, consent, found, change });
const oldRegistration = space => step("stale-registration", space, "remove-old-registration", `An old copy of this computer's agent host is still registered in ${space}.`, "Remove the old registration and start the agent host again.");
const newRegistration = space => step("service-registration", space, "replace-service-registration", `This computer needs a new registration in ${space}.`, "Close the old request and send a new one. The space owner will be asked to approve this computer again.");
const plan = (...all) => ({ "repair-plan": { digest: "1".repeat(64), steps: all } });
const prompt = { event: "login-prompt", prompt: { verificationUriComplete: "https://cotal.cloud/device?user_code=WDJB-MJHT", userCode: "WDJB-MJHT", expiresAt: new Date(Date.now() + 580_000).toISOString() } };

const press = (role, name) => page => page.getByRole(role, { name }).first().click();
const steps = (...all) => async page => { for (const step of all) { await step(page); await page.waitForTimeout(60); } };
const apps_ = press("button", /^Agent apps/), settings = press("button", /^Settings/);
const waitForText = text => page => page.getByText(text).first().waitFor();

export const scenes = [
  // Starting and setting up
  { name: "checking", native: { ...working, status: undefined, hold: ["status", "status-watch", "about"] } },
  { name: "first-run", native: fresh, expect: waitForText("Connect this computer") },
  { name: "first-run-other-host", native: fresh, act: press("button", "Use another Cotal host") },
  { name: "signing-in", native: { ...fresh, hold: ["login"], events: { login: [prompt] }, replies: { install: {} }, refusals: {} , status: { agents: [] } }, act: press("button", "Sign in"), expect: waitForText("WDJB-MJHT") },
  { name: "signing-in-no-browser", native: { ...fresh, refusals: { open_browser: "No browser." }, status: { agents: [] }, hold: ["login"], events: { login: [prompt] } }, act: press("button", "Sign in"), expect: waitForText("Your browser didn't open") },
  { name: "sign-in-declined", native: { ...fresh, status: { agents: [] }, refusals: {}, replies: { login: { outcome: "refused", reason: "denied", message: "No." } } }, act: press("button", "Sign in"), expect: waitForText("Sign-in was declined") },
  { name: "opened-link", native: { ...fresh, status: { agents: [] }, refusals: {}, link: `cotal://connect?idp=${encodeURIComponent(SELF)}&space=acme` } },
  // Using it
  { name: "connected", native: working, expect: waitForText("This computer is") },
  { name: "connected-two-hosts", native: { ...working, spaces: [...catalog, listed("lab", "The lab with a name that is a good deal longer than a row is wide", "team", SELF)], status: { ...working.status, account: { ...account([connected]), accounts: [account([connected]), account([{ space: "lab", desired: true, observed: "unreachable" }], { idpUrl: SELF, label: "ada" })] } } } },
  { name: "no-agent-app", native: { ...working, apps: none, status: { state: "ready", account: account([connected]), managers: [host("acme", [])], agents: [] } }, expect: waitForText("Install an") },
  { name: "no-space-yet", native: { ...working, status: { account: account(), managers: [], agents: [] } } },
  { name: "no-spaces-at-all", native: { ...working, spaces: [], status: { account: account(), managers: [], agents: [] } } },
  { name: "spaces-unread", native: { ...working, spaces: [], status: { account: account(), managers: [], agents: [] }, refusals: { spaces: { code: "OPERATION_UNKNOWN", message: "Cotal stopped waiting." } } }, expect: waitForText("Your spaces couldn't be read") },
  { name: "adding-spaces", native: { ...working, hold: ["setup"], events: { setup: [{ event: "setup-progress", progress: { step: "manager", outcome: "", detail: "" } }] } }, act: steps(press("button", "Add Ada's space"), press("button", "Add Launch week")) },
  { name: "add-refused", native: { ...working, refusals: { setup: { code: "UNREACHABLE", message: "No answer." } } }, act: press("button", "Add Ada's space"), expect: waitForText("Can't reach your space") },
  { name: "removing-asks", native: { ...working, replies: { "service-disconnect-review": { kind: "service-disconnect-review", space: "acme", agents: [{ id: "a1", name: "reviewer", application: "claude-code" }] } } }, act: press("button", "Remove Acme Research"), expect: waitForText("Remove Acme Research from this computer?") },
  { name: "stopping-agent-asks", native: working, act: press("button", "Stop reviewer"), expect: waitForText("It ends what it is working on now.") },
  // Trouble
  { name: "offline", native: { ...working, status: { ...working.status, account: account([{ space: "acme", desired: true, observed: "offline" }]) } }, expect: waitForText("No internet connection") },
  { name: "space-needs-you", native: { ...working, status: { ...working.status, account: account([{ space: "acme", desired: true, observed: "refused", lastRefusal: "proposal-refused" }]), managers: [] } } },
  { name: "sign-in-expired", native: { ...working, status: { ...working.status, account: account([], { mode: "sign-in-required" }), managers: [] } }, expect: waitForText("to keep this computer connected") },
  { name: "service-stopped", native: silent("NOT_RUNNING", { installed: true, stopped: "by-you" }), expect: waitForText("The background service is") },
  { name: "service-disk-full", native: silent("DISK_FULL"), expect: waitForText("Your disk is full") },
  { name: "service-found-other-copy", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: { "repair-plan": { digest: "1".repeat(64), steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", found: "Another copy of Cotal runs the background service.", change: "", owner: { kind: "cli" }, agents: [{ space: "acme", name: "reviewer", application: "Claude Code" }] }] } } }, act: press("button", "Use this app"), expect: waitForText("This moves it to this app") },
  { name: "older-service-restarting", native: { ...working, hold: ["restart"] }, act: steps(settings, press("button", "Restart the background service"), press("button", /^Restart$/), press("button", "Home")) },
  { name: "fix-several", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: plan(oldRegistration("acme"), newRegistration("launch")) }, expect: waitForText("Review changes"), waits: true },
  { name: "fix-several-asks", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: plan(oldRegistration("acme"), newRegistration("launch")) }, act: press("button", "Review changes"), expect: waitForText("This makes 2 changes:"), waits: true },
  { name: "fix-changed-asks", native: { ...working, status: { ...working.status, serviceIdentityRepair: [{ space: "acme" }] }, replies: plan(oldRegistration("acme")) }, act: press("button", /^Register again/), expect: waitForText("this is what it would do now:"), waits: true },
  // Agent apps
  { name: "apps", native: working, act: apps_, expect: waitForText("Signed in, version 2.1.332") },
  { name: "apps-three-at-once", native: { ...working, apps: none, hold: ["agent-app-install"], events: { "agent-app-install": [{ event: "agent-app-progress", line: "Downloading the installer from its maker" }] } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Install: Codex"), press("button", "Install: pi")) },
  { name: "app-install-failed", native: { ...working, apps: none, refusals: { "agent-app-install": { code: "OPERATION_FAILED", message: "the installer stopped with exit code 1", native: { code: "INSTALLER_FAILED", detail: "curl: (56) Recv failure: Connection reset by peer\nerror: the download did not finish" } } } }, act: steps(apps_, press("button", "Install: Claude Code")), expect: waitForText("Claude Code wasn't installed") },
  { name: "recovery-restart-asks", native: { ...working, apps: none, refusals: lost, replies: { service: portrait } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Restart background service")), expect: waitForText("Affected agents and hosts:"), waits: true },
  { name: "recovery-restart-unread", native: { ...working, apps: none, refusals: { ...lost, ...unread } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Restart background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "recovery-remove-asks", native: { ...fresh, refusals: { ...fresh.refusals, install: { code: "CONFLICT", message: "in use", native: { code: "LEFTOVER_IN_USE" } } }, replies: { service: { availability: "absent", version: null, kind: null, own: false, identityKnown: true, agents: null, lines: null } } }, act: steps(press("button", "Sign in"), press("button", "Remove the old service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "app-signing-in", native: { ...working, apps: [app("claude", "Claude Code", "signed-out", { version: "2.1.332" }), ...none.slice(1)], hold: ["agent-app-sign-in"], events: { "agent-app-sign-in": [{ event: "agent-app-progress", line: "https://claude.ai/oauth/authorize?code=true" }] } }, act: steps(apps_, press("button", "Sign in: Claude Code")), expect: waitForText("Your browser opened its sign-in page.") },
  { name: "apps-windows", native: { ...working, platform: "win32", apps: [...none.slice(0, 2), app("opencode", "OpenCode", "missing", { install: undefined }), ...missing.slice(1)] }, act: apps_, expect: waitForText("on Windows") },
  { name: "codex-replace-asks", native: { ...working, platform: "win32", apps: none, refusals: { "agent-app-install": { code: "OPERATION_FAILED", message: "Older Codex.", native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: "C:\\Users\\ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin" } } } } }, act: steps(apps_, press("button", "Install: Codex")), expect: waitForText("The older Codex is in") },
  { name: "apps-other-copy", native: { ...working, replies: { "agent-apps": { management: "other-copy", serviceOwner: { kind: "cli" }, apps } } }, act: apps_, expect: waitForText("Another copy of Cotal") },
  { name: "apps-unreadable", native: { ...working, refusals: { "agent-apps": { code: "OPERATION_FAILED", message: "the list could not be read" } } }, act: apps_, expect: waitForText("Your agent apps couldn't be read") },
  // Settings
  { name: "settings", native: working, act: settings, expect: waitForText("Open at login") },
  { name: "settings-windows-pin", native: { ...working, platform: "win32", presence: { pinOffer: true } }, act: settings, expect: waitForText("Pin Cotal to the taskbar") },
  { name: "settings-rename", native: working, act: steps(settings, press("button", "Rename")) },
  { name: "settings-stop-asks", native: { ...working, replies: { service: portrait } }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("Affected agents and hosts:"), waits: true },
  { name: "settings-stop-unread", native: { ...working, refusals: unread }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "settings-stop-reading", native: { ...working, hold: ["service"] }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("Checking which agents are running."), waits: true },
  { name: "settings-remove-asks", native: { ...working, replies: { service: portrait } }, act: steps(settings, press("button", "Remove the background service")), expect: waitForText("Running now:"), waits: true },
  { name: "settings-remove-unread", native: { ...working, refusals: unread }, act: steps(settings, press("button", "Remove the background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "settings-sign-out-asks", native: { ...working, replies: { "logout-review": { kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [{ space: "acme", agents: [{ id: "a1", name: "reviewer", application: "claude-code" }] }] } } }, act: steps(settings, press("button", "Sign out of Cotal Cloud")) },
  { name: "settings-log", native: working, act: steps(settings, press("button", "Show log")), expect: waitForText("agent host answered") },
  // Updates
  { name: "update-offered", native: { ...working, auto: false, update: { phase: "available", version: "0.231.0", checkedAt: Date.now() } }, expect: waitForText("Cotal 0.231.0 is available.") },
  { name: "update-downloading", native: { ...working, auto: false, update: { phase: "available", version: "0.231.0", checkedAt: Date.now() }, hold: ["app_update_download"] }, act: steps(settings, press("button", "Download update"), page => page.evaluate(() => window.__tell("desktop-update", { phase: "downloading", version: "0.231.0", downloaded: 42, total: 100 }))), expect: waitForText("42%") },
  { name: "update-restart-asks", native: { ...working, apps: none, auto: false, update: { phase: "ready", version: "0.231.0", checkedAt: Date.now() }, hold: ["agent-app-install"] }, act: steps(apps_, press("button", "Install: Claude Code"), settings, press("button", "Restart to update")), expect: waitForText("Restarting Cotal cancels what is still running here:") },
  { name: "updated", native: { ...working, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.229.0", target: "0.230.0", phase: "installed", reopen: true } } }, expect: waitForText("Updated to Cotal 0.230.0.") },
  { name: "linux-settings", native: { ...working, platform: "linux" }, act: settings },
];

/** The scenes to draw: all of them, or the ones named in CASES. */
export function chosenScenes() {
  const names = process.env.CASES?.split(",").filter(Boolean);
  if (!names) return scenes;
  for (const name of names) if (!scenes.some(scene => scene.name === name)) throw new Error(`There is no scene ${name}.`);
  return scenes.filter(scene => names.includes(scene.name));
}
