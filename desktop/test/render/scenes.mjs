/** The window in every state a person meets, as data for `playNative`. A scene may press what it is about before it is drawn. One that
 *  `waits` asks before a change that stops something or takes something away, so nothing of that may have been sent. */
import { readFileSync } from "node:fs";

/** The words that the program behind the question about Full access brings along. */
const fullAccess = readFileSync(new URL("../../../packages/workspace/src/full-access.ts", import.meta.url), "utf8");
const texts = { allowed: JSON.parse(`[${/FULL_ACCESS_TEXT: readonly string\[\] = \[([\s\S]*?),?\s*\];/.exec(fullAccess)[1]}]`), undecided: [JSON.parse(/FULL_ACCESS_RESET_TEXT = (".*");/.exec(fullAccess)[1])] };
const CLOUD = "https://cotal.cloud/api/auth", SELF = "https://cloud.example.com/api/auth";
const connected = { space: "acme", desired: true, observed: "connected" };
const account = (spaces = [], more = {}) => ({ idpUrl: CLOUD, label: "ada@example.com", mode: "account", hostSupport: "supported", spaces, ...more });
const host = (space, connectors = [{ agent: "claude", state: "available" }]) => ({ space, state: "answering", instanceId: `host-${space}`, connectors });
/** An agent host that is on its way, and the row of its space beside it. */
const starting = (space, more) => ({ space, state: "starting", hostingIntent: true, ...more });
const waiting = (space, more) => ({ ...starting(space, more), state: "restarting" });
const away = space => ({ space, desired: true, observed: "starting" });
const later = ms => new Date(Date.now() + ms).toISOString();
const listed = (space, label, kind = "team", idp = CLOUD) => ({ space, label, kind, idp, mode: "user", catalogId: `catalog-${space}` });
const catalog = [listed("acme", "Acme Research"), listed("personal", "Ada's space", "personal"), listed("launch", "Launch week")];
const agent = (name, more = {}) => ({ name, lifecycleUid: `uid-${name}`, application: "claude-code", model: "opus", cwd: "/Users/ada/projects/storefront", startedAt: new Date(Date.now() - 7_500_000).toISOString(), state: "running", ...more });
const agents = [{ space: "acme", state: "read", agents: [agent("reviewer", { terminal: false }), agent("release-notes", { application: "codex", model: "gpt-6", cwd: "/Users/ada/projects/a-much-longer-folder-name-than-usual/storefront-checkout", startedAt: new Date().toISOString() })] }];
const app = (name, title, state, more = {}) => ({ name, title, state, install: { source: `${name}.example` }, ...more });
const missing = [app("opencode", "OpenCode", "missing", { install: { source: "opencode.ai" } }), app("pi", "pi", "missing", { install: { source: "pi.dev" } }), app("jcode", "Jcode", "missing", { install: { source: "jcode.sh" } }), app("hermes", "Hermes", "missing", { missing: ["uv"], install: { source: "astral.sh" } })];
const apps = [app("claude", "Claude Code", "signed-in", { version: "2.1.332" }), app("codex", "Codex", "signed-in", { version: "0.174.0" }), ...missing];
const none = [app("claude", "Claude Code", "missing", { install: { source: "claude.ai" } }), app("codex", "Codex", "missing", { install: { source: "chatgpt.com" } }), ...missing];

/** A signed-in Codex, set up for the person's own chats, with something in the way of its agents. */
const blocked = obstacle => app("codex", "Codex", "signed-in", { maker: "OpenAI", version: "0.182.0", obstacle, chats: { title: "Set up chats", explain: "Adds the Cotal tools to the Codex chats you open yourself.", rows: [{ action: "connector", label: "Chats", state: "off", text: "not set up" }], setup: true } });
/** What Codex's connector says on Ubuntu 24.04, for the Codex that OpenAI's installer puts there. */
const SANDBOX = { reason: "Codex agents can't start on this computer yet. Codex runs their commands in a sandbox, and this system doesn't let it make one.", command: {
  run: "printf '%s\\n' 'abi <abi/4.0>,' 'profile cotal-codex-1000 \"/home/ada/.codex/packages/standalone/releases/*/bin/codex\" flags=(unconfined) {' '  userns,' '}' | sudo dd of=/etc/apparmor.d/cotal-codex-1000 conv=excl status=none && sudo apparmor_parser -r /etc/apparmor.d/cotal-codex-1000",
  effect: JSON.parse(/effect: (".*"),/.exec(readFileSync(new URL("../../../extensions/connector-codex/src/sandbox-permission.ts", import.meta.url), "utf8"))[1]), undo: "sudo apparmor_parser -R /etc/apparmor.d/cotal-codex-1000; sudo rm /etc/apparmor.d/cotal-codex-1000" } };
const LINK_REFUSED = "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. It allows that when Developer Mode is on, a setting for the whole computer that an administrator can change in Windows Settings.";

/** The same, once Claude Code was installed. */
const installed = [apps[0], ...none.slice(1)];

const working = { status: { state: "ready", pid: 4242, startedAt: "2026-12-25T08:00:00.000Z", account: account([connected]), managers: [host("acme")], agents, agentTerminal: true }, spaces: catalog, apps };
const folderFound = "/home/ada/.config gives people in the group staff write access. That isn't a Cotal folder.";
const folderBesideService = { ...working, platform: "linux", replies: { "repair-plan": { digest: "a".repeat(64), steps: [
  { step: "service-running", outcome: "fix", consent: "start-stopped", found: "The background service is stopped." },
  { step: "folder-permissions", outcome: "fix", consent: "fix-file-access", digest: "b".repeat(64), found: folderFound, change: `${folderFound} Remove their write access?` },
] } } };

const OPEN = "/home/ada/.config gives everybody on this computer write access. That isn't a Cotal folder. Cotal can't start its background service or agent apps while others can change it.";
const openFolder = { step: "folder-permissions", outcome: "fix", consent: "fix-file-access", digest: "b".repeat(64), found: OPEN, change: `${OPEN} Remove their write access?` };
const twoOpenFolders = { step: "cotal-home", outcome: "needs-you", found: "/home/ada/.config/systemd gives everybody on this computer write access. /home/ada/.config/cotal gives everybody on this computer write access. Cotal can't start its background service or agent apps until that is changed. Run in a terminal:\nchmod go-w /home/ada/.config/systemd /home/ada/.config/cotal" };

const signOutApp = { ...apps[0], signOut: true, signIn: true };
/** Two agents that have a Codex sign-in for themselves. One runs, and the other one doesn't. */
const ownSignInApp = { ...apps[1], maker: "OpenAI", ownSignIns: [{ id: "acme-release-notes-0123456789ab", space: "acme", agent: "release-notes", lifecycleUid: "uid-release-notes" }, { id: "acme-triage-0123456789ab", space: "acme", agent: "triage", lifecycleUid: "uid-triage" }] };
const ownSignIns = { ...working, platform: "win32", apps: [apps[0], ownSignInApp, ...missing] };
const signOutHome = { ...working, apps: [signOutApp, ...apps.slice(1)] };
const maintained = { ...apps[1], signOut: true, update: true, remove: true };
const maintenance = { ...working, status: { ...working.status, agents: [] }, apps: [signOutApp, maintained, ...missing] };
const openCode = { ...missing[0], state: "installed", version: "2.6.7", update: true, remove: true };
const removalWithAgents = { ...maintenance, status: { ...working.status, agents } };
const appSignedOut = { app: { ...signOutApp, state: "signed-out" }, signOut: { remaining: [], running: [], inventoryUnknown: false } };
const fresh = { status: { agents: [] }, spaces: [], apps: none, refusals: { status: { code: "NOT_RUNNING", message: "No service.", detail: { installed: false } } } };
const folderKeepsSignIn = step => ({ ...fresh, platform: "linux", refusals: { ...fresh.refusals, install: { code: "PERMISSION_DENIED", message: "the path is not protected against other local writers: /home/ada/.config is writable by every local account" } }, replies: { "repair-plan": { digest: "a".repeat(64), steps: [step] } } });
const UNREAD = "Cotal couldn't read C:\\Users\\ada\\.cotal\\auth\\accounts.json, so it can't check the accounts saved on this computer.";
/** An account that needed a sign-in before that, with the words the service has for it. */
const lapsed = account([connected], { mode: "sign-in-required", message: "sign in again" });
const GONE = "http://127.0.0.1:4780/api/auth", gone = { idpUrl: GONE, sub: "Kq3VtTn8XyRz5WbLm2PdHs7JcGf4Ue9A", mode: "account", hostSupport: "unknown", cloud: { state: "retrying" }, message: "Can't reach 127.0.0.1:4780. Cotal asks again by itself.", spaces: [] };
const accountsUnread = { ...working, spaces: [], status: { ...working.status, account: { mode: "unavailable", hostSupport: "unknown", message: UNREAD, unread: UNREAD }, managers: [], agents: [] } };
const RECORD = "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer.";
const unrecorded = (reason, more) => ({ ...working, status: { ...working.status, account: account([], { hostSupport: "unknown", reason: `computer-record-${reason}`, message: `${RECORD} ${more}` }), managers: [], agents: [] } });
const damagedRecord = { ...unrecorded("damaged", "Sign out and sign in again to list this computer anew."), replies: { "logout-review": { kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [] }, logout: { serverRevoked: true, localLoginCleared: true, removedRegistrations: [], computerRecord: "set-aside" } } };
const damagedSignIn = { kind: "damaged", digest: "a".repeat(64), names: ["Ada", "Grace"] };
const damagedWindow = { ...working, status: { ...working.status, account: { ...working.status.account, unread: "Cotal couldn't read idp-sessions.json." }, signInFile: damagedSignIn } };
const damagedRefusal = { code: "SCHEMA_INVALID", detail: { signInFile: damagedSignIn } };
const repairedStatus = page => page.evaluate(() => window.__status({ signInFile: undefined, account: { mode: "signed-out", spaces: [] } }));
const deleteAndSignIn = pressRecovery("Delete and sign in");
const signInAgain = pressRecovery("Sign in again: Saved sign-in");
const deleteSignIn = pressRecovery("Delete it: Saved sign-in");
function pressRecovery(label) { return page => page.getByRole("button", { name: label, exact: true }).click(); }
const silent = (code, detail) => ({ ...working, status: undefined, refusals: { status: { code, message: "The background service did not answer.", detail } } });
const takeover = { space: "acme", desired: true, observed: "not-requested", provider: SELF, custodyRecovery: { holder: SELF, candidate: "b".repeat(64) } };
const OWNER_MUST_ALLOW = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";
const portrait = { availability: "running", version: "0.230.0", location: "/Applications/Cotal.app", kind: "app", own: true, identityKnown: true, agents: ["reviewer (Claude Code)"], lines: [{ id: "a", label: "reviewer (Claude Code)", kind: "agent" }, { id: "h", label: "Acme Research's agent host", kind: "host" }] };
const unread = { service: { code: "OPERATION_FAILED", message: "no" } };
const lost = { "agent-app-install": { code: "DAEMON_LOST", message: "The background service ended." } };
const step = (name, space, consent, found, change) => ({ step: name, outcome: "fix", space, consent, found, change });
const oldRegistration = space => step("stale-registration", space, "remove-old-registration", `This computer still has an old registration in ${space}.`, "Remove the old registration and start the space again.");
const newRegistration = space => step("service-registration", space, "replace-service-registration", `This computer needs a new registration in ${space}.`, "Close the old request and send a new one. The space owner will be asked to approve this computer again.");
const plan = (...all) => ({ "repair-plan": { digest: "1".repeat(64), steps: all } });
/** What the service says when it is down, nobody stopped it, and the package it is registered with was removed from a folder that is still there. */
const removedPackage = silent("NOT_RUNNING", { installed: true, programRemoved: true, account: { idpUrl: CLOUD, label: "ada@example.com" } });
/** The one step of the plan for it, as the service words it. Agents that stop keep the window from moving the service by itself. */
const removedStep = more => ({ step: "service-owner", outcome: "fix", consent: "takeover", removed: true, owner: { kind: "cli" }, agents: [], found: "The background service points at a copy of Cotal that can't run from where it is now.", change: "Use this app for the background service.", ...more });
const MOVED_SAID = "The copy of Cotal that ran the background service was removed, so this app runs it now. 1 space was kept. Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings.";
const prompt = { event: "login-prompt", prompt: { verificationUriComplete: "https://cotal.cloud/device?user_code=WDJB-MJHT", userCode: "WDJB-MJHT", expiresAt: new Date(Date.now() + 580_000).toISOString() } };

const press = (role, name) => page => page.getByRole(role, { name }).first().click();
const turn = label => press("switch", `Use ${label} on this computer`);
const steps = (...all) => async page => { for (const step of all) { await step(page); await page.waitForTimeout(60); } };
const apps_ = press("button", /^Agent apps/), settings = press("button", /^Settings/);
const moreClaude = press("button", "More: Claude Code"), moreCodex = press("button", "More: Codex");
const signOutOwn = agent => press("button", `Sign out: Codex for ${agent} in acme`);
const removeCodex = press("button", "Remove: Codex"), updateCodex = press("button", "Update: Codex");
/** The person stopped the service somewhere else, while the window was open. */
const stopped = page => page.evaluate(() => window.__lose({ code: "NOT_RUNNING", message: "The background service did not answer.", detail: { installed: true, stopped: "by-you" } }));
/** On the page itself: what is said to a screen reader only stands outside it. */
const waitForText = text => page => page.locator("main").getByText(text).first().waitFor();
/** The service's row under a failure, with these of its buttons and no other. */
const rowKeeps = (failure, buttons) => async page => {
  await waitForText(failure)(page);
  for (const what of ["start", "stop", "restart", "remove"])
    if (await page.locator(`#service-${what}`).count() !== Number(buttons.includes(what))) throw new Error(`${what} under "${failure}"`);
};

/** A Codex that needs the Windows setting, and what its row still says while something else stands where the way to that setting was. */
const setting = { ...working, platform: "win32", apps: [apps[0], blocked({ reason: LINK_REFUSED, setting: "windows-developer-mode" }), ...none.slice(2, 3)] };
const reasonBeside = text => async page => {
  for (const said of [text, "Windows doesn't let this account make the link"]) await waitForText(said)(page);
  if (await page.getByRole("button", { name: /Windows Settings/ }).count()) throw new Error("the way to the setting stands there too");
};

/** Another account can write to Cotal's folder on Windows. The command stands on a line of its own. */
const homeWriter = { digest: "0".repeat(64), steps: [{ step: "cotal-home", outcome: "needs-you",
  found: "Cotal's folder needs repair: the Cotal home C:\\Users\\Ada\\AppData\\Local\\Cotal lets Users (S-1-5-32-545) write; nothing was written. Run the command in PowerShell. Afterwards only this account, Windows itself and administrators have access to the folder and items that inherit its permissions. Files and folders already inside keep their own access entries.\n& { $ErrorActionPreference = 'Stop'; $folder = Get-Item -LiteralPath 'C:\\Users\\Ada\\AppData\\Local\\Cotal' -Force; if ($folder -isnot [System.IO.DirectoryInfo] -or ($folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Choose a real Cotal folder' }; $acl = [System.Security.AccessControl.DirectorySecurity]::new(); $acl.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)', [System.Security.AccessControl.AccessControlSections]::Access); if ($PSVersionTable.PSEdition -eq 'Desktop') { $folder.SetAccessControl($acl) } else { [System.IO.FileSystemAclExtensions]::SetAccessControl($folder, $acl) } }" }] };
const showsHomeWriter = async page => {
  const card = page.getByRole("region", { name: "What Cotal found" });
  await card.getByText(/lets Users .* write; nothing was written.*Run the command in PowerShell/).waitFor();
  await card.getByRole("button", { name: "Check again" }).waitFor();
};
const windowsFolderRepair = { ...working, platform: "win32", replies: { "repair-plan": { digest: "a".repeat(64), steps: [
  { step: "folder-permissions", outcome: "fix", consent: "fix-file-access", digest: "b".repeat(64), found: "The Cotal folder C:\\Users\\Ada\\AppData\\Local\\Cotal lets Users write.",
    change: "The Cotal folder C:\\Users\\Ada\\AppData\\Local\\Cotal lets Users write. Afterwards only this account, Windows itself and administrators will have access to this folder and what inherits its permissions. Other accounts lose read and write access there, except where a file or folder has its own entry. Cotal does not check what is already in the folder. Fix the folder's permissions?" },
] } } };

export const scenes = [
  // Starting and setting up
  { name: "checking", native: { ...working, status: undefined, hold: ["status", "status-watch", "about"] } },
  { name: "first-run", native: fresh, expect: waitForText("Connect this computer") },
  { name: "first-run-other-host", native: fresh, act: press("button", "Use another server") },
  { name: "signing-in", native: { ...fresh, hold: ["login"], events: { login: [prompt] }, replies: { install: {} }, refusals: {} , status: { agents: [] } }, act: press("button", "Sign in"), expect: waitForText("WDJB-MJHT") },
  { name: "signing-in-no-browser", native: { ...fresh, refusals: { open_browser: "No browser." }, status: { agents: [] }, hold: ["login"], events: { login: [prompt] } }, act: press("button", "Sign in"), expect: waitForText("Your browser didn't open") },
  { name: "sign-in-declined", native: { ...fresh, status: { agents: [] }, refusals: {}, replies: { login: { outcome: "refused", reason: "denied", message: "No." } } }, act: press("button", "Sign in"), expect: waitForText("Sign-in was declined") },
  { name: "opened-link", native: { ...fresh, status: { agents: [] }, refusals: {}, link: `cotal://connect?idp=${encodeURIComponent(SELF)}&space=acme` } },
  { name: "opened-link-accounts-unread", native: { ...accountsUnread, link: `cotal://connect?idp=${encodeURIComponent(SELF)}&space=acme` }, expect: async page => {
    await waitForText("You can sign in once Cotal can read your saved accounts.")(page);
    if (await page.getByRole("button", { name: "Sign in", exact: true }).count()) throw new Error("a sign-in is offered that can't be saved");
    await page.getByRole("button", { name: "Not now" }).waitFor();
  } },
  // Using it
  { name: "connected", native: working, expect: waitForText("This computer is") },
  { name: "account-away", native: { ...working, status: { ...working.status, account: account([connected], { cloud: { state: "retrying", notice: "Can't reach Cotal Cloud. Running agents keep running. Cotal asks again by itself." } }) } }, expect: waitForText("Can't reach Cotal Cloud. Running agents keep running.") },
  { name: "account-away-no-space", native: { ...working, status: { ...working.status, agents: [], managers: [], account: account([], { cloud: { state: "retrying", notice: "Can't reach Cotal Cloud. Cotal asks again by itself." } }) } }, expect: waitForText("Can't reach Cotal Cloud. Cotal asks again by itself.") },
  { name: "connected-two-hosts", native: { ...working, spaces: [...catalog, listed("lab", "The lab with a name that is a good deal longer than a row is wide", "team", SELF)], status: { ...working.status, account: { ...account([connected]), accounts: [account([connected]), account([{ space: "lab", desired: true, observed: "unreachable" }], { idpUrl: SELF, label: "ada" })] }, managers: [host("acme"), starting("lab", { connection: { state: "unreachable" } })] } }, expect: waitForText("Can't reach one of your spaces") },
  { name: "space-hidden", native: working, act: press("button", "Hide: Launch week"), expect: async page => {
    await waitForText("1 hidden space")(page);
    if (await page.getByRole("switch", { name: "Use Launch week on this computer" }).count()) throw new Error("the hidden space is still on the list");
  } },
  { name: "spaces-hidden-shown", native: working, act: steps(press("button", "Hide: Launch week"), press("button", "Hide: Ada's space"), press("button", "Show hidden spaces")), expect: async page => {
    await waitForText("2 hidden spaces")(page);
    if (await page.getByRole("button", { name: /^Show again: / }).count() !== 2) throw new Error("both hidden spaces can be put back");
  } },
  { name: "no-agent-app", native: { ...working, apps: none, status: { state: "ready", account: account([connected]), managers: [host("acme", [])], agents: [] } }, expect: waitForText("Install an") },
  { name: "folder-keeps-agent-apps", native: { ...working, platform: "win32", status: { ...working.status, agents: [], managers: [{ ...host("acme"), state: "refused", hostingIntent: true, startupFailure: "folder-protection" }] }, replies: plan({ step: "cotal-home", outcome: "needs-you",
    found: "C:\\Users\\Ada\\AppData\\Roaming lets another account delete its contents. Take that right away from Users (S-1-5-32-545) there and on the folders above it, then try again. Cotal can't set up your agent apps until that is changed." }) }, expect: async page => {
    await page.getByRole("region", { name: "What Cotal found" }).getByText(/Take that right away from Users/).waitFor();
    await page.locator('#spaces [data-row="acme"], #spaces li').filter({ hasText: "Cotal can't use a folder it needs on this computer." }).getByRole("button", { name: /^Try again/ }).waitFor();
  } },
  { name: "trying-agent-apps-again", native: { ...working, status: { ...working.status, agents: [], managers: [host("acme", [{ agent: "claude", state: "unavailable", reason: "Claude wake channel setup failed: no channel" }])] }, hold: ["manager-start"] }, act: press("button", "Try again: Acme Research"), expect: waitForText("Trying to get your agent apps ready") },
  { name: "agent-apps-wait-for-a-workflow", native: { ...working, status: { ...working.status, agents: [], managers: [host("acme", [{ agent: "claude", state: "unavailable", reason: "Claude wake channel setup failed: no channel" }])] }, replies: { "manager-start": { ...host("acme"), reason: "The new Cotal version is waiting for a hosted workflow in space acme to finish." } } }, act: press("button", "Try again: Acme Research"), expect: waitForText("A workflow is running in this space") },
  { name: "no-space-yet", native: { ...working, status: { account: account(), managers: [], agents: [] } } },
  { name: "no-spaces-at-all", native: { ...working, spaces: [], status: { account: account(), managers: [], agents: [] } } },
  { name: "spaces-unread", native: { ...working, spaces: [], status: { account: account(), managers: [], agents: [] }, refusals: { spaces: { code: "OPERATION_UNKNOWN", message: "Cotal stopped waiting." } } }, expect: waitForText("Your spaces couldn't be read") },
  { name: "adding-the-first-space", native: { ...working, status: { account: account(), managers: [], agents: [] }, hold: ["setup"] }, act: turn("Acme Research"), expect: waitForText("Connecting your spaces") },
  { name: "adding-spaces", native: { ...working, hold: ["setup"], events: { setup: [{ event: "setup-progress", progress: { step: "applications", outcome: "", detail: "" } }] } }, act: steps(turn("Ada's space"), turn("Launch week")), expect: waitForText("Looking for your agent apps") },
  // What is still to come is counted from the moment the window opens.
  { name: "connecting", get native() { return { ...working, status: { ...working.status, account: account([away("acme"), away("personal"), away("launch")]), agents: [], managers: [
    starting("acme", { startup: { progress: 9, elapsedSeconds: 95, startedAt: later(-95_000), step: "clearing", done: 15_434, total: 25_303 } }), starting("personal", { startup: { progress: 1, elapsedSeconds: 8, startedAt: later(-8_000), step: "asking" } }), starting("launch", { startup: { progress: 3, elapsedSeconds: 41, startedAt: later(-41_000), step: "joining" } })] } }; }, expect: async page => { await waitForText("(60%)")(page); await page.locator("#status-word").getByText("Connecting", { exact: true }).waitFor({ state: "attached" }); } },
  { name: "connecting-first-space", get native() { return { ...working, status: { ...working.status, account: account([away("acme")]), agents: [], managers: [starting("acme", { startupPhase: { kind: "program", startedAt: later(-12_000) } })] } }; }, expect: waitForText("This takes longer the first time") },
  { name: "connecting-waits", get native() { return { ...working, status: { ...working.status, account: account([connected, away("personal"), away("launch")]), managers: [
    host("acme"), waiting("personal", { exitsInARow: 3, nextTryAt: later(28_000) }), waiting("launch", { exitsInARow: 1, nextTryAt: later(9_000), connection: { state: "unreachable" } })] } }; }, expect: waitForText("It didn't connect 3 times in a row.") },
  { name: "add-refused", native: { ...working, refusals: { setup: { code: "DEPENDENCY_UNAVAILABLE", message: "The space gave an answer that Cotal can't use.", native: { code: "REFUSED" } } } }, act: turn("Ada's space"), expect: waitForText("The space gave an answer that Cotal can't use.") },
  { name: "add-unanswered", native: { ...working, refusals: { setup: { code: "DEPENDENCY_UNAVAILABLE", message: "No answer.", native: { code: "UNREACHABLE" } } } }, act: turn("Ada's space"), expect: waitForText("Your space doesn't answer yet. Cotal keeps trying.") },
  { name: "late-cancel-asks", native: { ...working, hold: ["setup"], events: { setup: [{ event: "setup-progress", progress: { step: "connect", outcome: "", detail: "" } }] } }, act: steps(turn("Launch week"),
    page => page.evaluate(change => window.__status(change), { account: account([connected, { ...connected, space: "launch" }]), managers: [host("acme"), host("launch")] }),
    press("button", "Cancel: Launch week"), page => page.evaluate(() => window.__end("setup", { code: "USAGE_INVALID", message: "You stopped this.", native: { code: "CANCELLED" } }))), expect: waitForText("Keep it on"), waits: true },
  { name: "removing-asks", native: { ...working, replies: { "service-disconnect-review": { kind: "service-disconnect-review", space: "acme", agents: [{ id: "a1", name: "reviewer", application: "claude-code" }] } } }, act: turn("Acme Research"), expect: waitForText("Turn off Acme Research on this computer?"), waits: true },
  { name: "removing", native: { ...working, hold: ["service-disconnect"] }, act: turn("Acme Research"), expect: waitForText("Turning it off") },
  { name: "moving-asks", native: { ...working, status: { ...working.status, account: account([{ space: "acme", desired: true, observed: "not-requested", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }]) } }, act: press("button", /^Move to this account/), expect: waitForText("to your account at Cotal Cloud?"), waits: true },
  { name: "add-unconfirmed-asks", native: { ...working, refusals: { setup: { code: "OPERATION_UNKNOWN", message: "No answer." } } }, act: steps(turn("Ada's space"), press("button", "Dismiss"), press("button", "Check again: Ada's space")), expect: waitForText("whether this space is on"), waits: true },
  { name: "moving-from-other-account-asks", native: { ...working, status: { ...working.status, account: { ...account([takeover]), accounts: [account([], { idpUrl: SELF, label: undefined, mode: "signed-out", hostSupport: "unknown" }), account([takeover])] } } }, act: press("button", "Move to this account: Acme Research"), expect: waitForText("It's set up with a sign-in at cloud.example.com"), waits: true },
  { name: "spaces-of-nobody", native: { ...working, spaces: [listed("acme", "Acme Research"), listed("lab", "The lab", "team", SELF)], status: { ...working.status, account: { ...account([connected]), accounts: [account([connected]), account([], { idpUrl: SELF, label: "ada@example.com", mode: "per-space", hostSupport: "unsupported" })] }, managers: [host("acme"), host("lab"), host("stray")], agents: [{ space: "acme", state: "read", agents: [agent("reviewer"), agent("old-helper", { state: "exited" })] }, { space: "lab", state: "unreadable", message: "No answer." }] } }, expect: waitForText("which account it belongs to") },
  { name: "spaces-partly-read", native: { ...working, replies: { spaces: { spaces: [], unreadable: 2 } }, status: { account: account(), managers: [], agents: [] } }, expect: waitForText("there may be more") },
  { name: "spaces-refresh-failed-and-partly-read", native: { ...working, replies: { spaces: { spaces: catalog, refresh: "failed", failedProviders: [CLOUD], unreadable: 1 } } }, expect: waitForText(/Cotal Cloud couldn't be refreshed.*there may be more/) },
  { name: "space-shown", native: { ...working, status: { ...working.status, account: account([connected, { space: "launch", desired: true, observed: "not-requested", lastRefusal: "not-signed-in" }]) } }, act: press("button", "Show this space") },
  { name: "stopping-agent-asks", native: working, act: press("button", "Stop reviewer"), expect: waitForText("It ends what it is working on now."), waits: true },
  // Trouble
  { name: "offline", native: { ...working, status: { ...working.status, account: account([{ space: "acme", desired: true, observed: "offline" }]), managers: [starting("acme", { connection: { state: "offline" } })] } }, expect: waitForText("No internet connection") },
  { name: "space-needs-you", native: { ...working, status: { ...working.status, account: account([{ space: "acme", desired: true, observed: "refused", lastRefusal: OWNER_MUST_ALLOW }, { space: "launch", desired: true, observed: "refused" }]), managers: [starting("acme", { state: "refused", lastRefusal: OWNER_MUST_ALLOW }), starting("launch", { state: "refused" })] } }, expect: waitForText("The space owner needs to allow this computer") },
  { name: "sign-in-expired", native: { ...working, status: { ...working.status, account: account([connected], { mode: "sign-in-required" }) } }, expect: waitForText("to keep this computer connected") },
  { name: "service-stopped", native: silent("NOT_RUNNING", { installed: true, stopped: "by-you" }), expect: waitForText("The background service is") },
  { name: "service-stopped-spaces", native: working, act: stopped, expect: waitForText("while the background service is stopped") },
  { name: "service-stopping", native: { ...working, hold: ["stop"] }, act: steps(settings, press("button", "Stop the background service"), press("button", /^Stop$/), press("button", "Home")), expect: waitForText("The background service is stopping") },
  { name: "service-starting", native: { ...working, hold: ["start"] }, act: steps(stopped, press("button", "Start background service")), expect: waitForText("Waiting for the background service") },
  { name: "service-not-running", native: { ...silent("NOT_RUNNING", { account: { idpUrl: CLOUD, label: "ada@example.com" } }), platform: "win32" }, expect: waitForText("The background service") },
  { name: "service-not-running-settings", native: { ...silent("NOT_RUNNING", { account: { idpUrl: CLOUD, label: "ada@example.com" } }), platform: "win32", replies: { service: { ...portrait, availability: "unknown", version: null, location: null, kind: null, own: false, identityKnown: false, agents: null, lines: null } } }, act: settings, expect: waitForText("ada@example.com") },
  // The npm copy that ran the service was removed. Agents that would stop keep the window from moving it, so it asks, with the one button.
  { name: "service-removed", native: { ...removedPackage, replies: plan(removedStep({ agents: [{ space: "acme", name: "reviewer", application: "Claude Code" }] })) }, expect: waitForText("The background service's program was removed") },
  { name: "service-removed-asks", native: { ...removedPackage, replies: plan(removedStep({ agents: [{ space: "acme", name: "reviewer", application: "Claude Code" }] })) }, act: press("button", "Use this app"), expect: waitForText("This moves it to this app"), waits: true },
  // Nothing stops with it, so the window moves it by itself, once, and says what it did and the way back.
  { name: "service-removed-moved", native: { ...removedPackage, replies: { ...plan(removedStep()), "repair-apply": { steps: [{ ...removedStep(), changed: MOVED_SAID }], repaired: true, remaining: [] } } }, expect: waitForText("If you don't want that, choose Remove under Background service in Settings.") },
  // A failure keeps the buttons that fit beside it, and what failed has its own button in it.
  { name: "service-start-refused", native: { ...silent("NOT_RUNNING", { installed: true, stopped: "by-you" }), refusals: { ...silent("NOT_RUNNING", { installed: true, stopped: "by-you" }).refusals, start: { code: "PERMISSION_DENIED", message: "A folder is open to other accounts." } } }, act: steps(settings, press("button", "Start the background service")), expect: rowKeeps("The background service didn't start", ["remove"]) },
  { name: "service-remove-refused", native: { ...working, refusals: { "remove-service": { code: "TARGET_UNAVAILABLE", message: "We couldn't tell what set it up." } } }, act: steps(settings, press("button", "Remove the background service"), press("button", /^Remove$/)), expect: rowKeeps("The background service is still set up", ["restart", "stop"]) },
  { name: "service-disk-full", native: silent("DISK_FULL"), expect: waitForText("Your disk is full") },
  { name: "service-found-other-copy", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: { "repair-plan": { digest: "1".repeat(64), steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", found: "Another copy of Cotal runs the background service.", change: "", owner: { kind: "cli" }, agents: [{ space: "acme", name: "reviewer", application: "Claude Code" }] }] } } }, act: press("button", "Use this app"), expect: waitForText("This moves it to this app") },
  { name: "older-service-restarting", native: { ...working, hold: ["restart"] }, act: steps(settings, press("button", "Restart the background service"), press("button", /^Restart$/), press("button", "Home")) },
  { name: "fix-waits", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: { "repair-plan": { digest: "1".repeat(64), steps: [{ step: "service-owner", outcome: "unchecked", found: "Another change to the background service is still running." }] } } }, expect: async page => {
    await waitForText("Another change to the background service is still running.")(page);
    if (await page.getByRole("button", { name: "Check again" }).count()) throw new Error("a button to look again stands beside words that say Cotal does it");
  }, waits: true },
  { name: "fix-several", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: plan(oldRegistration("acme"), newRegistration("launch")) }, act: settings, expect: waitForText("Review changes"), waits: true },
  { name: "fix-several-asks", native: { ...working, status: { ...working.status, recovery: { state: "needed" } }, replies: plan(oldRegistration("acme"), newRegistration("launch")) }, act: steps(settings, press("button", "Review changes")), expect: waitForText("This makes 2 changes:"), waits: true },
  { name: "fix-changed-asks", native: { ...working, status: { ...working.status, managers: [{ space: "acme", state: "refused", hostingIntent: true, startupFailure: "manager-cleanup-repair-required" }] }, replies: plan(newRegistration("acme")) }, act: press("button", /^Remove old registration/), expect: waitForText("this is what it would do now:"), waits: true },
  // Agent apps
  { name: "apps", native: working, act: apps_, expect: waitForText("Signed in, version 2.1.332") },
  { name: "app-more", native: maintenance, act: steps(apps_, moreCodex), expect: async page => {
    const actions = page.getByRole("group", { name: "Codex actions" });
    for (const name of ["Update: Codex", "Sign out: Codex", "Remove: Codex", "Close"]) await actions.getByRole("button", { name }).waitFor();
  }, waits: true },
  { name: "app-more-closed", native: maintenance, act: steps(apps_, moreCodex, press("button", /^Close$/)), expect: async page => {
    await page.getByRole("button", { name: "More: Codex", expanded: false }).waitFor();
    if (await page.getByRole("group", { name: "Codex actions" }).count()) throw new Error("Close left the actions open");
  }, waits: true },
  { name: "app-older-service-actions", native: working, act: apps_, expect: async page => {
    await waitForText("Signed in, version 0.174.0")(page);
    if (await page.getByRole("button", { name: "More: Codex" }).count()) throw new Error("An older list offered maintenance");
  } },
  { name: "app-remove-after-update", native: { ...maintenance, apps: [signOutApp, { ...apps[1], signOut: true, update: true, removeAfterUpdate: true }, ...missing] }, act: steps(apps_, moreCodex), expect: async page => {
    await waitForText("Codex changed since Cotal installed it. After an update here, you can also remove it.")(page);
    if (await page.getByRole("button", { name: "Remove: Codex" }).count()) throw new Error("Remove is offered for a copy that changed");
  }, waits: true },
  { name: "app-remove-asks", native: maintenance, act: steps(apps_, moreCodex, removeCodex), expect: waitForText("If Codex is open in a terminal, close it first. Your sign-in, settings and chats stay."), waits: true },
  { name: "app-remove-blocked", native: removalWithAgents, act: steps(apps_, moreCodex, removeCodex), expect: async page => {
    await waitForText("Stop release-notes first, then remove Codex.")(page);
    if (await page.getByRole("button", { name: /^Remove/ }).count()) throw new Error("Remove is available with a running agent");
  }, waits: true },
  { name: "app-remove-unreadable", native: { ...maintenance, status: { ...working.status, agents: [{ space: "acme", state: "unreadable" }] } },
    act: steps(apps_, moreCodex, removeCodex), expect: waitForText("Cotal can't confirm which agents are running, so it can't remove Codex yet."), waits: true },
  { name: "app-remove-reviewed-after-check", native: { ...maintenance, status: { ...working.status, agents: [{ space: "acme", state: "unreadable" }] } },
    act: steps(apps_, moreCodex, removeCodex, page => page.evaluate(() => { window.__scene.status.agents = []; }),
      page => page.locator('[data-row="Codex"]').getByRole("button", { name: "Check again" }).click()),
    expect: waitForText("Remove Codex from this computer?"), waits: true },
  { name: "app-removed", native: { ...maintenance, replies: { "agent-app-remove": { app: none[1] } } },
    act: steps(apps_, moreCodex, removeCodex, press("button", /^Remove$/)), expect: waitForText("Codex was removed from this computer.") },
  { name: "app-removed-other-copy", native: { ...maintenance, apps: [signOutApp, maintained, openCode, ...missing.slice(1)], replies: { "agent-app-remove": { app: { ...openCode, remove: undefined }, otherCopy: true } } },
    act: steps(apps_, press("button", "More: OpenCode"), press("button", "Remove: OpenCode"), press("button", /^Remove$/)), expect: waitForText("Cotal's copy of OpenCode was removed. Another copy is still on this computer.") },
  { name: "app-remove-still-open", native: { ...maintenance, refusals: { "agent-app-remove": { code: "OPERATION_FAILED", message: "Codex is still open. Close it, then try again. Nothing was removed." } } },
    act: steps(apps_, moreCodex, removeCodex, press("button", /^Remove$/)), expect: waitForText("Codex is still open. Close it, then try again. Nothing was removed.") },
  { name: "app-updated", native: { ...maintenance, replies: { "agent-app-update": { app: { ...maintained, version: "0.175.0" } } } },
    act: steps(apps_, moreCodex, updateCodex), expect: waitForText("Codex is now at version 0.175.0.") },
  { name: "app-up-to-date", native: { ...maintenance, replies: { "agent-app-update": { app: maintained } } },
    act: steps(apps_, moreCodex, updateCodex), expect: waitForText("Codex is now at version 0.174.0.") },
  { name: "app-update-running", native: { ...maintenance, hold: ["agent-app-update"] }, act: steps(apps_, moreCodex, updateCodex, moreClaude), expect: async page => {
    await page.locator('[data-row="Codex"]').getByRole("button", { name: "Cancel" }).waitFor();
    await page.getByRole("button", { name: "Sign out: Claude Code" }).waitFor();
  } },
  { name: "app-can-sign-out", native: signOutHome, act: steps(apps_, moreClaude), expect: page => page.getByRole("button", { name: "Sign out: Claude Code" }).waitFor() },
  { name: "app-sign-out-asks", native: { ...signOutHome, status: { ...signOutHome.status, agents: [{ ...agents[0], agents: [...agents[0].agents, agent("writer", { terminal: false })] }] } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code")), expect: async page => {
    await page.getByRole("button", { name: "Stop the agents and sign out" }).waitFor();
    await waitForText("Signing out also deletes your sign-ins for tools you added to Claude Code, and the secrets of its plugins.")(page);
  }, waits: true },
  { name: "app-sign-out-running", native: { ...signOutHome, hold: ["agent-app-sign-out"], events: { "agent-app-sign-out": [{ event: "agent-app-progress", line: "Checking and stopping the affected agents…" }] } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code"), press("button", "Stop the agent and sign out")), expect: waitForText(/Checking and stopping/) },
  { name: "app-signed-out", native: { ...signOutHome, replies: { "agent-app-sign-out": appSignedOut } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code"), press("button", "Stop the agent and sign out")), expect: waitForText("Signed out here. If Claude Code couldn't reach Anthropic, the old sign-in may still work until you end it at claude.ai/settings/claude-code.") },
  { name: "app-sign-out-incomplete", native: { ...signOutHome, replies: { "agent-app-sign-out": { ...appSignedOut, signOut: { ...appSignedOut.signOut, remaining: ["Claude Code sign-in from the environment, which Cotal can't remove"], running: [{ space: "acme", lifecycleUid: "uid-reviewer" }] } } } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code"), press("button", "Stop the agent and sign out")), expect: waitForText("Sign-out is incomplete.") },
  { name: "app-sign-out-unreadable", native: { ...signOutHome, status: { ...signOutHome.status, agents: [{ space: "acme", state: "unreadable" }] } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code")), expect: async page => {
    const row = page.locator('[data-row="Claude Code"]');
    await row.getByRole("button", { name: "Check again" }).waitFor();
    await row.getByRole("button", { name: "Close" }).waitFor();
  }, waits: true },
  { name: "app-sign-out-space-leaving", native: { ...signOutHome, status: { ...signOutHome.status, account: account([{ ...connected, desired: false, removal: { state: "running" } }]) } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code")), expect: waitForText("Cotal can't confirm which agents are running, so it can't sign out yet."), waits: true },
  { name: "app-sign-out-reviewed-after-check", native: { ...signOutHome, status: { ...signOutHome.status, agents: [{ space: "acme", state: "unreadable" }] } }, act: steps(apps_, moreClaude, press("button", "Sign out: Claude Code"),
    page => page.evaluate(fresh => { window.__scene.status.agents = fresh; }, agents), page => page.locator('[data-row="Claude Code"]').getByRole("button", { name: "Check again" }).click()),
    expect: waitForText(/To use another account, sign in again afterwards/), waits: true },
  { name: "app-own-sign-in", native: ownSignIns, act: apps_, expect: waitForText("release-notes in acme has a Codex sign-in of its own.") },
  { name: "app-own-sign-in-unread", native: { ...ownSignIns, apps: [apps[0], { ...ownSignInApp, unreadSignIns: ["C:\\Users\\Ada\\AppData\\Local\\Cotal\\daemon\\acme\\manager\\.cotal\\codex\\acme-docs-0123456789ab"] }, ...missing] }, act: apps_, expect: waitForText("If you don't need it, delete that folder.") },
  { name: "app-own-sign-in-asks", native: ownSignIns, act: steps(apps_, signOutOwn("release-notes")), expect: waitForText("This ends release-notes and its conversation for good. Cotal deletes the sign-in from this computer. It doesn't end it at OpenAI. Your own Codex sign-in stays."), waits: true },
  { name: "app-own-sign-in-asleep", native: ownSignIns, act: steps(apps_, signOutOwn("triage")), expect: waitForText("triage isn't running now. Without this sign-in it can't go on with its conversation. Cotal deletes the sign-in from this computer. It doesn't end it at OpenAI. Your own Codex sign-in stays."), waits: true },
  { name: "app-own-sign-in-ended", native: { ...ownSignIns, replies: { "agent-app-sign-out": { app: { ...ownSignInApp, ownSignIns: ownSignInApp.ownSignIns.slice(1) } } } }, act: steps(apps_, signOutOwn("release-notes"), press("button", "End the agent and sign out")), expect: async page => {
    await page.getByRole("button", { name: "Sign out: Codex for release-notes in acme" }).waitFor({ state: "detached" });
    await waitForText("triage in acme has a Codex sign-in of its own.")(page);
  } },
  { name: "app-own-sign-in-left", native: { ...ownSignIns, refusals: { "agent-app-sign-out": { code: "OPERATION_UNKNOWN", outcome: "unknown", message: "No agent can start with this sign-in any more, but it is still on this computer, because release-notes may still be running. It goes when that agent has ended." } } }, act: steps(apps_, signOutOwn("release-notes"), press("button", "End the agent and sign out")), expect: waitForText("No agent can start with this sign-in any more") },
  { name: "app-sign-out-leaves-own", native: { ...ownSignIns, apps: [apps[0], { ...ownSignInApp, signOut: true }, ...missing] }, act: steps(apps_, moreCodex, page => page.getByRole("button", { name: "Sign out: Codex", exact: true }).click()), expect: async page => {
    await page.getByRole("button", { name: "Sign out", exact: true }).first().waitFor();
    await waitForText("OpenAI may also sign you out of Codex on your other computers. It may also end the sign-ins that agents have for themselves.")(page);
    if (await page.getByText("Cotal will stop release-notes").count()) throw new Error("an agent with a sign-in of its own would be stopped");
  }, waits: true },
  { name: "apps-three-at-once", native: { ...working, apps: none, hold: ["agent-app-install"], events: { "agent-app-install": [{ event: "agent-app-progress", line: "Downloading the installer from its maker" }] } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Install: Codex"), press("button", "Install: pi")) },
  { name: "app-install-failed", native: { ...working, apps: none, refusals: { "agent-app-install": { code: "OPERATION_FAILED", message: "the installer stopped with exit code 1", native: { code: "INSTALLER_FAILED", detail: "curl: (56) Recv failure: Connection reset by peer\nerror: the download did not finish" } } } }, act: steps(apps_, press("button", "Install: Claude Code")), expect: waitForText("Claude Code wasn't installed") },
  { name: "app-end-unseen", native: { ...working, apps: none, refusals: { "agent-app-install": { code: "OPERATION_UNKNOWN", message: "Cotal stopped waiting, and can't tell whether this finished." } } }, act: steps(apps_, press("button", "Install: Claude Code")), expect: waitForText("This may not have finished") },
  { name: "app-installed-beside-an-agent", native: { ...working, apps: none, replies: { "agent-app-install": { app: installed[0] } } }, act: steps(apps_, page => page.evaluate(now => { window.__scene.apps = now; }, installed), press("button", "Install: Claude Code")), expect: waitForText("Claude Code is installed.") },
  { name: "recovery-restart-asks", native: { ...working, apps: none, refusals: lost, replies: { service: portrait } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Restart background service")), expect: waitForText("These spaces are still connecting"), waits: true },
  { name: "recovery-restart-unread", native: { ...working, apps: none, refusals: { ...lost, ...unread } }, act: steps(apps_, press("button", "Install: Claude Code"), press("button", "Restart background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "recovery-remove-asks", native: { ...fresh, refusals: { ...fresh.refusals, install: { code: "CONFLICT", message: "in use", native: { code: "LEFTOVER_IN_USE" } } }, replies: { service: { availability: "absent", version: null, kind: null, own: false, identityKnown: true, agents: null, lines: null } } }, act: steps(press("button", "Sign in"), press("button", "Remove the old service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "app-signing-in", native: { ...working, apps: [app("claude", "Claude Code", "signed-out", { version: "2.1.332" }), ...none.slice(1)], hold: ["agent-app-sign-in"], events: { "agent-app-sign-in": [{ event: "agent-app-progress", line: "https://claude.ai/oauth/authorize?code=true" }] } }, act: steps(apps_, press("button", "Sign in: Claude Code")), expect: waitForText("Your browser opened its sign-in page.") },
  { name: "apps-in-claude-app", native: { ...working, apps: [app("claude", "Claude Code", "signed-out", { version: "2.1.340", desktopApp: "Claude", install: { source: "claude.ai" } }), ...none.slice(1)] }, act: apps_, expect: waitForText("Cotal uses the copy inside the Claude desktop app.") },
  { name: "apps-claude-app-unread", native: { ...working, apps: [app("claude", "Claude Code", "missing", { missing: ["claude"], unread: "/Users/ada/Library/Application Support/Claude/claude-code can't be read (EACCES)", install: { source: "claude.ai" } }), ...none.slice(1)] }, act: apps_, expect: waitForText("Cotal can't tell whether it's installed.") },
  { name: "apps-windows", native: { ...working, platform: "win32", apps: [...none.slice(0, 2), app("opencode", "OpenCode", "missing", { install: undefined }), missing[1], app("jcode", "Jcode", "missing", { install: undefined, unmanaged: "never" }), app("hermes", "Hermes", "installed", { version: "0.13.10", unmanaged: "terminal" })] }, act: apps_, expect: waitForText("on Windows") },
  { name: "apps-windows-setting", native: setting, act: apps_, expect: async page => {
    await waitForText("Opening Settings changes nothing.")(page);
    if (await page.getByRole("button", { name: "Open Windows Settings: Codex" }).count() !== 1) throw new Error("there is no way to the setting");
  } },
  // Only an app from another package, or Claude Code, is set up for one space, so only those ask which.
  { name: "apps-windows-setting-asks", native: { ...setting, apps: setting.apps.map(item => item.name === "codex" ? { ...item, package: "codex-for-teams" } : item), status: { ...working.status, account: account([connected, { ...connected, space: "launch" }]), managers: [host("acme"), host("launch")] } }, act: steps(apps_, press("button", "Set up chats: Codex")), expect: reasonBeside("Which space should your chats"), waits: true },
  { name: "apps-windows-setting-failed", native: { ...setting, refusals: { "agent-app-setup": { code: "OPERATION_FAILED", message: "The setup ended." } } }, act: steps(apps_, press("button", "Set up chats: Codex")), expect: reasonBeside("Your chats weren't set up") },
  { name: "apps-windows-unclear", native: { ...working, platform: "win32", apps: [apps[0], blocked({ reason: "Cotal couldn't check whether Windows lets Codex agents use your sign-in. The next agent you start shows it." }), ...none.slice(2, 3)] }, act: apps_, expect: async page => {
    await waitForText("couldn't check whether Windows")(page);
    if (await page.getByRole("button", { name: /Windows Settings/ }).count()) throw new Error("a setting is offered that nobody knows to be in the way");
  } },
  { name: "apps-linux-sandbox", native: { ...working, platform: "linux", apps: [apps[0], blocked(SANDBOX), ...none.slice(2)] }, act: apps_, expect: async page => {
    await waitForText("doesn't let it make one.")(page);
    await waitForText(SANDBOX.command.effect)(page);
    for (const name of ["Copy the command that allows it: Codex", "Copy the command that takes it back: Codex"]) if (await page.getByRole("button", { name }).count() !== 1) throw new Error(`there is no button "${name}"`);
  } },
  { name: "codex-replace-asks", native: { ...working, platform: "win32", apps: none, refusals: { "agent-app-install": { code: "OPERATION_FAILED", message: "Older Codex.", native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: "C:\\Users\\ada\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin" } } } } }, act: steps(apps_, press("button", "Install: Codex")), expect: waitForText("The older Codex is in") },
  { name: "chats-ask-which-space", native: { ...working, apps: [app("claude", "Claude Code", "signed-in", { version: "2.1.332", chats: { title: "Your own chats", setup: true, rows: [{ action: "connector", state: "off" }] } }), ...none.slice(1)], status: { ...working.status, account: account([connected, { ...connected, space: "launch" }]), managers: [host("acme"), host("launch")] } }, act: steps(apps_, press("button", /Set up chats/)), expect: waitForText("Which space should your chats"), waits: true },
  { name: "apps-other-copy", native: { ...working, replies: { "agent-apps": { management: "other-copy", serviceOwner: { kind: "cli" }, apps } } }, act: apps_, expect: waitForText("Another copy of Cotal") },
  { name: "apps-unreadable", native: { ...working, refusals: { "agent-apps": { code: "OPERATION_FAILED", message: "the list could not be read" } } }, act: apps_, expect: waitForText("Your agent apps couldn't be read") },
  // Settings
  { name: "settings", native: working, act: settings, expect: waitForText("Open at login") },
  { name: "settings-windows-pin", native: { ...working, platform: "win32", presence: { pinOffer: true } }, act: settings, expect: waitForText("Pin Cotal to the taskbar") },
  { name: "settings-windows-pin-refused", native: { ...working, platform: "win32", presence: { pinMessage: "Windows or your administrator does not allow taskbar pin requests." } }, act: settings, expect: waitForText("does not allow taskbar pin requests") },
  { name: "settings-rename", native: working, act: steps(settings, press("button", "Rename")) },
  { name: "settings-stop-asks", native: { ...working, replies: { service: portrait } }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("These spaces are still connecting"), waits: true },
  { name: "settings-stop-unseen", native: { ...working, refusals: { stop: { code: "OPERATION_UNKNOWN", message: "Cotal couldn't confirm that the background service ended." } }, replies: { service: portrait } }, act: steps(settings, press("button", "Stop the background service"), page => page.getByRole("group").getByRole("button").first().click()), expect: waitForText("This may not have finished") },
  { name: "settings-stop-unread", native: { ...working, refusals: unread }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "settings-stop-reading", native: { ...working, hold: ["service"] }, act: steps(settings, press("button", "Stop the background service")), expect: waitForText("Checking which agents are running."), waits: true },
  { name: "settings-remove-asks", native: { ...working, replies: { service: portrait } }, act: steps(settings, press("button", "Remove the background service")), expect: waitForText("Running now:"), waits: true },
  { name: "settings-remove-lists-spaces", native: { ...working, status: { ...working.status, account: account([connected], { desiredRevision: 4 }) }, replies: { service: portrait } }, act: steps(settings, press("button", "Remove the background service")), expect: waitForText("acme still lists this computer. To remove it there, go to Computers in Cotal Cloud."), waits: true },
  { name: "settings-remove-unread", native: { ...working, refusals: unread }, act: steps(settings, press("button", "Remove the background service")), expect: waitForText("check which agents are running"), waits: true },
  { name: "settings-sign-out-asks", native: { ...working, replies: { "logout-review": { kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [{ space: "acme", agents: [{ id: "a1", name: "reviewer", application: "claude-code" }] }] } } }, act: steps(settings, press("button", "Sign out of Cotal Cloud")), waits: true },
  { name: "settings-account-signed-out", native: { ...working, spaces: [], status: { ...working.status, account: { idpUrl: SELF, mode: "signed-out", hostSupport: "unknown", spaces: [] }, managers: [], agents: [] }, replies: { "logout-review": { kind: "logout-review", idp: SELF, mode: "ordinary", account: { kind: "absent" }, spaces: [] }, logout: { kind: "logout", localLogin: "absent", serverRevoked: null } } }, act: settings, expect: async page => { await page.getByRole("button", { name: "Remove cloud.example.com from this list" }).waitFor(); } },
  // An account without a name, whose server is gone.
  ...["settings-account-gone", "settings-sign-out-unconfirmed"].map((name, at) => ({ name, native: { ...working, status: { ...working.status, account: { ...gone, accounts: [gone, account([connected])] } },
    replies: { "logout-review": { kind: "logout-review", idp: GONE, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [] }, logout: { kind: "logout", serverRevoked: false, localLoginCleared: true, removedRegistrations: [] } } },
    act: at ? steps(settings, press("button", "Sign out of 127.0.0.1:4780"), press("button", /^Sign out$/), page => page.evaluate(account => window.__status({ account }), working.status.account)) : settings, expect: async page => {
      await (at ? page.getByText("To sign in there again, choose Add account in Settings and enter http://127.0.0.1:4780.").first().waitFor() : waitForText("Can't reach 127.0.0.1:4780.")(page));
      if (await page.getByText(gone.sub).count()) throw new Error("an account's id is shown");
    } })),
  { name: "settings-remove-spaces-asks", native: { ...working, status: { ...working.status, account: account([connected, { ...connected, space: "launch" }]), managers: [host("acme"), host("launch")] }, reviews: { acme: ["reviewer"], launch: [] } }, act: steps(settings, press("button", "Turn off spaces: Cotal Cloud")), expect: waitForText("Turn off your spaces at Cotal Cloud"), waits: true },
  { name: "settings-restart-changed", native: { ...working, status: { ...working.status, pid: 1 }, replies: { service: portrait } }, act: steps(settings, press("button", "Restart the background service"), page => page.evaluate(() => window.__status({ pid: 2 }))), expect: waitForText("changed in the meantime"), waits: true },
  { name: "settings-other-copy", native: { ...working, replies: { service: { ...portrait, own: false, kind: "cli", location: "/usr/local/bin/cotal" } } }, act: settings, expect: waitForText("Another copy of Cotal set it up") },
  { name: "settings-other-copy-stopped", native: { ...silent("NOT_RUNNING", { installed: true, stopped: "by-you" }), replies: { service: { ...portrait, own: false, kind: "cli", location: "/usr/local/bin/cotal", availability: "stopped", agents: [], lines: [] } } }, act: settings, expect: async page => {
    await waitForText("Choose Use this app to run it from here.")(page);
    if (await page.locator("#service-start").count()) throw new Error("another copy's service is offered a Start that is refused");
  } },
  { name: "settings-account-message", native: { ...working, status: { ...working.status, account: account([connected], { message: "Cotal Cloud answered with an error. Cotal asks again by itself." }) } }, act: settings, expect: waitForText("Cotal asks again by itself.") },
  { name: "home-accounts-unread", native: accountsUnread, expect: async page => {
    await waitForText("so it can't check the accounts")(page);
    if (await page.locator("#recover").count()) throw new Error("a sign-in is offered that can't be saved");
  } },
  { name: "home-computer-record", native: damagedRecord, expect: waitForText("Sign out and sign in again to list this computer anew.") },
  { name: "home-computer-record-newer", native: unrecorded("newer", "A newer version of Cotal may have written it. Update Cotal."), expect: async page => {
    await waitForText("Update Cotal.")(page);
    if (await page.locator("#recover").count()) throw new Error("a sign-out is offered that keeps the record");
  } },
  { name: "settings-computer-record-asks", native: damagedRecord, act: pressRecovery("Sign out"), expect: async page => page.locator("main").getByRole("button", { name: "Sign out", exact: true }).waitFor(), waits: true },
  { name: "settings-computer-record-done", native: damagedRecord, act: steps(pressRecovery("Sign out"), page => page.locator("main").getByRole("button", { name: "Sign out", exact: true }).click()), expect: page => page.getByText("You can remove the old one on the Computers page.").first().waitFor() },
  { name: "settings-add-account", native: { ...working, status: { ...working.status, account: account([connected], { idpUrl: SELF }) } }, act: steps(settings, press("button", "Add account")), expect: async page => {
    if (await page.evaluate(() => document.activeElement?.textContent) !== "Cotal Cloud") throw new Error("the next press could start a sign-in");
  } },
  { name: "settings-add-server", native: working, act: steps(settings, press("button", "Add account")), expect: async page => page.getByLabel("Web address").waitFor() },
  { name: "settings-add-server-mistyped", native: working, act: steps(settings, press("button", "Add account"), page => page.getByLabel("Web address").fill("http://cotal.example.com"), page => page.locator("form").getByRole("button", { name: "Sign in" }).click()), expect: waitForText("Use an address that starts with https://") },
  { name: "settings-add-server-not-cotal", native: { ...working, replies: { login: { outcome: "failed", reason: "authorization-refused", notCotal: true, message: "No." } } }, act: steps(settings, press("button", "Add account"), page => page.getByLabel("Web address").fill("cotal.example.com"), page => page.locator("form").getByRole("button", { name: "Sign in" }).click()), expect: waitForText("This address didn't answer as Cotal") },
  { name: "home-damaged-sign-in", native: damagedWindow, expect: waitForText("The file on this computer is damaged. Spaces that are connected keep working.") },
  { name: "home-damaged-sign-in-asks", native: damagedWindow, act: signInAgain, expect: waitForText("Cotal could still read these accounts: Ada and Grace."), waits: true },
  { name: "settings-damaged-sign-in", native: damagedWindow, act: settings, expect: waitForText("Cotal can't read your saved sign-in") },
  { name: "settings-damaged-sign-out-asks", native: { ...damagedWindow, refusals: { "logout-review": damagedRefusal } }, act: steps(settings, press("button", "Sign out of Cotal Cloud"), deleteSignIn), expect: waitForText("Delete the saved sign-in?"), waits: true },
  { name: "settings-truncated-sign-out", native: { ...damagedWindow, refusals: { "logout-review": { code: "SCHEMA_INVALID", outcome: "refused", message: "Cotal's saved sign-in on this computer is damaged, so it can't sign you out of your account.", detail: { file: "session", fix: "damaged" } } } }, act: steps(settings, press("button", "Sign out of Cotal Cloud")), expect: async page => {
    await page.getByRole("button", { name: "Sign out on this computer only", exact: true }).waitFor();
    if (await page.getByRole("button", { name: "Delete it: Saved sign-in" }).count()) throw new Error("the whole file is offered for deletion");
  } },
  { name: "settings-incompatible-sign-in-file", native: { ...damagedWindow, status: { ...damagedWindow.status, signInFile: { kind: "incompatible" } } }, act: settings, expect: waitForText("Update Cotal and try again. If that doesn't help, the file is damaged: rename it and sign in again.") },
  { name: "home-damaged-sign-in-cancelled", native: damagedWindow, act: steps(signInAgain, press("button", "Cancel")), expect: waitForText("Spaces that are connected keep working."), waits: true },
  { name: "home-damaged-sign-in-deleting", native: { ...damagedWindow, hold: ["logout"] }, act: steps(signInAgain, deleteAndSignIn), expect: waitForText("Checking the saved sign-in file…") },
  { name: "home-damaged-sign-in-kept", native: { ...damagedWindow, refusals: { logout: { code: "DEPENDENCY_UNAVAILABLE", detail: { damagedSessionKept: true } } } }, act: steps(signInAgain, deleteAndSignIn), expect: waitForText("Cotal couldn't delete the file. Nothing was changed.") },
  { name: "home-damaged-sign-in-returned", native: { ...working, status: { ...working.status, account: lapsed }, refusals: { login: damagedRefusal } }, act: pressRecovery("Sign in"), expect: async page => {
    await page.locator('li[data-row="Saved sign-in"]').getByText("The file on this computer is damaged.").waitFor();
    if (await page.getByRole("button", { name: /^(Sign in|Use another server)$/ }).count()) throw new Error("Home still offers ordinary sign-in while the file is damaged");
  } },
  {
    name: "home-damaged-sign-in-reopens",
    get native() {
      const approval = { ...prompt, prompt: { ...prompt.prompt, expiresAt: later(580_000) } };
      return { ...damagedWindow, replies: { logout: { damagedSession: "deleted" } }, hold: ["login"], events: { login: [approval] } };
    },
    act: steps(signInAgain, deleteAndSignIn, waitForText("WDJB-MJHT"), repairedStatus),
    expect: waitForText("WDJB-MJHT"),
  },
  { name: "home-damaged-sign-in-readable", native: { ...damagedWindow, replies: { logout: { damagedSession: "readable" } } }, act: steps(signInAgain, deleteAndSignIn, page => page.evaluate(account => window.__status({ signInFile: undefined, account }), working.status.account)), expect: waitForText("Spaces") },
  { name: "settings-damaged-sign-out-done", native: { ...damagedWindow, refusals: { "logout-review": damagedRefusal }, replies: { logout: { damagedSession: "deleted" } } }, act: steps(settings, press("button", "Sign out of Cotal Cloud"), deleteSignIn, pressRecovery("Delete and sign out"), repairedStatus), expect: waitForText("No account") },
  { name: "home-damaged-sign-in-unseen", native: { ...damagedWindow, refusals: { logout: { code: "OPERATION_UNKNOWN" } } }, act: steps(signInAgain, deleteAndSignIn), expect: waitForText("The file on this computer is damaged.") },
  { name: "settings-damaged-sign-in-old-service", native: { ...damagedWindow, refusals: { logout: { code: "UNKNOWN_FIELD" } } }, act: steps(settings, signInAgain, deleteAndSignIn), expect: waitForText("Restart the background service so Cotal can delete the damaged sign-in file. Nothing was changed.") },
  { name: "home-damaged-sign-in-old-service", native: { ...damagedWindow, refusals: { logout: { code: "UNKNOWN_FIELD" } } }, act: steps(signInAgain, deleteAndSignIn), expect: async page => {
    await waitForText("Restart the background service so Cotal can delete the damaged sign-in file. Nothing was changed.")(page);
    await page.locator('li[data-row="Saved sign-in"]').getByRole("button", { name: "Restart background service" }).waitFor();
  } },
  { name: "settings-accounts-unread", native: accountsUnread, act: settings, expect: async page => {
    await waitForText("Cotal can't read your saved accounts")(page);
    if (await page.getByRole("button", { name: /^(Sign in|Add account)/ }).count()) throw new Error("a sign-in is offered that can't be saved");
  } },
  // The form for another host is open when the file can't be read any more.
  { name: "settings-accounts-unread-remembered", native: working, act: steps(settings, press("button", "Add account"), page => page.getByLabel("Web address").waitFor(), page => page.evaluate(account => window.__status({ account }), { ...lapsed, unread: UNREAD, accounts: [lapsed] })), expect: async page => {
    await waitForText("Cotal can't check this account right now.")(page);
    await waitForText("Cotal can't read your saved accounts")(page);
    if (await page.getByRole("button", { name: /^(Sign in|Add account)/ }).count()) throw new Error("a sign-in is offered that can't be saved");
    if (await page.locator("main").getByText("sign in again").count()) throw new Error("the account still asks for a sign-in");
  } },
  // The file can be read again. The form that was open doesn't come back by itself.
  { name: "settings-accounts-read-again", native: working, act: steps(settings, press("button", "Add account"), page => page.getByLabel("Web address").waitFor(), page => page.evaluate(account => window.__status({ account }), { ...lapsed, unread: UNREAD, accounts: [lapsed] }),
    waitForText("Cotal can't read your saved accounts"), page => page.evaluate(account => window.__status({ account }), working.status.account)), expect: async page => {
    await page.getByRole("button", { name: "Add account" }).waitFor();
    if (await page.getByLabel("Web address").count()) throw new Error("the form came back by itself");
  } },
  { name: "settings-login-error", native: { ...working, platform: "win32", presence: { loginError: "An older entry still opens Cotal for everyone on this computer. Remove it as an administrator." } }, act: settings, expect: async page => {
    await waitForText("Remove it as an administrator.")(page);
    if (!await page.getByRole("switch", { name: "Open Cotal at login" }).isEnabled()) throw new Error("the switch can't be used beside the error");
  } },
  { name: "full-access-asks", native: { ...working, texts }, act: steps(settings, press("button", "Review and allow")), expect: async page => { for (const part of texts.allowed) await waitForText(part)(page); } },
  { name: "home-windows-folder-writer", native: { ...working, platform: "win32", replies: { "repair-plan": homeWriter } }, expect: showsHomeWriter },
  { name: "settings-windows-folder-writer", native: { ...working, platform: "win32", replies: { "repair-plan": homeWriter } }, act: settings, expect: showsHomeWriter },
  { name: "windows-folder-repair-question", native: windowsFolderRepair, act: steps(settings, press("button", "Fix folder permissions")), expect: async page => {
    await waitForText(/Other accounts lose read and write access/)(page);
    await page.getByRole("button", { name: "Limit access", exact: true }).waitFor();
    if (await page.getByText(/SetAccessControl/).count()) throw new Error("The manual command stands beside the repair button");
  } },
  { name: "windows-folder-repaired", native: { ...windowsFolderRepair, replies: { ...windowsFolderRepair.replies, "repair-apply": { steps: [{ ...windowsFolderRepair.replies["repair-plan"].steps[0], changed: "Only this account, Windows itself and administrators now have access to C:\\Users\\Ada\\AppData\\Local\\Cotal and what inherits its permissions. Items with their own access entries keep those entries. Cotal did not check the folder's contents. To restore the saved access list, run in PowerShell:\n& { $ErrorActionPreference = 'Stop'; $folder = Get-Item -LiteralPath 'C:\\Users\\Ada\\AppData\\Local\\Cotal' -Force; if ($folder -isnot [System.IO.DirectoryInfo] -or ($folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Choose a real Cotal folder' }; $acl = [System.Security.AccessControl.DirectorySecurity]::new(); $acl.SetSecurityDescriptorSddlForm(([System.IO.File]::ReadAllLines('C:\\Users\\Ada\\AppData\\Roaming\\Cotal\\folder-permissions-Xq3f8K\\home.acl', [System.Text.Encoding]::Unicode))[1], [System.Security.AccessControl.AccessControlSections]::Access); if ($PSVersionTable.PSEdition -eq 'Desktop') { $folder.SetAccessControl($acl) } else { [System.IO.FileSystemAclExtensions]::SetAccessControl($folder, $acl) } }" }], repaired: true } } }, act: steps(settings, press("button", "Fix folder permissions"), page => page.evaluate(() => { window.__scene.replies["repair-plan"] = { digest: "c".repeat(64), steps: [] }; }), press("button", "Limit access")), expect: async page => {
    await waitForText(/To restore the saved access list/)(page);
    await page.getByRole("button", { name: "Copy the command" }).waitFor();
    if (await page.getByRole("button", { name: "Fix folder permissions" }).count()) throw new Error("the button stands beside its own answer");
  } },
  { name: "windows-folder-unconfirmed", native: { ...windowsFolderRepair, replies: { ...windowsFolderRepair.replies, "repair-apply": { steps: [{ ...windowsFolderRepair.replies["repair-plan"].steps[0], changed: "To restore the saved access list, run in PowerShell:\n& { $ErrorActionPreference = 'Stop'; $folder = Get-Item -LiteralPath 'C:\\Users\\Ada\\AppData\\Local\\Cotal' -Force; if ($folder -isnot [System.IO.DirectoryInfo] -or ($folder.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Choose a real Cotal folder' }; $acl = [System.Security.AccessControl.DirectorySecurity]::new(); $acl.SetSecurityDescriptorSddlForm(([System.IO.File]::ReadAllLines('C:\\Users\\Ada\\AppData\\Roaming\\Cotal\\folder-permissions-Xq3f8K\\home.acl', [System.Text.Encoding]::Unicode))[1], [System.Security.AccessControl.AccessControlSections]::Access); if ($PSVersionTable.PSEdition -eq 'Desktop') { $folder.SetAccessControl($acl) } else { [System.IO.FileSystemAclExtensions]::SetAccessControl($folder, $acl) } }", failed: "Cotal couldn't confirm the folder's permissions. Check again." }], repaired: false } } }, act: steps(settings, press("button", "Fix folder permissions"), press("button", "Limit access")), expect: async page => {
    await waitForText(/To restore the saved access list/)(page);
    await page.getByRole("button", { name: "Copy the command" }).waitFor();
  } },
  { name: "full-access-allowed", native: { ...working, access: { choice: "allowed", record: "3".repeat(64) } }, act: settings, expect: waitForText("Everyone who may start agents on this computer") },
  { name: "full-access-reset-asks", native: { ...working, texts, access: { choice: "never", record: "3".repeat(64) } }, act: steps(settings, press("button", "Reset to Not decided")), expect: waitForText(texts.undecided[0]) },
  { name: "full-access-damaged", native: { ...working, access: { choice: "unreadable", record: "3".repeat(64) } }, act: settings, expect: waitForText("until you choose again") },
  { name: "full-access-closed", native: { ...working, access: { choice: "unreadable" } }, act: settings, expect: async page => {
    await waitForText("once the file can be opened")(page);
    if (await page.getByRole("button", { name: "Review and allow" }).count()) throw new Error("a file that can't be opened is offered a question");
  } },
  { name: "full-access-changed", native: { ...working, overtaken: { choice: "never", record: "4".repeat(64) } }, act: steps(settings, press("button", "Review and allow")), expect: waitForText("Another choice was saved in the meantime") },
  { name: "full-access-never", native: { ...working, access: { choice: "never", record: "3".repeat(64) } }, act: settings, expect: async page => { await waitForText("Nobody can start Claude Code with Full access.")(page); await page.getByRole("button", { name: "Keep Never: Full access" }).waitFor(); } },
  { name: "full-access-unseen", native: { ...working, texts, replies: { answer_full_access_review: { v: 1, event: "result", ok: false, error: { code: "OPERATION_UNKNOWN", message: "Cotal couldn't confirm that this choice was saved." } } } }, act: steps(settings, press("button", "Review and allow"), press("button", "Allow Full access")), expect: async page => {
    await waitForText("Cotal couldn't confirm this choice")(page);
    for (const name of ["Check again", "Never allow: Full access"]) await page.getByRole("listitem").filter({ hasText: "This may not have finished" }).getByRole("button", { name }).waitFor();
  } },
  { name: "full-access-over", native: { ...working, texts }, act: steps(settings, press("button", "Review and allow"), page => page.evaluate(() => window.__timeUp())), expect: async page => {
    await waitForText("This question was open for too long. Nothing was saved.")(page);
    await page.getByRole("button", { name: "Review and allow" }).waitFor();
    if (await page.getByRole("group", { name: /Full access for Claude Code/ }).count()) throw new Error("the question is still open");
  } },
  { name: "full-access-late", native: { ...working, texts, replies: { answer_full_access_review: { v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: "This question was open for too long. Nothing was saved.", detail: { recovery: "check-again" } } } } }, act: steps(settings, press("button", "Review and allow"), press("button", "Allow Full access")), expect: waitForText("open for too long") },
  { name: "full-access-saving", native: { ...working, texts, hold: ["answer_full_access_review"] }, act: steps(settings, press("button", "Review and allow"), press("button", "Allow Full access")), expect: async page => {
    await waitForText("Saving your choice…")(page);
    for (const name of ["Cancel: Full access", "Never allow: Full access"]) await page.getByRole("button", { name }).waitFor();
  } },
  { name: "settings-log", native: working, act: steps(settings, press("button", "Show log")), expect: waitForText("agent host answered") },
  // Updates
  { name: "update-offered", native: { ...working, auto: false, update: { phase: "available", version: "0.231.0", checkedAt: Date.now() } }, expect: waitForText("Version 0.231.0 is available.") },
  { name: "update-downloading", native: { ...working, auto: false, update: { phase: "available", version: "0.231.0", checkedAt: Date.now() }, hold: ["app_update_download"] }, act: steps(settings, press("button", "Download update"), page => page.evaluate(() => window.__tell("desktop-update", { phase: "downloading", version: "0.231.0", downloaded: 42, total: 100 }))), expect: waitForText("42%") },
  { name: "update-restart-asks", native: { ...working, apps: none, auto: false, update: { phase: "ready", version: "0.231.0", checkedAt: Date.now() }, hold: ["agent-app-install"] }, act: steps(apps_, press("button", "Install: Claude Code"), settings, press("button", "Restart to update")), expect: waitForText("Restarting Cotal cancels what is still running here:") },
  { name: "updated", native: { ...working, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.229.0", target: "0.230.0", phase: "installed", reopen: true } } }, expect: waitForText("Updated to Cotal 0.230.0.") },
  { name: "updating-by-itself", native: { ...working, status: { ...working.status, version: "0.229.0", generation: { state: "preparing" } }, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.229.0", target: "0.230.0", phase: "installed", reopen: true } } }, expect: waitForText("Preparing the Cotal update") },
  { name: "update-went-back", native: { ...working, platform: "win32", update: { phase: "available", version: "0.231.0", reason: "It didn't work on this computer before, so Cotal doesn't install it by itself." }, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.230.0", target: "0.231.0", phase: "failed", reopen: true, reason: "Setup code 26: The update to Cotal 0.231.0 did not work, so Cotal 0.230.0 is installed again and its background service is running. What happened: Its background service ended twice right after its start." } } }, expect: waitForText("so Cotal went back to 0.230.0.") },
  { name: "update-stopped-partway", native: { ...working, platform: "win32", refusals: { status: { code: "SETUP_INTERRUPTED", message: "Setup was interrupted." } }, update: { phase: "failed", reason: "Cotal couldn't reach the update server. Nothing was installed." }, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.230.0", target: "0.231.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Cotal opens so you can finish the update." } } }, expect: async page => {
    await waitForText("Install again finishes the update.")(page);
    await waitForText("reach the update server")(page);
    if (await page.getByRole("button", { name: "Try again" }).count()) throw new Error("two buttons install the update again");
  } },
  { name: "updated-put-away", native: { ...working, receipt: { taken: "startup", attempt: "1", result: { schema: 1, from: "0.229.0", target: "0.230.0", phase: "installed", reopen: true } } }, act: steps(waitForText("Updated to Cotal 0.230.0."), press("button", "Dismiss")), expect: async page => {
    if (await page.locator("#applied-update").count()) throw new Error("the update's end is still there after Dismiss");
  } },
  { name: "update-failed", native: { ...working, auto: false, update: { phase: "failed", version: "0.231.0", reason: "The file didn't match.", checkedAt: Date.now() } }, expect: waitForText("Download installer") },
  { name: "update-result-unreadable", native: { ...working, receipt: { taken: "startup", attempt: "1", result: { unreadable: true } } }, expect: waitForText("read the update result") },
  { name: "older-service", native: { ...working, status: { ...working.status, version: "0.229.0" } }, act: settings, expect: waitForText("still runs Cotal 0.229.0") },
  { name: "linux-settings", native: { ...working, platform: "linux" }, act: settings },
  { name: "folder-keeps-sign-in", native: folderKeepsSignIn(openFolder), act: press("button", "Sign in"), expect: async page => {
    const card = page.getByRole("region", { name: "What Cotal found" });
    await card.getByText(/can't start its background service or agent apps while others can change it/).waitFor();
    await card.getByRole("button", { name: "Fix folder permissions" }).waitFor();
  } },
  { name: "two-folders-keep-sign-in", native: folderKeepsSignIn(twoOpenFolders), act: press("button", "Sign in"), expect: async page => {
    const card = page.getByRole("region", { name: "What Cotal found" });
    await card.getByText(/Run in a terminal:\s+chmod go-w/).waitFor();
    if (await card.getByRole("button", { name: "Fix folder permissions" }).count()) throw new Error("two folders have a button");
  } },
  { name: "folder-repair-beside-service", native: folderBesideService, act: settings, expect: waitForText("Fix folder permissions"), waits: true },
  { name: "folder-question-beside-service", native: folderBesideService, act: steps(settings, press("button", "Fix folder permissions")), expect: waitForText("Remove their write access?"), waits: true },
];

/** The scenes to draw: all of them, or the ones named in CASES. */
export function chosenScenes() {
  const names = process.env.CASES?.split(",").filter(Boolean);
  if (!names) return scenes;
  for (const name of names) if (!scenes.some(scene => scene.name === name)) throw new Error(`There is no scene ${name}.`);
  return scenes.filter(scene => names.includes(scene.name));
}
