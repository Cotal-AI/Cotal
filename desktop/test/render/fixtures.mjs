// Only the native boundary is simulated. The built renderer and styles are unchanged.
import { runningAccountCases } from "./running.mjs";
import { restoreCases } from "./restore.mjs";
import { appsFocusCases } from "./apps-focus.mjs";
import assert from "node:assert/strict";
import { STUCK_SERVICE_REASON } from "./stuck-service-reason.mjs";
// A typo in a focused run must not silently turn a requested comparison into a single passing case.
export function selectCases(matrix, names = process.env.CASES) {
  if (!names) return matrix;
  const requested = new Set(names.split(",").map(name => name.trim()));
  const selected = matrix.filter(({ name }) => requested.has(name));
  assert.deepEqual(new Set(selected.map(item => item.name)), requested, "missing requested screen");
  assert.equal(selected.length, requested.size, "a requested screen name is ambiguous");
  return selected;
}

export function nativeStub(scenario) {
  const missing = (name, title, maker, source, extra = {}) => ({ name, title, maker, state: "missing", missing: [name === "hermes" ? "uv" : name], install: { source }, ...extra });
  const defaultApps = [
    { name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-in", version: "2.1.332", install: { source: "claude.ai" }, signIn: true },
    { name: "codex", title: "Codex", maker: "OpenAI", state: "signed-in", version: "0.156.1", install: { source: "chatgpt.com" }, signIn: true },
    missing("opencode", "OpenCode", "Anomaly", "opencode.ai"), missing("pi", "pi", "Earendil", "pi.dev"),
    missing("jcode", "Jcode", "Jeremy Huang", "jcode.sh"), missing("hermes", "Hermes", "Nous Research", "astral.sh"),
  ];
  const callbacks = new Map(); let next = 0;
  const state = { ...scenario, accountRequests: [] };
  if (state.relaunchWithOccupiedReceipt && sessionStorage.getItem("render-occupied-relaunch")) {
    state.applyHold = false;
    state.appReceipt = { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, code: 20, outcome: "refused" };
  }
  if (state.fixedDateNow) {
    state.fixedDateNow = Date.now();
    Date.now = () => state.fixedDateNow;
  }
  // Cells that drive the window's own poll keep every timer of a second or more by id, cancellable, and run them all
  // on window.__runTimers(), as a clock reaching them would. Shorter waits run as usual.
  if (state.keepLongTimers) {
    const schedule = window.setTimeout, cancel = window.clearTimeout;
    const kept = new Map(); let next = 1_000_000;
    window.setTimeout = function (callback, delay, ...args) {
      if ((delay ?? 0) < 1000) return schedule.call(this, callback, delay, ...args);
      const id = ++next; kept.set(id, () => callback(...args)); return id;
    };
    window.clearTimeout = function (id) { if (kept.has(id)) kept.delete(id); else cancel.call(this, id); };
    window.__runTimers = async () => {
      const due = [...kept.entries()]; kept.clear();
      for (const [, run] of due) await run();
    };
  }
  if (state.trackOwnerTimer) {
    const schedule = window.setTimeout;
    window.setTimeout = function (callback, delay, ...args) {
      if (delay === 5000) state.ownerTimers = (state.ownerTimers ?? 0) + 1;
      return schedule.call(this, callback, delay, ...args);
    };
  }
  const ok = result => ({ v: 1, event: "result", ok: true, result });
  const fail = (code, message, native) => ({ v: 1, event: "result", ok: false, error: { code, message, ...(native ? { native: { code: native } } : {}) } });
  const manager = () => ({ space: "acme-team", state: "answering", instanceId: "machine-1", connectors: [{ agent: "claude", state: "available" }, { agent: "codex", state: "available" }] });
  window.isTauri = true;
  window.__renderState = state;
  // A cell can model an app that already tried to finish a stopped update once in an earlier session.
  if (state.finishedStoppedUpdate) localStorage.setItem("finished-stopped-update", state.finishedStoppedUpdate);
  // Every sidebar word and connection title the window painted, in order, from before its first paint: a state that was painted and then gone is still seen.
  if (state.recordPaints) {
    window.__paints = [];
    const note = () => {
      const word = document.querySelector("#sidebar-status-word")?.textContent ?? null, title = document.querySelector("#connection-title")?.textContent ?? null;
      if (word === null && title === null) return;
      const last = window.__paints.at(-1);
      if (!last || last.word !== word || last.title !== title) window.__paints.push({ word, title });
    };
    new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true });
    document.addEventListener("DOMContentLoaded", note);
  }
  window.__emitTauri = (event, payload) => { const id = state.listeners?.[event]; if (id) callbacks.get(id)?.({ event, payload }); };
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async value => { if (state.copyFailure) throw new Error("Clipboard unavailable"); state.clipboard = value; } }, configurable: true });
  window.__TAURI_INTERNALS__ = {
    transformCallback(fn) { callbacks.set(++next, fn); return next; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args) {
      if (command === "app_update_check") {
        state.appChecks = [...(state.appChecks ?? []), { manual: args?.manual === true }];
        if (state.nativeCheckError) throw typeof state.nativeCheckError === "string" ? state.nativeCheckError : new Error("Native check unavailable");
        if (state.nativeCheckPending) await new Promise(() => {});
        if (state.nativeManualCheckHold && args?.manual === true) await new Promise(resolve => { window.__releaseCheck = resolve; });
        // A cell can model the updater learning of a release only when someone checks by hand.
        if (state.appUpdateAfterCheck && args?.manual === true) state.appUpdate = state.appUpdateAfterCheck;
        return state.appUpdate ?? { phase: "unconfigured" };
      }
      // The agreed contract, for the cells that set `resultScript`: each ask takes the next scripted answer — a deferred
      // one, a rejection, or an outcome kept and handed out again on later asks. Counts every kind. Other cells keep the
      // bare record of today's reader.
      if (command === "app_update_receipt") {
        if (!state.resultScript) { state.receiptReads = (state.receiptReads ?? 0) + 1; if (state.bareReceiptError) throw state.bareReceiptError; return state.appReceipt; }
        state.resultAsks = (state.resultAsks ?? 0) + 1;
        let next = state.resultScript.length > 1 ? state.resultScript.shift() : state.resultScript[0];
        // An entry can move the app on as it answers: { answer, set } applies `set` to the stub's state first.
        if (next && next.answer !== undefined) { Object.assign(state, next.set ?? {}); if (next.set && "statusRefusal" in next.set && next.set.statusRefusal === undefined) delete state.statusRefusal; next = next.answer; }
        if (next === "reject") { state.resultRejected = (state.resultRejected ?? 0) + 1; throw new Error("The window could not reach the app."); }
        if (next.deferred) { state.resultDeferred = (state.resultDeferred ?? 0) + 1; return next; }
        if (state.resultKept?.attempt !== next.attempt) { state.resultTakes = (state.resultTakes ?? 0) + 1; state.resultKept = next; }
        return next;
      }
      if (command === "app_update_service_record") { state.serviceRecordReads = (state.serviceRecordReads ?? 0) + 1; return state.serviceRecord ?? null; }
      if (command === "app_platform") return state.platform ?? "darwin";
      if (command === "app_version") return state.nativeAppVersion ?? "0.156.0";
      if (command === "linux_package_format") return state.linuxPackage ?? null;
      if (command === "say_to_screen_reader") { state.said = [...(state.said ?? []), args.text]; return null; }
      // The resolve command takes no arguments: the system updater's administrator install, and nothing else. This runs in
      // the page, where Node's assert does not exist, so the arguments are recorded and a cell checks them from Node.
      if (command === "app_update_resolve") {
        state.appResolves = (state.appResolves ?? 0) + 1;
        state.appResolveArgs = [...(state.appResolveArgs ?? []), args ?? null];
        return state.appUpdate ?? { phase: "unconfirmed" };
      }
      if (command === "app_update_apply") {
        state.appApplies = [...(state.appApplies ?? []), { explicit: args.explicit, ...(state.recordApplyVersion ? { version: state.appUpdate?.version } : {}) }];
        // A cell can hold the apply open, as the real one is while it downloads and installs.
        if (state.applyHold) await new Promise(resolve => { window.__releaseApply = resolve; });
        if (state.applyError) throw state.applyError;
        if (state.automaticApplyWaiting && !args.explicit) {
          state.appUpdate = state.automaticApplyWaiting;
          window.__emitTauri("desktop-update", state.appUpdate);
        }
        if (state.applyResult) return state.applyResult;
        return state.appUpdate ?? { phase: "unconfigured" };
      }
      if (command === "move_to_applications") {
        state.updateMoves = [...(state.updateMoves ?? []), args];
        if (state.moveHold) await new Promise(resolve => { window.__releaseMove = resolve; });
        if (state.moveError) throw state.moveError;
        return null;
      }
      if (command === "app_update_download") { state.appDownloads = (state.appDownloads ?? 0) + 1; return state.appUpdate = { phase: "ready", version: state.appUpdate.version }; }
      if (command === "first_paint") { state.paintReports = (state.paintReports ?? 0) + 1; return state.startedHidden ? false : true; }
      if (command === "prepare_command_line") return null;
      if (command === "plugin:deep-link|get_current") return state.link ? [state.link] : null;
      if (command === "plugin:event|listen") { state.listeners = state.listeners ?? {}; state.listeners[args.event] = args.handler; return 1; }
      if (command === "desktop_presence") return { loginEnabled: true, relocationOffer: state.relocationOffer ?? false, pinOffer: state.pinOffer ?? false, pinMessage: state.pinMessage ?? "" };
      if (command === "set_update_notice") { state.trayUpdate = args.version; return null; }
      if (command === "set_connection_state") { state.nativeConnection = args; return null; }
      if (command === "open_codex_recovery") {
        state.codexRecovery = (state.codexRecovery ?? 0) + 1;
        await new Promise(resolve => { window.__finishCodexRecovery = resolve; });
        if (state.codexRecoveryError) throw state.codexRecoveryError;
        return null;
      }
      if (command === "open_browser") {
        state.browserOpens = (state.browserOpens ?? 0) + 1;
        (state.openedUrls ??= []).push(args?.url);
        if (state.browserOpens === state.browserFailureAt) throw "The browser could not be opened.";
        return null;
      }
      if (command.startsWith("plugin:")) return null;
      if (command !== "daemon_request") throw new Error(`Unexpected native command: ${command}`);
      const request = args.request; let index = 0;
      (state.daemonOps ??= []).push(request.op);
      // A request that finds every slot taken waits in the app for one (request_slots.rs). The window sees a slow answer, never a refusal.
      if (state.slotWait === request.op && !state.slotWaited) {
        state.slotWaited = true; state.slotWaiting = true;
        await new Promise(resolve => { window.__releaseSlot = resolve; });
        state.slotWaiting = false; state.slotResolved = true;
      }
      // run_held refuses every request while setup is interrupted or running, before it starts a bridge (app.rs).
      if (state.holdInterruptedPortrait && request.op === "service") await new Promise(resolve => { window.__releaseInterruptedPortrait = resolve; });
      if (["SETUP_INTERRUPTED", "SETUP_RUNNING"].includes(state.statusRefusal?.code)) return fail(state.statusRefusal.code, state.statusRefusal.message);
      if (request.op === "status" && state.powerRequests?.length) state.powerStatusReads = (state.powerStatusReads ?? 0) + 1;
      if (request.op === "status" && state.stopReadyForMs && state.stopRequestedAt && Date.now() - state.stopRequestedAt >= state.stopReadyForMs) {
        state.serviceStopped = true;
        state.stoppedByYou = true;
      }
      if (request.op === "status" && state.powerStatusUnavailable) return fail("UNREACHABLE", "The background service did not answer.");
      if (request.op === "status" && state.startStatusHold && state.powerRequests?.some(body => body.op === "start")) await new Promise(resolve => { window.__releaseStartStatus = resolve; });
      if (state.trackAppNavigation && ["install", "login", "setup"].includes(request.op)) {
        (state.connectionActions ??= []).push(request.op);
      }
      const send = message => callbacks.get(args.onEvent.id)({ message, index: index++ });
      if (request.op === "log") { state.logReads = (state.logReads ?? 0) + 1; if (state.logError) return fail("LOG_UNAVAILABLE", "The background service log could not be read."); return ok({ text: state.logText ?? "", truncated: state.logTruncated === true }); }
      if (request.op === "about") {
        if (request.ownership) {
          state.ownershipReads = (state.ownershipReads ?? 0) + 1;
          // A case can hold the next ownership answer, or have it rejected or answered with a state the window can't read.
          if (state.holdOwnership) { state.holdOwnership = false; await new Promise(resolve => { window.__releaseOwnership = resolve; }); }
          if (state.ownershipAnswer === "rejected") return fail("OPERATION_FAILED", "The background service could not be read.");
          if (state.ownershipAnswer === "malformed") return ok({ ownership: { state: "unexpected" } });
          return ok({ ownership: state.serviceOwner && state.appManagement === "other-copy"
            ? { state: "another-installation", owner: { kind: state.serviceOwner.kind } } : { state: "same-installation" } });
        }
        if (state.loading) await new Promise(() => {});
        return ok({ version: "0.156.0", machine: state.aboutMachine ?? "Studio-Mac", platform: state.platform ?? "darwin", arch: state.arch ?? "arm64", memoryBytes: 36 * 1024 ** 3 });
      }
      if (request.op === "command-line") return ok({ launchers: [] });
      if (request.op === "update-policy") {
        if (request.auto !== undefined) state.policyWrites = (state.policyWrites ?? 0) + 1;
        else state.policyReads = (state.policyReads ?? 0) + 1;
        if (state.linuxPolicyResponse) {
          if (request.auto !== undefined && state.policyWriteError) throw state.policyWriteError;
          if (state.policyError) throw typeof state.policyError === "string" ? state.policyError : new Error("Preference unavailable");
          if (request.auto !== undefined) state.linuxPolicy = request.auto ? "on" : "off";
          if (request.notify !== undefined) state.update = { ...state.update, notify: request.notify };
          return ok({ v: 1, policy: state.linuxPolicy ?? "on", schedule: state.linuxSchedule ?? "scheduled", notify: state.update?.notify !== false });
        }
        if (state.policyError) throw new Error("Preference unavailable");
        if (request.auto !== undefined) state.autoUpdates = request.auto;
        if (request.notify !== undefined) state.update = { ...state.update, notify: request.notify };
        return ok({ auto: state.autoUpdates === "unknown" ? "unknown" : state.autoUpdates !== false, notify: state.update?.notify !== false });
      }
      // The bridge answers update-latest before it looks for the service, as bin/daemon/desktop.ts does.
      if (request.op === "update-latest") {
        state.releaseChecks = (state.releaseChecks ?? 0) + 1;
        if (state.latestBridgeError) return fail("OPERATION_FAILED", state.latestBridgeError);
        return ok(state.feedFailure ? { failure: state.feedFailure, checkedAt: Date.now() } : { version: state.feedVersion ?? state.update?.latest ?? "0.156.0", checkedAt: Date.now() });
      }
      if (request.op === "update-release") state.releaseReads = (state.releaseReads ?? 0) + 1;
      if (request.op === "update-release" && state.releaseError) return fail("OPERATION_FAILED", "The release assets could not be read.");
      if (request.op === "update-release") return ok({ assets: state.missingAsset ? [] : state.releaseAssets ?? [{ name: "Cotal_0.161.0_aarch64.dmg", url: "https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/Cotal_0.161.0_aarch64.dmg" }] });
      if (request.op === "update-settings") { state.update = { ...state.update, ...(request.auto !== undefined ? { automatic: request.auto } : {}), ...(request.notify !== undefined ? { notify: request.notify } : {}) }; return ok({ update: state.update }); }
      if (request.op === "agent-apps") {
        state.appsRequests = [...(state.appsRequests ?? []), request.refresh === true];
        if (state.holdNextApps) {
          state.holdNextApps = false;
          await new Promise(resolve => { window.__finishApps = resolve; });
        }
        if (state.appsHold) await new Promise(() => {});
        if (state.cancelPlainListing && !request.refresh) {
          state.cancelledListings = (state.cancelledListings ?? 0) + 1;
          return fail("APP_READ_CANCELLED");
        }
        const listing = ok({ apps: state.agentApps ?? defaultApps, management: state.appManagement ?? (state.installed ? "service" : "local"), ...(state.serviceOwner ? { serviceOwner: state.serviceOwner } : {}), ...(request.refresh && state.refreshService ? { serviceRefresh: state.refreshService } : {}) });
        // A completed plain read held at the service: the answer is built now and delivered when the case calls __finishSnapshot.
        if (state.holdSnapshot && !request.refresh) {
          state.holdSnapshot = false;
          await new Promise(resolve => { window.__finishSnapshot = resolve; });
          state.snapshotDelivered = true;
        }
        return listing;
      }
      if (request.op === "agent-app-install" || request.op === "agent-app-sign-in") {
        state.appActions = [...(state.appActions ?? []), `${request.op}:${request.name}`];
        const installing = request.op === "agent-app-install";
        if (installing && request.name === "codex" && state.codexReplace) {
          (state.codexRequests ??= []).push(request);
          const failure = (code, message, detail) => ({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message, native: { code, detail } } });
          if (state.codexReplace === "other-folder") return failure("CODEX_REPLACE_FAILED", "OpenAI’s installer found older Codex in a different folder. Choose Check again.", { recovery: "check-again" });
          if (request.replace !== true) return failure("CODEX_REPLACE_REQUIRED", "An older standalone Codex installation blocks setup.", { folder: "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin" });
          if (state.codexReplace === "locked") return fail("LIFECYCLE_BLOCKED", "Wait for the current change to finish, then try again.");
          if (state.codexReplace === "job-refused") return failure("CODEX_REPLACE_FAILED", "Cotal couldn’t start a Windows process group for the Codex installer. Choose Check again.", { recovery: "check-again" });
          if (state.codexReplace === "folder-missing") return failure("CODEX_REPLACE_FAILED", "The older Codex installation is no longer at the expected location. Choose Check again.", { recovery: "check-again" });
          await new Promise(resolve => { window.__codexProgress = resolve; });
          const resuming = state.agentApps.some(app => app.name === "codex" && app.pendingCodexUpdate);
          if (!resuming) send({ v: 1, event: "agent-app-progress", name: "codex", line: "Starting OpenAI’s installer…" });
          send({ v: 1, event: "agent-app-progress", name: "codex", line: resuming ? "Verifying the updated Codex executable…" : "Replacing the older Codex installation…" });
          await new Promise(resolve => { window.__codexFinish = resolve; });
          if (state.codexReplace === "refused") return failure("CODEX_REPLACE_FAILED", "Move any unrelated files out of the older Codex folder before updating it.", { recovery: "folder", output: "Refusing to replace non-empty directory" });
          const app = { ...state.agentApps.find(item => item.name === "codex"), state: "signed-out", version: "0.174.0", selectedByUpdate: true };
          delete app.pendingCodexUpdate;
          state.agentApps = state.agentApps.map(item => item.name === "codex" ? app : item);
          return ok({ app });
        }
        for (const line of installing ? state.installLines ?? ["Downloading the installer from its maker", "Installing native build latest…"] : ["Opening browser to sign in…", "If the browser didn't open, visit:", "https://claude.ai/oauth/authorize?code=true"]) send({ v: 1, event: "agent-app-progress", name: request.name, line });
        if (installing ? state.appInstallHold : state.signInHold) await new Promise(() => {});
        if (!installing && state.signInFails) return fail("OPERATION_FAILED", "The sign-in did not finish.");
        if (installing && state.appInstallUnknown) return fail("OPERATION_UNKNOWN", "The service disconnected before returning the install result.");
        if (installing && state.appInstallFails) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "the installer stopped with exit code 1", native: { code: "INSTALLER_FAILED", detail: "curl: (56) Recv failure: Connection reset by peer\nerror: the download did not finish" } } };
        const apps = state.agentApps ?? defaultApps;
        const app = { ...apps.find(item => item.name === request.name), state: installing && request.name === "claude" ? "signed-out" : installing ? "installed" : "signed-in", version: "2.1.332" };
        delete app.missing;
        state.agentApps = apps.map(item => item.name === request.name ? app : item);
        // The sign-in answer says signed in; the list read after it says this instead (a state, or "absent").
        if (!installing && state.listedAfterSignIn) state.agentApps = state.listedAfterSignIn === "absent" ? apps.filter(item => item.name !== request.name) : apps.map(item => item.name === request.name ? { ...app, state: state.listedAfterSignIn } : item);
        if (installing && state.ownerChangesOnInstall) {
          state.appManagement = "other-copy";
          state.serviceOwner = { kind: "app" };
          return ok({ app, serviceOwner: state.serviceOwner, serviceRefresh: { state: "pending", reason: "unconfirmed" } });
        }
        return ok(installing ? { app, ...(state.appService ? { serviceRefresh: state.appService } : {}), ...(state.pathAdded ? { pathAdded: state.pathAdded } : {}) } : { app });
      }
      if (request.op === "repair-plan") {
        state.repairPlans = (state.repairPlans ?? 0) + 1;
        if (state.holdRepairPlan) await new Promise(resolve => { window.__finishRepairPlan = resolve; });
        if (state.repairPlanFails) return fail("OPERATION_FAILED", "The background service couldn't be checked.");
        return ok((state.repairPlanAgain && state.repairPlans > 1 ? state.repairPlanAgain : state.repairPlan) ?? { digest: "0".repeat(64), steps: [{ step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." }] });
      }
      if (request.op === "manager-start" && state.managerStartRefusal) {
        (state.managerStarts ??= []).push(request);
        return fail(state.managerStartRefusal.code, state.managerStartRefusal.message, state.managerStartRefusal.native);
      }
      if (request.op === "repair-apply" && state.repairApplyRefusal) {
        (state.repairApplies ??= []).push(request);
        return fail(state.repairApplyRefusal.code, state.repairApplyRefusal.message, state.repairApplyRefusal.native);
      }
      if (request.op === "repair-apply" && state.repairApply) {
        (state.repairApplies ??= []).push(request);
        const result = state.repairApply;
        if (result.repaired) { state.managers = undefined; state.connected = true; state.repairPlan = undefined; }
        return ok(result);
      }
      if (request.op === "stop") {
        (state.powerRequests ??= []).push(request);
        state.stopRequestedAt ??= Date.now();
        if (state.stopNoReply) throw new Error("The daemon client exited without a result.");
        if (state.stopRefusal) return { v: 1, event: "result", ok: false, error: state.stopRefusal };
        if (state.stopUnread && request.confirm !== true) return ok({ state: "needs-confirm", agents: [], lines: [], unread: true });
        const lines = state.confirmLines ?? (state.confirmNames ?? []).map((label) => ({ id: label, label, kind: String(label).endsWith("'s agent host") ? "host" : "agent" }));
        const ids = lines.map((line) => line.id);
        if (request.confirm !== true || JSON.stringify(request.agents) !== JSON.stringify(ids)) return ok({ state: "needs-confirm", agents: lines.map((line) => line.label), lines, ...(state.servicePortrait?.heldAgents ? { heldAgents: state.servicePortrait.heldAgents } : {}) });
        if (state.stopReadyForMs) return ok({ state: "unconfirmed" });
        state.serviceStopped = true;
        state.stoppedByYou = true;
        return ok({ state: "stopped", unit: "test-service", agents: lines.map((line) => line.label), ...state.stopLeft });
      }
      if (request.op === "start") {
        (state.startRequests ??= []).push(request);
        (state.powerRequests ??= []).push(request);
        if (state.startRefusal) return { v: 1, event: "result", ok: false, error: state.startRefusal };
        if (state.startHold) await new Promise(resolve => { window.__releaseStart = resolve; });
        state.serviceStopped = false;
        return ok({ state: "start-requested", unit: "test-service" });
      }
      if (request.op === "service" || request.op === "restart" || request.op === "remove-service") {
        (state.serviceRequests ??= []).push(request);
        if (state.serviceHold && request.op === "service") await new Promise(resolve => { window.__releaseService = resolve; });
        if (state.serviceReadFails && request.op === "service") return fail("OPERATION_FAILED", "The background service could not be read.");
        if (state.serviceManageFails && request.op !== "service") return fail(state.serviceManageCode ?? "OPERATION_UNKNOWN", state.serviceManageMessage ?? (request.op === "restart" ? "The background service could not be restarted." : "The background service could not be removed."), state.serviceManageNative);
        const portrait = state.servicePortrait ?? (state.installed ? { availability: state.serviceStopped ? "stopped" : "running", version: "0.185.3", kind: "app", own: true, agents: state.serviceAgents ?? [] } : { availability: "absent", version: null, kind: null, own: false, agents: [] });
        if (request.op === "service") {
          if (state.holdNextServiceRead) {
            state.holdNextServiceRead = false;
            await new Promise(resolve => { window.__releaseServiceRead = resolve; });
          }
          return ok(state.serviceBusyAfterRestart && state.serviceRequests.some((item) => item.op === "restart") ? state.serviceBusyAfterRestart : portrait);
        }
        const names = portrait.agents ?? [];
        const lines = Array.isArray(portrait.lines) ? portrait.lines : null;
        const ids = lines ? lines.map((line) => line.id) : names;
        if (request.op === "restart") {
          if (state.restartDropsAgents && request.confirm === true) {
            state.restartDropsAgents = false;
            state.serviceAgents = [];
            return ok({ state: "needs-confirm", agents: [], lines: [] });
          }
          if (request.confirm !== true || JSON.stringify(request.agents) !== JSON.stringify(ids)) return ok({ state: "needs-confirm", agents: [...names], ...(lines ? { lines } : {}) });
          state.serviceStopped = false;
          state.stoppedByYou = false;
          return ok({ state: "restarted", unit: "test-service" });
        }
        if (request.confirm !== true || JSON.stringify(request.agents) !== JSON.stringify(ids)) return ok({ state: "needs-confirm", agents: [...names], ...(lines ? { lines } : {}) });
        if (portrait.own === false) return ok({ state: "kept" });
        state.servicePortrait = { availability: "absent", version: null, kind: null, own: false, agents: [] };
        state.installed = false;
        return ok({ state: request.confirm === true || portrait.availability !== "absent" ? "removed" : "absent", unit: "test-service" });
      }
      if (request.op === "install") {
        state.installRequests = (state.installRequests ?? 0) + 1;
        for (const detail of state.installProgress ?? []) send({ v: 1, event: "setup-progress", line: `service: ${detail}`, progress: { step: "install", outcome: "running", detail } });
        if (state.installHold) await new Promise(resolve => { window.__releaseInstall = resolve; });
        if (state.installWait) await new Promise(() => {});
        if (state.installFails) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_UNKNOWN", message: "Windows daemon restart failed during waiting for a fresh daemon to answer (up to 60s): replacement exited during proof", native: { code: "OPERATION_UNKNOWN" } } };
        if (state.installNotAnswering) return { v: 1, event: "result", ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: "Cotal asked the background service on this computer to start, and it did not answer within 15 seconds. It refused to start: the native daemon source names another installation; startup refused", remedy: "choose Repair.", native: { code: "NOT_ANSWERING" } } };
        state.installed = true; state.serviceStopped = false; return ok({ installed: true });
      }
      if (state.serviceStopped && request.op === "status") state.stoppedStatusChecks = (state.stoppedStatusChecks ?? 0) + 1;
      if (state.serviceStopped) return { v: 1, event: "result", ok: false, error: { code: "NOT_RUNNING", message: "The background service is installed but stopped. Choose Start service to start it.", detail: { installed: true, ...(state.stoppedByYou || state.explicitStop ? { stopped: "by-you" } : {}) } } };
      if (!state.installed) return fail("NOT_RUNNING", "The background service is not running on this computer. Choose Start service to set it up and start it.");
      const statusPayload = () => ({ state: "ready", version: state.version ?? "0.156.0", managers: state.managers ?? (state.accountAction || state.readyAccountSpaces ? state.account.spaces.filter(row => row.desired).map(row => ({ ...manager(), space: row.space })) : state.connected ? [manager()] : []), ...(state.omitAgents ? {} : { agents: state.agents ?? [] }), ...(state.agentTerminal ? { agentTerminal: true } : {}), ...(state.update ? { update: state.update } : {}), ...(state.account && !state.signedOut ? { account: state.account } : {}), ...(state.signedOut ? { account: { mode: "signed-out", hostSupport: "unknown", spaces: [] } } : {}), ...(state.diskFull ? { diskFull: true } : {}), ...(state.generation ? { generation: state.generation } : {}), ...(state.recovery ? { recovery: state.recovery } : {}), ...state.statusFields, ...(!state.recovery && state.serviceOwner && state.appManagement === "other-copy" ? { recovery: { reason: "another-installation", owner: { kind: state.serviceOwner.kind } } } : {}) });
      // The app's own read limit (150 s) turns a read that never returned into this rejection; the window must count it as a finished read.
      if (request.op === "status" && state.statusTimesOut) throw "The daemon client timed out. The operation outcome is unknown; check status before retrying.";
      if ((request.op === "status" || request.op === "status-watch") && state.offline) return fail(state.offlineCode ?? "UNREACHABLE", "The background service did not answer. Check the host connection before retrying.");
      if ((request.op === "status" || request.op === "status-watch") && state.statusRefusal) return fail(state.statusRefusal.code, state.statusRefusal.message);
      if (request.op === "status") { state.statusRequests = (state.statusRequests ?? 0) + 1; if (state.holdSelectionStatus) await new Promise(resolve => { window.__releaseSelectionStatus = resolve; }); if (state.missingAfterSignIn && state.signedIn && state.statusRequests > 1) state.installed = false; return ok(statusPayload()); }
      if (request.op === "status-watch") {
        state.statusWatchRequests = (state.statusWatchRequests ?? 0) + 1;
        if (state.version && state.version !== "0.156.0") {
          return {
            v: 1,
            event: "result",
            ok: false,
            error: {
              code: "VERSION_MISMATCH",
              message: "The running daemon and this app have different versions. Update them together before making changes.",
              native: { code: "UNKNOWN_OP", detail: { watchMode: "refused-unknown-op", appVersion: "0.156.0", daemonVersion: state.version } },
            },
            result: { status: statusPayload() },
          };
        }
        window.__pushStatus = () => {
          const result = statusPayload();
          if (state.observeRunningFrame) window.__deliveredAccount = Object.hasOwn(result, "account") ? result.account : null;
          return send({ v: 1, event: "status", ok: true, watchMode: "push", result });
        };
        window.__pushStatus();
        return await new Promise(resolve => { window.__closeStatusWatch = resolve; });
      }
      if (request.op === "space-intent" && state.holdRestore) {
        state.accountRequests.push({ ...request });
        await new Promise(resolve => { window.__releaseRestore = resolve; });
        if (state.refuseRestore) return fail(state.refuseRestore, "The service did not confirm the change.");
        const updated = structuredClone(statusPayload());
        Object.assign(updated.account.spaces.find(row => row.space === request.space), { desired: true, observed: "connected" });
        updated.managers.push({ ...manager(), space: request.space });
        window.__applyRestore = () => {
          state.account = updated.account;
          state.managers = updated.managers;
          window.__pushStatus();
        };
        if (!state.delayRestoreStatus) window.__applyRestore();
        return ok(updated);
      }
      if (request.op === "spaces" && request.refresh && state.holdCatalog) await new Promise(resolve => { window.__releaseCatalog = resolve; });
      if (request.op === "spaces" && state.catalogFailure) throw new Error("The space catalog could not be refreshed.");
      if (request.op === "spaces") return ok({ signedInProviders: state.signedIn ? (state.signedInProviders ?? ["https://cloud.cotal.ai/api/auth"]) : [], ...(state.otherProviderFailed && request.refresh ? { refresh: "partial", failedProviders: ["https://hack.cotal.ai/api/auth"] } : {}), spaces: state.catalogSpaces ?? (state.signedIn && !state.empty ? [{ space: "acme-team", label: "Acme team", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_acme", kind: state.personal ? "personal" : "team", role: "owner" }, ...(state.multiple ? [{ space: "research", label: "Research", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_research", kind: "team", role: "member" }] : [])] : []) });
      if (request.op === "name") { if (request.name !== undefined) state.computerName = request.name; return ok({ computer: state.computerName ?? state.aboutMachine ?? "Studio-Mac" }); }
      if (request.op === "service-status") {
        if (state.trackConnectorRecovery) {
          (state.connectorChecks ??= []).push(request.space);
          if (state.connectorReply) return ok({ space: request.space, ...state.connectorReply, manager: manager() });
        }
        return ok({ state: state.accountAction && state.account.spaces.some(row => row.space === request.space && row.desired) ? "connected" : state.serviceState ?? "disconnected" });
      }
      if (request.op === "logout-review") {
        if (state.logoutAccessTargets) return { v: 1, event: "result", ok: false, error: {
          code: "DEPENDENCY_UNAVAILABLE", detail: { file: "session", fix: "permissions" }, repair: { targets: state.logoutAccessTargets },
        } };
        if (state.holdLogoutReview) await new Promise(() => {});
        return ok({ kind: "logout-review", idp: request.idp, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: state.logoutReviewSpaces ?? [] });
      }
      if (request.op === "logout") {
        state.accountRequests.push({ ...request });
        if (state.accountAction === "signout-busy") await new Promise(() => {});
        if (state.freshLogoutReview) return { v: 1, event: "result", ok: false, error: {
          code: "REVIEW_REQUIRED",
          message: "Review which agents will stop before you sign out. Nothing was stopped or signed out.",
          review: { kind: "logout-review", idp: request.idp, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: state.freshLogoutReview },
        } };
        if (state.accountAction === "signout-disconnect-refusal") {
          return {
            v: 1,
            event: "result",
            ok: false,
            error: {
              code: "MANAGER_UNAVAILABLE",
              message: "disconnecting research did not finish (the governing auth service refused endpoint deregistration). Sign-out stopped (already disconnected: acme-team, your sign-in was kept)",
              remedy: "run `cotal daemon service-disconnect --space research`",
              detail: {
                failedSpace: "research",
                stillConnectedSpaces: ["research"],
                stoppedAgents: [{ space: "acme-team", name: "writer-1", application: "codex" }],
                rawReason: "the governing auth service refused endpoint deregistration",
              },
            },
          };
        }
        if (state.accountAction === "signout-refusal" && state.accountRequests.length === 1) return fail("LOGOUT_FAILED", "The provider refused to revoke this sign-in. Try again.");
        if (state.accountAction === "signout-kept") return ok({ kind: "logout", localLoginCleared: false, serverRevoked: true, removedRegistrations: [] });
        state.signedIn = false;
        state.connected = false;
        state.account = { idpUrl: request.idp, mode: "signed-out", hostSupport: "unknown", spaces: [] };
        state.agents = [];
        return ok({ kind: "logout", localLoginCleared: true, serverRevoked: true, disconnectedSpaces: ["acme-team", "research"], removedRegistrations: ["acme-team", "research"], skippedServices: [] });
      }
      if (request.op === "space-recover") {
        state.accountRequests.push({ ...request });
        const row = state.account.spaces.find(item => item.space === request.space);
        delete row.custodyRecovery; delete row.lastRefusal; row.observed = "connected";
        return ok({ state: "ready" });
      }
      if (request.op === "service-disconnect-review") {
        if (state.holdDisconnectReview) await new Promise(() => {});
        return ok({ kind: "service-disconnect-review", space: request.space, agents: state.disconnectReviewAgents === undefined ? [] : state.disconnectReviewAgents });
      }
      if (request.op === "service-disconnect") {
        if (state.holdDisconnect) {
          state.accountRequests.push({ ...request });
          await new Promise(resolve => { window.__releaseDisconnect = resolve; });
        }
        if (state.accountAction) {
          state.accountRequests.push({ ...request });
          if (state.accountAction === "disconnect-busy") await new Promise(() => {});
          if (state.accountAction === "disconnect-refusal" || (state.accountAction === "disconnect-partial" && request.space === "research")) return fail("LIFECYCLE_BLOCKED", "Active sessions prevent disconnecting this space.", "SEATS_ACTIVE");
          if (state.accountAction === "disconnect-unknown") return ok({ state: "unknown" });
          const row = state.account.spaces.find(item => item.space === request.space);
          if (row) { row.desired = false; row.observed = "removed on this computer"; }
          state.connected = state.account.spaces.some(item => item.desired);
        } else state.connected = false;
        return ok({ state: "disconnected" });
      }
      if (request.op === "login") {
        state.loginRequests = [...(state.loginRequests ?? []), request];
        state.logins = (state.logins ?? 0) + 1;
        if (state.loginLost) return fail("DAEMON_LOST", "The background service stopped before this could finish, so it did not complete. Try again when the service is running.");
        if (state.loginError) return fail(state.loginError, `Sign-in failed: ${state.loginError}.`);
        send({ v: 1, event: "login-prompt", prompt: { verificationUriComplete: "https://cloud.cotal.ai/device?user_code=WDJB-MJHT", userCode: "WDJB-MJHT", expiresAt: new Date(Date.now() + (state.expired ? -1000 : 581000)).toISOString() } });
        if (state.waiting || state.expired) await new Promise(() => {});
        state.signedIn = true;
        if (state.accountAfterLogin) state.account = state.accountAfterLogin;
        return ok({ outcome: "signed-in" });
      }
      if (request.op === "setup") {
        (state.setupRequests ??= []).push(request);
        const progress = (step, outcome, detail, extra = {}) => send({ v: 1, event: "setup-progress", line: detail, progress: { step, outcome, detail, ...extra } });
        progress("install", "ready", "service: background service answers");
        progress("sign-in", "already-signed-in", "sign-in: already signed in");
        progress("discover", "registered", "discover: space registered");
        progress("connect", "running", "connect: starting the agent host");
        if (state.connecting) {
          window.__advanceSetup = () => {
            progress("manager", "answering", "manager: answering");
            progress("applications", "available", "connectors: available", { applications: ["Claude Code", "Codex"] });
          };
          if (state.releaseSetupFailure) { await new Promise(resolve => { window.__finishSetup = resolve; }); return fail("DEPENDENCY_UNAVAILABLE", "The agent host did not start.", "MANAGER_UNAVAILABLE"); }
          await new Promise(() => {});
        }
        if (state.otherInstallation) return fail("CONFLICT", "the background service was set up by another Cotal installation, so this one cannot refresh it", "ANOTHER_INSTALLATION");
        if (state.setupError) return fail("LIFECYCLE_BLOCKED", `Setup could not proceed: ${state.setupError}. Stop active sessions before retrying.`, state.setupError);
        if (state.serviceBehind) {
          // An older background service restarts into the app's version only when no agent runs, as the daemon's idle fence does.
          state.serviceUpdates = (state.serviceUpdates ?? 0) + 1;
          const running = (state.agents ?? []).flatMap(row => row.agents ?? []).filter(agent => agent.state === "running");
          if (running.length) return fail("LIFECYCLE_BLOCKED", `the daemon refused managers-prepare-restart: SEATS_ACTIVE hosted Manager for acme-team holds ${running.length} active seat(s): ${running.map(agent => agent.name).join(", ")}\nNext: stop the seats through Manager mgr-1 in space acme-team, then run \`cotal daemon setup --space acme-team\``, "SEATS_ACTIVE");
          state.version = undefined; state.serviceBehind = false;
        }
        progress("applications", state.noApp ? "unavailable" : "available", "connectors: availability checked", { applications: ["Claude Code", "Codex", "Hermes", "Jcode", "OpenCode", "pi"] });
        if (state.noApp) return fail("DEPENDENCY_UNAVAILABLE", "No available connector in the hosted Manager environment. Install Claude Code or Codex, then check again.", "NO_AVAILABLE_CONNECTOR");
        state.connected = true; return ok({ launchReady: true, manager: manager() });
      }
      throw new Error(`Unexpected operation: ${request.op}`);
    },
  };
}

const link = "cotal://connect?idp=https%3A%2F%2Fcloud.cotal.ai%2Fapi%2Fauth&space=sp_acme";
const signIn = async page => { await page.click("#login"); await page.locator("#connect-panel:not([hidden]), #space-panel:not([hidden]), #recovery-panel:not([hidden])").first().waitFor(); };
const connect = async page => { await signIn(page); await page.click("#connect"); };
const update = { channel: "desktop", current: "0.156.0", latest: "0.161.0", lastCheck: "2026-11-11T22:00:00Z", lastResult: "available", automatic: true, notify: true };
const presenceOffer = id => async page => {
  assert.equal(await page.locator(`#${id} .actions .button`).count(), 1);
  assert.equal(await page.locator(`#${id} .actions .text-button`).count(), 1);
  if (id === "pin-offer") assert.equal(await page.locator("#settings-startup #pin-offer").count(), 1);
};
const zoom = factor => async page => {
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: Math.round(viewport.width / factor), height: Math.round(viewport.height / factor) });
};
const reachable = async page => {
  assert.ok(await page.locator("#settings-panel").evaluate(el => el.getBoundingClientRect().top >= 0), "card top stays reachable at zoom");
  await page.locator("#release-notes").scrollIntoViewIfNeeded();
  assert.ok(await page.locator("#release-notes").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), "last Settings action stays reachable at zoom");
  await page.locator("#settings-title").scrollIntoViewIfNeeded();
};
// Geometry of any visible .row-group card: rows share one inset, an empty or hidden child draws no rule.
export const rowGroupGeometry = () => {
  const failures = [];
  const shown = el => el.getClientRects().length > 0;
  for (const card of document.querySelectorAll(".row-group")) {
    if (!shown(card)) continue;
    const box = card.getBoundingClientRect(), inset = parseFloat(getComputedStyle(card).borderLeftWidth);
    for (const child of card.children) {
      const style = getComputedStyle(child);
      const ruled = parseFloat(style.borderTopWidth) > 0 || style.boxShadow !== "none";
      if (!shown(child)) { if (ruled && child.getClientRects().length) failures.push(`rule on hidden child: ${child.id}`); continue; }
      const empty = !child.textContent.trim() && !child.querySelector("button,input,select,img,svg");
      if (empty && (ruled || child.getBoundingClientRect().height > 0)) failures.push(`empty child takes space or draws a rule: ${child.id || child.className}`);
      if (empty) continue;
      // Text inside the card starts where the row text starts: the 12px row padding from the card edge.
      const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
      let left = Infinity;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || !node.parentElement.getClientRects().length) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        for (const rect of range.getClientRects()) if (rect.width > 0) left = Math.min(left, rect.left);
      }
      if (left !== Infinity && left - box.left - inset < 11) failures.push(`text touches the card edge: ${child.id || child.className} at ${Math.round(left - box.left - inset)}px`);
    }
  }
  return failures;
};
// A normal word stays on one line. A single token longer than the row may break. Scrolling
// to a row must bring its state and button on screen. A clip that scrolling cannot clear fails.
const spaceRowReadability = () => {
  const failures = [];
  const fullyShown = el => {
    if (!el?.getClientRects().length) return false;
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1 || box.top < -1 || box.left < -1 || box.bottom > innerHeight + 1 || box.right > innerWidth + 1) return false;
    for (let parent = el.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const clipY = ["auto", "scroll", "hidden", "clip"].includes(style.overflowY);
      const clipX = ["auto", "scroll", "hidden", "clip"].includes(style.overflowX);
      if (!clipY && !clipX) continue;
      const clip = parent.getBoundingClientRect();
      if (clipY && (box.top < clip.top - 1 || box.bottom > clip.bottom + 1)) return false;
      if (clipX && (box.left < clip.left - 1 || box.right > clip.right + 1)) return false;
    }
    return true;
  };
  const widthOf = (sample, text) => {
    const probe = document.createElement("span");
    probe.textContent = text;
    const style = getComputedStyle(sample);
    probe.style.cssText = `position:absolute;white-space:nowrap;visibility:hidden;font:${style.font};letter-spacing:${style.letterSpacing}`;
    document.body.append(probe);
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    return width;
  };
  for (const row of document.querySelectorAll('[data-testid="connected-space-row"], [data-testid="review-space-row"]')) {
    const rowBox = row.getBoundingClientRect();
    const line = rowBox.width - parseFloat(getComputedStyle(row).paddingLeft) - parseFloat(getComputedStyle(row).paddingRight);
    for (const el of [row.querySelector("strong"), row.querySelector(".space-kind")]) {
      if (!el) continue;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const re = /[^\s/]+/g;
        let match;
        while ((match = re.exec(node.textContent))) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const tops = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top)));
          if (tops.size > 1 && widthOf(el, match[0]) <= line + 1) failures.push(`word broken mid-word: ${match[0]}`);
        }
      }
    }
  }
  for (const row of document.querySelectorAll('[data-testid="connected-space-row"], [data-testid="review-space-row"]')) {
    const label = row.querySelector("strong")?.textContent?.slice(0, 24) ?? "row";
    for (const [what, selector] of [["state", ".space-state"], ["button", "button"]]) {
      const el = row.querySelector(selector);
      el?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (!fullyShown(el)) failures.push(`${what} is not visible: ${label}`);
    }
  }
  document.querySelector("main")?.scrollTo(0, 0);
  return failures;
};
const spacesCardGeometry = async page => {
  const read = async () => {
    const failures = await page.evaluate(rowGroupGeometry);
    failures.push(...await page.evaluate(() => {
      const found = [];
      const rows = [...document.querySelectorAll('[data-testid="connected-space-row"]')];
      if (rows.length !== 3) found.push(`expected three rows, got ${rows.length}`);
      const left = selector => rows.map(row => Math.round(row.querySelector(selector).getBoundingClientRect().left));
      for (const [what, selector] of [["state", ".space-state"], ["action", "button"]]) {
        const xs = left(selector);
        if (new Set(xs).size !== 1) found.push(`${what} x differs across rows: ${xs.join(", ")}`);
      }
      const note = document.querySelector("#dashboard-spaces-note");
      if (!note || !note.getClientRects().length) found.push("dashboard note not shown");
      else {
        const textLeft = el => { const range = document.createRange(); range.selectNodeContents(el); return range.getClientRects()[0].left; };
        const notePad = textLeft(note) - note.closest(".row-group").getBoundingClientRect().left;
        const rowPad = textLeft(rows[0].querySelector("strong")) - rows[0].closest(".row-group").getBoundingClientRect().left;
        if (Math.abs(notePad - rowPad) > 1) found.push(`note inset ${Math.round(notePad)}px, row inset ${Math.round(rowPad)}px`);
      }
      const actions = document.querySelector("#connected-actions").getBoundingClientRect();
      const card = document.querySelector("#connected-spaces").closest(".row-group").getBoundingClientRect();
      if (card.top - actions.bottom < 12) found.push(`gap under the actions is ${Math.round(card.top - actions.bottom)}px`);
      return found;
    }));
    failures.push(...await page.evaluate(spaceRowReadability));
    return failures;
  };
  const failures = await read();
  const size = page.viewportSize();
  if (size?.width === 560) {
    await page.setViewportSize({ width: Math.round(560 / 1.5), height: Math.round(660 / 1.5) });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    try { failures.push(...(await read()).map(failure => `1.5x: ${failure}`)); }
    finally { await page.setViewportSize(size); }
  }
  assert.deepEqual(failures, [], "spaces card geometry");
};
const auditAgents = [{ space: "acme-team", state: "read", agents: Array.from({ length: 12 }, (_, i) => ({ name: `writer-${i + 1}`, application: "codex", model: "gpt-model", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" })) }];
const longAccountSpaces = Array.from({ length: 12 }, (_, index) => ({ space: `team-${index + 1}-${"nested-project-path-".repeat(5)}`.slice(0, 64), label: `Organization / engineering / projects / ${index + 1} / ${"long-unbroken-label".repeat(5)}`, idp: "https://cloud.cotal.ai/api/auth", mode: "user", kind: "team", role: "owner" }));
const appState = (name, state, extra = {}) => ({ name, title: { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "pi", jcode: "Jcode", hermes: "Hermes" }[name], maker: { claude: "Anthropic", codex: "OpenAI", opencode: "Anomaly", pi: "Earendil", jcode: "Jeremy Huang", hermes: "Nous Research" }[name], state, ...(state === "missing" ? { missing: [{ claude: "claude", codex: "codex", opencode: "opencode", pi: "pi", jcode: "jcode", hermes: "uv" }[name]] } : { version: "1.4.2" }), install: { source: { claude: "claude.ai", codex: "chatgpt.com", opencode: "opencode.ai", pi: "pi.dev", jcode: "jcode.sh", hermes: "astral.sh" }[name] }, ...(["claude", "codex"].includes(name) ? { signIn: true } : {}), ...extra });
const connectedApps = { installed: true, signedIn: true, connected: true };
/** The Remove question as a person sees it on opening: the heading focused and the heading, its sentence, the first and last
 *  names and both buttons wholly inside the window and every ancestor that clips. */
async function expectRemoveInView(page, count) {
  const shown = (selector, nth = 0) => page.evaluate(([selector, nth]) => {
    const all = document.querySelectorAll(selector);
    const element = all[nth < 0 ? all.length + nth : nth];
    const box = element.getBoundingClientRect();
    let top = Math.max(box.top, 0), bottom = Math.min(box.bottom, window.innerHeight), left = Math.max(box.left, 0), right = Math.min(box.right, window.innerWidth);
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (!/(auto|scroll|hidden|clip)/.test(style.overflowY + style.overflowX)) continue;
      const clip = node.getBoundingClientRect();
      top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); left = Math.max(left, clip.left); right = Math.min(right, clip.right);
    }
    return box.height > 0 && bottom - top >= box.height - 0.5 && right - left >= box.width - 0.5;
  }, [selector, nth]);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "service-manage-title", "the heading has focus");
  assert.equal(await page.locator("#service-manage-title").textContent(), "Remove the background service?");
  assert.equal(await shown("#service-manage-title"), true, "the heading is in view on opening");
  assert.equal(await shown("#service-manage-copy"), true, "its sentence is in view on opening");
  if (count > 0) {
    assert.equal(await shown("#service-manage-agents li", 0), true, "the first name is in view on opening");
    assert.equal(await shown("#service-manage-agents li", -1), true, "the last name is in view on opening");
  }
  assert.equal(await shown("#service-manage-confirm"), true, "Remove is in view on opening");
  assert.equal(await shown("#service-manage-cancel"), true, "Cancel is in view on opening");
}

/** A press's ownership read starts at the press; waiting for it is bounded so a missing read fails in seconds, not at the
 *  default 30 s, which would keep the dispatch's many cases inside its time limit. Later assertions keep their own waits. */
const PRESS_READ = { timeout: 5000, polling: 20 };

async function assertStatusMark(page, word, tone) {
  const compact = page.viewportSize().width < 640;
  const mark = page.locator("#sidebar-status-dot");
  assert.equal(await mark.getAttribute("data-tone"), tone);
  assert.equal(await page.locator(".sidebar").getByRole("button", { name: word, exact: true }).count(), 1);
  const shape = { Working: "check", Reconnecting: "clock", "Needs you": "warning" }[word];
  assert.equal(await mark.locator("svg:visible").count(), compact ? 1 : 0);
  if (compact) assert.ok(await mark.locator(`svg.icon-${shape}[aria-hidden=true]`).isVisible(), `${word} has a distinct symbol`);
  else assert.equal((await mark.boundingBox()).width, 7, "the full sidebar retains its dot and label");
}
const stuckOlderService = { ...connectedApps, platform: "darwin", version: "0.155.0",
  account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] },
  generation: { installed: "0.156.0", running: "0.155.0", waiting: STUCK_SERVICE_REASON } };
const runningWriter = { space: "acme-team", state: "read", agents: [{ name: "writer", lifecycleUid: "lc-writer", application: "codex", cwd: "/Users/test/work", startedAt: "2026-12-12T10:00:00.000Z", state: "running" }] };
const accountOnly = { installed: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [] } };
const openApps = async page => { await page.click("#view-apps"); await page.locator("#apps-panel:not([hidden]) .app-row").first().waitFor(); };
const installClaude = async page => { await openApps(page); await appButton(page, "Install: Claude Code").click(); };
const appButton = (page, label) => page.getByRole("button", { name: label, exact: true });
const noApps = ["claude", "codex", "opencode", "pi", "jcode", "hermes"].map(name => appState(name, "missing"));
const navigationApps = [appState("claude", "signed-in"), appState("codex", "signed-out"), appState("opencode", "missing"), appState("pi", "installed"), appState("jcode", "installed"), appState("hermes", "installed")];
const viewTab = (page, name) => page.getByRole("tab", { name, exact: true });
async function openAppsDuringSetup(page) {
  const tab = viewTab(page, "Agent apps");
  assert.equal(await tab.isVisible(), true, "Agent apps is reachable without completing connection setup");
  await viewTab(page, "Home").focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await tab.getAttribute("aria-selected"), "true");
  await page.locator("#apps-panel:not([hidden]) .app-row").first().waitFor();
}
async function expectAppRecovery(page, sentence, label) {
  const panel = page.locator("#apps-panel");
  assert.equal(await panel.getByText(sentence, { exact: true }).isVisible(), true, `approved copy: ${sentence}`);
  const controls = panel.getByRole("button", { name: /^(Fix in Connection|Check again)$/ });
  const enabled = [];
  for (const button of await controls.all()) {
    if (await button.isEnabled()) enabled.push(await button.innerText());
  }
  assert.deepEqual(enabled, [label], "one enabled recovery button");
  assert.equal(await page.evaluate(() => window.__renderState.ownerTimers ?? 0), 0, "no 5s owner retry scheduled");
  return controls.and(panel.locator(":enabled"));
}
const unknownAppChangeText = "Cotal couldn’t confirm whether the app changed. Choose Check again to see its current status.";
/** The one visible, enabled Check again the open detail offers, whether the panel's or the app's own. */
async function detailCheckAgain(page) {
  const checks = page.locator("#apps-panel").getByRole("button", { name: /^Check again(: .+)?$/ }).filter({ visible: true }).and(page.locator(":enabled"));
  assert.equal(await checks.count(), 1, "one visible, enabled Check again on the detail");
  return checks;
}
const settleFrames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const holdFocusRead = async page => {
  await page.evaluate(() => { window.__renderState.holdSnapshot = true; window.dispatchEvent(new Event("focus")); });
  await page.waitForFunction(() => typeof window.__finishSnapshot === "function");
};
const deliverSnapshot = async page => {
  await page.evaluate(() => window.__finishSnapshot());
  await page.waitForFunction(() => window.__renderState.snapshotDelivered === true);
  await settleFrames(page);
};
const appOwnerRefusals = [
  ["version-conflict", "The app and the background service are different versions."],
  ["older-service", "This background service is too old to manage agent apps here."],
  ["foreground", "Cotal is running without an installed background service. This app can show your agent apps, but it can’t change them."],
  ["unrecorded-service", "There's a background service on this computer that this copy of Cotal can't verify. It won't change your agent apps."],
  ["no-user-services", "Cotal can't reach this Linux session's user services. Open Cotal from a desktop session, then choose Check again.", "Check again"],
];
const appsScenarios = [
  ...["done", "refused", "stale"].map(outcome => ({
    name: `agent-apps-codex-update-${outcome}`,
    state: { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: outcome },
    act: async page => {
      await openApps(page);
      const row = page.locator('[data-app="codex"]');
      await row.getByRole("button", { name: "Install: Codex", exact: true }).click();
      const update = row.getByRole("button", { name: "Update Codex", exact: true });
      await update.waitFor();
      assert.deepEqual(await row.locator(".app-action").getByRole("button").allTextContents(), ["Update Codex"]);
      assert.match(await row.locator(".app-status").textContent(), /replace your older standalone Codex installation/);
      assert.deepEqual(await page.evaluate(() => window.__renderState.codexRequests), [{ op: "agent-app-install", name: "codex" }]);
      if (outcome === "stale") {
        await page.evaluate(() => { window.__renderState.holdNextApps = true; window.dispatchEvent(new Event("focus")); });
        await page.waitForFunction(() => window.__finishApps);
        const check = await page.evaluate(() => {
          const button = document.querySelector("#apps-refresh");
          const before = window.__renderState.appsRequests.length;
          button.click();
          button.click();
          return { before, disabled: button.disabled, text: button.textContent, update: document.querySelector('[data-app="codex"] .app-action button')?.textContent };
        });
        assert.deepEqual(check, { before: check.before, disabled: true, text: "Check again", update: "Install" });
        await page.evaluate(() => window.__finishApps());
        await page.waitForFunction(n => window.__renderState.appsRequests.length > n && !document.querySelector("#apps-refresh").disabled, check.before);
        assert.deepEqual(await page.evaluate(n => window.__renderState.appsRequests.slice(n), check.before), [true]);
        assert.equal(await update.count(), 0);
        return;
      }
      assert.equal(await row.locator(".app-line").textContent(), "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin");
      assert.equal(await row.locator(".app-bar").count(), 0);
      await update.evaluate(button => { button.click(); button.click(); });
      await row.getByText("Checking Codex…", { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("#announcer")?.textContent === "Checking Codex.");
      assert.equal(await row.locator(".app-bar").count(), 1);
      assert.equal(await row.locator(".app-action").getByRole("button").count(), 0);
      await page.evaluate(() => window.__codexProgress());
      await row.getByText("Replacing the older Codex installation…", { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector("#announcer")?.textContent === "Updating Codex.");
      await page.evaluate(() => window.__codexFinish());
      await row.getByText({ done: "Codex is installed", refused: "Move any unrelated files out of the older Codex folder before updating it." }[outcome], { exact: true }).waitFor();
      if (outcome === "done") await row.getByText("Cotal uses the standalone copy in the location chosen by Update Codex.").waitFor();
      assert.deepEqual(await page.evaluate(() => window.__renderState.codexRequests), [{ op: "agent-app-install", name: "codex" }, { op: "agent-app-install", name: "codex", replace: true }]);
      assert.deepEqual(await row.locator(".app-action").getByRole("button").allTextContents(), [{ done: "Sign in", refused: "Open folder" }[outcome]]);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:codex", "agent-app-install:codex"]);
      if (outcome !== "done") {
        assert.equal(await row.locator("details pre").textContent(), "Refusing to replace non-empty directory");
        assert.match(await row.locator(".app-line").textContent(), /OpenAI\\Codex\\bin$/);
        await row.locator(".app-action").getByRole("button").evaluate(button => { button.click(); button.click(); });
        await row.getByText("Opening Windows…", { exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector("#announcer")?.textContent === "Opening Windows…");
        assert.equal(await page.evaluate(() => window.__renderState.codexRecovery), 1);
        await page.evaluate(() => window.__finishCodexRecovery());
        await row.getByRole("button", { name: "Try again: Codex" }).waitFor();
        await page.waitForFunction(() => document.querySelector("#announcer")?.textContent?.startsWith("The Codex folder opened."));
      }
    },
    expect: async page => {
      if (outcome === "stale") return;
      const row = page.locator('[data-app="codex"]');
      if (outcome === "refused") {
        await row.getByRole("button", { name: "Try again: Codex" }).evaluate(button => { button.click(); button.click(); });
        await row.getByText("Checking Codex…", { exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.__renderState.codexRequests.slice(1)), [
          { op: "agent-app-install", name: "codex", replace: true }, { op: "agent-app-install", name: "codex", replace: true },
        ]);
        await page.evaluate(() => window.__codexProgress());
        await row.getByText("Replacing the older Codex installation…", { exact: true }).waitFor();
        await page.evaluate(() => { window.__renderState.codexReplace = "done"; window.__codexFinish(); });
        await row.getByText("Codex is installed", { exact: true }).waitFor();
      }
      await page.locator("#apps-panel").getByRole("button", { name: "Check again" }).click();
      await row.getByText(/Installed.*not signed in/).waitFor();
      assert.equal(await row.locator('details').count(), 0);
    },
  })),
  { name: "agent-apps-codex-update-job-refused", state: { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: "job-refused" }, act: async page => {
    await openApps(page);
    await appButton(page, "Install: Codex").click();
    await appButton(page, "Update Codex").click();
    const row = page.locator('[data-app="codex"]');
    await row.getByText("Cotal couldn’t start a Windows process group for the Codex installer. Choose Check again.", { exact: true }).waitFor();
    assert.equal(await row.locator(".app-action").getByRole("button").count(), 0);
    assert.equal(await page.locator("#apps-refresh").isEnabled(), true);
  } },
  { name: "agent-apps-codex-update-folder-missing", state: { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: "folder-missing" }, act: async page => {
    await openApps(page);
    const row = page.locator('[data-app="codex"]');
    await appButton(page, "Install: Codex").click();
    await appButton(page, "Update Codex").click();
    await row.getByText("The older Codex installation is no longer at the expected location. Choose Check again.", { exact: true }).waitFor();
    assert.equal(await row.locator(".app-action").getByRole("button").count(), 0, "Check again is the only recovery action");
    const reads = await page.evaluate(() => window.__renderState.appsRequests.length);
    await page.locator("#apps-refresh").click();
    await appButton(page, "Install: Codex").waitFor();
    assert.deepEqual(await page.evaluate(n => window.__renderState.appsRequests.slice(n), reads), [true]);
    assert.equal(await appButton(page, "Update Codex").count(), 0);
  } },
  ...["locked", "other-folder"].map(mode => ({
    name: `agent-apps-codex-update-${mode}`,
    state: { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: mode },
    act: async page => {
      await openApps(page);
      const row = page.locator('[data-app="codex"]');
      await appButton(page, "Install: Codex").click();
      if (mode === "locked") {
        await appButton(page, "Update Codex").click();
        await row.getByText("Wait for the current change to finish, then try again.", { exact: true }).waitFor();
        await appButton(page, "Try again: Codex").waitFor();
      } else {
        await row.getByText("OpenAI’s installer found older Codex in a different folder. Choose Check again.", { exact: true }).waitFor();
        assert.equal(await row.locator(".app-action").getByRole("button").count(), 0);
        assert.equal(await page.locator("#apps-refresh").isEnabled(), true);
      }
    },
  })),
  { name: "agent-apps-codex-update-resume", state: { ...connectedApps, platform: "win32", codexReplace: "done", agentApps: [
    { ...appState("codex", "signed-out"), version: "0.173.0", pendingCodexUpdate: "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin" },
  ] }, act: async page => {
    await openApps(page);
    const row = page.locator('[data-app="codex"]');
    await row.getByText("Finish verifying the Codex update.", { exact: true }).waitFor();
    await appButton(page, "Try again: Codex").evaluate(button => { button.click(); button.click(); });
    await row.getByText("Checking Codex…", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.codexRequests), [{ op: "agent-app-install", name: "codex", replace: true }]);
    await page.evaluate(() => window.__codexProgress());
    await row.getByText("Verifying the updated Codex executable…", { exact: true }).waitFor();
    await row.getByText("Verifying Codex…", { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector("#announcer")?.textContent === "Verifying Codex.");
    await page.evaluate(() => window.__codexFinish());
    await row.getByText("Codex is installed", { exact: true }).waitFor();
  } },
  { name: "agent-apps-codex-folder-open-failed", state: { ...connectedApps, platform: "win32", codexReplace: "refused", agentApps: noApps,
    codexRecoveryError: "The Codex folder could not be found." }, act: async page => {
    await openApps(page);
    await appButton(page, "Install: Codex").click();
    await appButton(page, "Update Codex").click();
    const row = page.locator('[data-app="codex"]');
    await row.getByText("Checking Codex…", { exact: true }).waitFor();
    await page.evaluate(() => window.__codexProgress());
    await row.getByText("Replacing the older Codex installation…", { exact: true }).waitFor();
    await page.evaluate(() => window.__codexFinish());
    await appButton(page, "Open folder: Codex").click();
    await row.getByText("Opening Windows…", { exact: true }).waitFor();
    await page.evaluate(() => window.__finishCodexRecovery());
    await row.getByText("The Codex folder could not be found.", { exact: true }).waitFor();
    assert.equal(await row.locator(".app-action").getByRole("button").count(), 0);
    assert.equal(await page.locator("#apps-refresh").isEnabled(), true);
  } },
  { name: "agent-apps-before-setup", state: { trackAppNavigation: true, agentApps: noApps, appManagement: "local" }, act: async page => {
    await page.locator("#sign-in-panel:not([hidden])").waitFor();
    const title = await page.locator("#connection-title").textContent();
    await openAppsDuringSetup(page);
    assert.equal(await page.locator("#apps-local").isVisible(), true);
    await appButton(page, "Install: Jcode").click();
    await page.locator('[data-app="jcode"] .app-status').getByText(/Installed.*version/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:jcode"]);
    assert.deepEqual(await page.evaluate(() => window.__renderState.connectionActions ?? []), [], "installing an app never starts Cotal setup");
    await viewTab(page, "Settings").click();
    assert.equal(await page.locator("#settings-panel").isVisible(), true);
    await viewTab(page, "Home").click();
    assert.equal(await page.locator("#connection-title").textContent(), title);
    await openAppsDuringSetup(page);
  } },
  { name: "agent-apps-sign-in-failed", state: { ...connectedApps, agentApps: [appState("codex", "signed-out")], signInFails: true }, act: async page => {
    await openApps(page);
    await appButton(page, "Sign in: Codex").evaluate(button => { button.click(); button.click(); });
    await appButton(page, "Try again: Codex").waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"]);
  }, expect: async page => {
    await page.locator("#apps-refresh").click();
    await appButton(page, "Sign in: Codex").waitFor();
    assert.equal(await appButton(page, "Try again: Codex").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"], "Check again does not restart sign-in");
  } },
  { name: "agent-apps-during-sign-in", state: { installed: true, waiting: true, trackAppNavigation: true, agentApps: noApps, appManagement: "service" }, act: async page => {
    await page.click("#login");
    await page.waitForFunction(() => window.__renderState.connectionActions?.includes("login"));
    await openAppsDuringSetup(page);
    await page.click("#apps-refresh");
    await page.waitForFunction(() => window.__renderState.appsRequests?.includes(true));
    await appButton(page, "Install: Jcode").click();
    await page.locator('[data-app="jcode"] .app-status').getByText(/Installed.*version/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:jcode"]);
    assert.equal(await viewTab(page, "Agent apps").getAttribute("aria-selected"), "true");
    assert.deepEqual(await page.evaluate(() => window.__renderState.connectionActions), ["login"]);
    await viewTab(page, "Home").click();
    assert.equal(await page.locator("#connection-title").textContent(), "Approve sign-in in your browser");
    await openAppsDuringSetup(page);
  } },
  { name: "agent-apps-other-copy", state: { appManagement: "other-copy", agentApps: noApps }, act: openAppsDuringSetup, expect: async page => {
    assert.match(await page.locator("#apps-owner").textContent(), /^Another copy of Cotal runs the background service/);
    assert.equal(await page.locator("#app-list .app-action button").count(), 0);
    await page.getByRole("button", { name: "Fix in Connection" }).click();
    assert.equal(await viewTab(page, "Home").getAttribute("aria-selected"), "true");
  } },
  ...appOwnerRefusals.map(([management, sentence, label = "Fix in Connection"]) => ({
    name: `agent-apps-${management}`,
    state: { appManagement: management, agentApps: noApps, platform: "linux", trackOwnerTimer: true },
    act: openAppsDuringSetup,
    expect: async page => {
      const recovery = await expectAppRecovery(page, sentence, label);
      assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0, "ownership refusal blocks app changes");
      if (label === "Fix in Connection") {
        await recovery.click();
        assert.equal(await viewTab(page, "Home").getAttribute("aria-selected"), "true");
      }
    },
  })),
  { name: "agent-apps-install-unknown", state: { appManagement: "local", agentApps: noApps, appInstallUnknown: true, trackOwnerTimer: true }, act: async page => {
    await openAppsDuringSetup(page);
    await page.evaluate(() => { window.__renderState.appsRequests = []; });
    await appButton(page, "Install: Jcode").click();
    await page.locator("#apps-message").filter({ hasText: /\S/ }).waitFor();
  }, expect: async page => {
    const recovery = await expectAppRecovery(page, "Cotal couldn’t confirm whether the app changed. Choose Check again to see its current status.", "Check again");
    assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0, "unknown outcome blocks app changes");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appsRequests), [], "inventory waits for Check again");
    await page.evaluate(() => {
      const state = window.__renderState;
      state.agentApps = state.agentApps.map(app => app.name === "jcode" ? { ...app, state: "installed", missing: [], version: "1.4.2" } : app);
    });
    await recovery.click();
    await page.locator('[data-app="jcode"] .app-status').getByText(/Installed.*version/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.appsRequests), [false], "Check again reads inventory without requesting a service refresh");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:jcode"], "Check again does not replay the install or start sign-in");
  } },
  { name: "agent-apps-checking-owner", state: { appManagement: "checking", agentApps: noApps, trackOwnerTimer: true }, act: openAppsDuringSetup, expect: async page => {
    assert.match(await page.locator("#apps-owner").textContent(), /checking the background service/i);
    assert.equal(await page.locator("#app-list .app-action button").count(), 0);
    assert.equal(await page.locator("#apps-fix-connection").isVisible(), false);
    assert.equal(await page.evaluate(() => window.__renderState.ownerTimers), 1, "checking schedules one 5s owner retry");
    await page.evaluate(() => { window.__renderState.appManagement = "local"; });
    await appButton(page, "Install: Jcode").waitFor({ timeout: 8000 });
    assert.equal(await page.locator("#apps-owner").isVisible(), false);
  } },
  { name: "agent-apps-mixed-sign-in", state: { ...connectedApps, agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out"), appState("opencode", "missing")] }, act: openApps, expect: async page => {
    assert.match(await page.locator('[data-app="claude"] .app-status').textContent(), /Signed in/);
    assert.match(await page.locator('[data-app="codex"] .app-status').textContent(), /Not signed in/i);
    assert.equal(await appButton(page, "Sign in: Codex").isVisible(), true);
  } },
  { name: "agent-apps-panel", state: connectedApps, act: openApps, expect: async page => {
    assert.equal(await page.locator("#app-list .app-row").count(), 6);
    assert.deepEqual(await page.locator("#app-list .app-name").evaluateAll(nodes => nodes.map(node => node.firstChild.textContent)), ["Claude Code", "Codex", "OpenCode", "pi", "Jcode", "Hermes"]);
    assert.match(await page.locator('[data-app="claude"] .app-status').textContent(), /Signed in · version 2\.1\.332/);
    assert.equal(await page.locator(".connection-card").isVisible(), false);
    await page.click("#view-connection");
    assert.equal(await page.locator("#apps-panel").isVisible(), false);
    assert.equal(await page.locator(".connection-card").isVisible(), true);
    await openApps(page);
  } },
  { name: "agent-apps-none", state: { ...accountOnly, agentApps: noApps }, act: openApps, expect: async page => {
    assert.equal(await page.locator('#app-list [data-state="missing"]').count(), 6);
    assert.equal(await appButton(page, "Install: Claude Code").isVisible(), true);
  } },
  { name: "agent-apps-provenance", state: { ...accountOnly, agentApps: [appState("claude", "missing"), appState("hermes", "missing"), { name: "thing", title: "Thing", maker: "Thing Co", state: "missing", missing: ["thing"], install: { source: "thing.example" }, package: "cotal-connector-thing" }] }, act: openApps, expect: async page => {
    assert.equal(await page.locator('[data-app="claude"] .app-status').textContent(), "Not installed · installs from claude.ai");
    assert.equal(await page.locator('[data-app="hermes"] .app-status').textContent(), "Not installed · installs uv from astral.sh");
    assert.equal(await page.locator('[data-app="thing"] .app-status').textContent(), "Not installed · installs from thing.example · package cotal-connector-thing");
    assert.equal(await appButton(page, "Install: Thing").isVisible(), true);
  } },
  { name: "agent-apps-only-third-party", state: { ...accountOnly, agentApps: [{ name: "thing", title: "Thing", maker: "Thing Co", state: "missing", missing: ["thing"], install: { source: "thing.example" }, package: "cotal-connector-thing" }] }, act: openApps, expect: async page => {
    assert.equal(await page.locator("#app-list .app-row").count(), 1);
    assert.equal(await appButton(page, "Install: Thing").isVisible(), true);
  } },
  { name: "agent-apps-none-install", state: { ...accountOnly, agentApps: noApps, appInstallHold: true }, act: async page => { await installClaude(page); await page.locator('[data-app="claude"][data-state="busy"]').waitFor(); }, expect: async page => {
    assert.equal(await page.locator("#apps-panel").isVisible(), true);
    assert.match(await page.locator('[data-app="claude"] .app-status').textContent(), /Installing from claude\.ai/);
    assert.match(await page.locator('[data-app="claude"] .app-line').textContent(), /Installing native build latest/);
    assert.equal(await appButton(page, "Install: Codex").isDisabled(), true);
    assert.deepEqual((await page.evaluate(() => window.__renderState.appActions)), ["agent-app-install:claude"]);
  } },
  { name: "agent-apps-install-signs-in", state: { ...accountOnly, agentApps: noApps, signInHold: true }, act: async page => { await installClaude(page); await page.locator('[data-app="claude"] .app-status:has-text("Finish signing in")').waitFor(); }, expect: async page => {
    assert.deepEqual((await page.evaluate(() => window.__renderState.appActions)), ["agent-app-install:claude", "agent-app-sign-in:claude"]);
    assert.equal(await appButton(page, "Open sign-in page: Claude Code").isVisible(), true);
    assert.equal(await page.locator('[data-app="claude"] .app-line').textContent(), "If the page didn’t open, choose Open sign-in page.");
    assert.doesNotMatch(await page.locator("#apps-panel").textContent(), /https:/, "the link itself is not shown");
    // On Claude Code's own page the message below the button keeps its distance, and the sidebar goes back to the list.
    await appButton(page, "Open Claude Code setup").click();
    await page.locator("#app-detail").waitFor();
    assert.ok(await page.evaluate(() => document.querySelector("#apps-message").getBoundingClientRect().top - document.querySelector("#app-detail .app-action").getBoundingClientRect().bottom) >= 12, "a gap below the button");
    await page.click("#view-apps");
    assert.equal(await page.locator("#app-detail").isVisible(), false);
    await appButton(page, "Open sign-in page: Claude Code").click();
  } },
  { name: "agent-apps-install-signs-in-service-failed", state: { ...accountOnly, agentApps: noApps, appService: { state: "pending", reason: "unconfirmed" } }, act: async page => { await installClaude(page); await page.locator('[data-app="claude"][data-state="ready"]').waitFor(); }, expect: async page => {
    // The automatic sign-in keeps the reason the service has not picked Claude Code up; only a refresh that ran clears it.
    assert.deepEqual((await page.evaluate(() => window.__renderState.appActions)), ["agent-app-install:claude", "agent-app-sign-in:claude"]);
    const reason = "Claude Code is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again.";
    assert.equal(await page.locator("#apps-message").textContent(), reason);
    // An inventory response without a pickup result cannot clear the warning.
    const asked = (await page.evaluate(() => window.__renderState.appsRequests)).length;
    await page.click("#apps-refresh");
    await page.waitForFunction(n => window.__renderState.appsRequests.length > n && !document.querySelector("#apps-refresh").disabled, asked);
    assert.equal(await page.locator("#apps-message").textContent(), reason);
    await page.evaluate(() => { window.__renderState.refreshService = { state: "refreshed" }; });
    await page.click("#apps-refresh");
    await page.waitForFunction(() => document.querySelector("#apps-message")?.textContent === "");
    assert.deepEqual((await page.evaluate(() => window.__renderState.appsRequests)).at(-1), true);
  } },
  // A sign-in notice is about one app. The stub answers the sign-in as signed in, then lists the app as `listed`.
  ...["signed-out", "auth-unknown", "missing", "absent", "signed-in"].flatMap(listed => ["refresh", "reopen"].map(how => ({
    name: `agent-apps-sign-in-notice-${listed}-on-${how}`,
    state: { ...connectedApps, agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out")], listedAfterSignIn: listed },
    act: async page => {
      await openApps(page);
      await appButton(page, "Sign in: Codex").click();
      await page.waitForFunction(() => document.querySelector("#apps-message")?.textContent === "Codex is signed in.");
      const asked = (await page.evaluate(() => window.__renderState.appsRequests)).length;
      if (how === "refresh") await page.click("#apps-refresh");
      else { await page.click("#view-connection"); await openApps(page); }
      await page.waitForFunction(n => window.__renderState.appsRequests.length > n, asked);
      await page.waitForFunction(() => !document.querySelector("#apps-refresh").disabled);
    },
    expect: async page => {
      const kept = listed === "signed-in";
      assert.equal(await page.locator("#apps-message").textContent(), kept ? "Codex is signed in." : "");
      assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"]);
    },
  }))),
  // A plain read held at the service while an action finishes, then delivered. "stale" delivers it after the action, "old-first" before.
  ...[["darwin-local", "darwin", "local"], ["darwin-service", "darwin", "service"], ["win32-local", "win32", "local"]].map(([label, platform, management]) => ({
    name: `agent-apps-late-read-sign-in-stale-${label}`,
    state: { ...connectedApps, platform, appManagement: management, agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out")] },
    act: async page => {
      await openApps(page);
      await holdFocusRead(page);
      await appButton(page, "Sign in: Codex").click();
      await page.locator('[data-app="codex"] .app-status').getByText(/^Signed in/).waitFor();
      await deliverSnapshot(page);
    },
    expect: async page => {
      assert.equal(await appButton(page, "Sign in: Codex").count(), 0, "the old read does not offer Sign in again");
      assert.match(await page.locator('[data-app="codex"] .app-status').textContent(), /^Signed in/);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"]);
    },
  })),
  { name: "agent-apps-late-read-sign-in-old-first-darwin-local", state: { ...connectedApps, platform: "darwin", appManagement: "local", agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out")] }, act: async page => {
    await openApps(page);
    await holdFocusRead(page);
    await deliverSnapshot(page);
    await appButton(page, "Sign in: Codex").click();
    await page.locator('[data-app="codex"] .app-status').getByText(/^Signed in/).waitFor();
  }, expect: async page => {
    assert.equal(await appButton(page, "Sign in: Codex").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"]);
  } },
  { name: "agent-apps-late-read-sign-in-newer-signed-out-darwin-local", state: { ...connectedApps, platform: "darwin", appManagement: "local", agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out")] }, act: async page => {
    await openApps(page);
    await appButton(page, "Sign in: Codex").click();
    await page.locator('[data-app="codex"] .app-status').getByText(/^Signed in/).waitFor();
    await page.evaluate(() => { const state = window.__renderState; state.agentApps = state.agentApps.map(app => app.name === "codex" ? { ...app, state: "signed-out" } : app); });
    await page.click("#apps-refresh");
    await appButton(page, "Sign in: Codex").waitFor();
  }, expect: async page => {
    assert.equal(await appButton(page, "Sign in: Codex").isEnabled(), true, "a newer signed out read changes the row");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-sign-in:codex"]);
  } },
  // The same ordering for an install from Agent apps before setup; "owner" also changes who runs the service, "unknown" never confirms the install.
  ...[["done", {}], ["owner", { ownerChangesOnInstall: true, trackOwnerTimer: true }], ["unknown", { appInstallUnknown: true, trackOwnerTimer: true }]].flatMap(([kind, flags]) => ["stale", "old-first"].map(order => ({
    name: `agent-apps-late-read-install-${kind}-${order}`,
    state: { trackAppNavigation: true, agentApps: noApps, appManagement: "local", ...flags },
    act: async page => {
      await openAppsDuringSetup(page);
      await holdFocusRead(page);
      if (order === "old-first") await deliverSnapshot(page);
      await appButton(page, "Install: Jcode").click();
      await page.waitForFunction(() => window.__renderState.appActions?.length === 1 && !document.querySelector("#apps-refresh").disabled);
      if (kind === "owner") await page.locator("#apps-owner.warning").waitFor();
      else await page.locator("#apps-message").filter({ hasText: /\S/ }).waitFor();
      if (order === "stale") await deliverSnapshot(page);
    },
    expect: async page => {
      assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:jcode"]);
      if (kind === "done") {
        assert.equal(await appButton(page, "Install: Jcode").count(), 0, "the old read does not offer Install again");
      } else if (kind === "owner") {
        const warning = "Jcode is installed. Another copy of Cotal runs the background service (the Cotal app), so Jcode can't be used yet.";
        await expectAppRecovery(page, warning, "Fix in Connection");
        assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0, "the owner still blocks app changes");
        assert.equal(await page.locator("#app-list .app-open:enabled").count(), 6, "every row can still be opened");
      } else {
        await expectAppRecovery(page, "Cotal couldn’t confirm whether the app changed. Choose Check again to see its current status.", "Check again");
        assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0, "an unknown outcome blocks app changes");
        assert.equal(await page.locator("#app-list .app-open:enabled").count(), 6, "every row can still be opened");
      }
    },
  }))),
  ...[
    ["agent-apps-install-other-owner", "app", "the Cotal app"],
    ["agent-apps-install-command-line-owner", "cli", "a command-line install of Cotal"],
  ].map(([name, kind, owner]) => ({ name, state: { ...connectedApps, agentApps: noApps, appManagement: "other-copy", serviceOwner: { kind }, trackOwnerTimer: true }, act: openApps, expect: async page => {
    const action = await expectAppRecovery(page, `Another copy of Cotal runs the background service (${owner}). This copy can show your agent apps but can't change them.`, "Fix in Connection");
    assert.equal(await page.locator("#apps-owner.warning").count(), 1);
    assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions ?? []), []);
    // One next step in both places: Fix in Connection lands on the card whose one button is Repair.
    await action.click();
    assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service");
    assert.equal(await page.locator("#recover").textContent(), "Repair");
  } })),
  { name: "repair-rereads-service-ownership", state: { ...connectedApps, appManagement: "other-copy", serviceOwner: { kind: "cli" } }, act: async page => {
    await page.locator('#connection-view #connection-title').filter({ hasText: /^Another copy of Cotal runs the background service$/ }).waitFor();
    await page.evaluate(() => { window.__renderState.appManagement = "local"; });
    await page.locator("#recovery-panel #recover").click();
    const panel = page.locator("#repair-panel");
    await panel.locator("#repair-apply").filter({ hasText: /^Done$/ }).waitFor();
    assert.match(await panel.locator("#repair-steps").textContent(), /This copy of Cotal runs the background service\./);
    await panel.locator("#repair-apply").click();
  }, expect: async page => {
    assert.equal(await page.locator("#recovery-panel").isVisible(), false);
    assert.notEqual(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service");
  } },
  { name: "agent-apps-install-other-owner-clears", state: { ...connectedApps, agentApps: noApps, ownerChangesOnInstall: true, trackOwnerTimer: true }, act: async page => {
    await openApps(page);
    await appButton(page, "Install: Claude Code").click();
    await page.locator("#apps-owner.warning").waitFor();
  }, expect: async page => {
    const warning = "Claude Code is installed. Another copy of Cotal runs the background service (the Cotal app), so Claude Code can't be used yet.";
    const action = await expectAppRecovery(page, warning, "Fix in Connection");
    assert.equal(await page.locator("#apps-owner.warning").count(), 1);
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:claude"], "no sign-in replay to a new owner");
    const reads = await page.evaluate(() => window.__renderState.appsRequests.length);
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 45_000; window.__pushStatus(); });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__renderState.appsRequests.length), reads, "a lasting owner does not schedule a read or native refresh");
    await action.click();
    await page.evaluate(() => { window.__renderState.appManagement = "service"; delete window.__renderState.serviceOwner; });
    await openApps(page);
    await page.waitForFunction(() => document.querySelector("#apps-owner").hidden);
    assert.deepEqual((await page.evaluate(() => window.__renderState.appsRequests)).slice(reads), [false], "explicit re-entry reads inventory only");
  } },
  { name: "agent-apps-install-failed", state: { ...connectedApps, appInstallFails: true }, act: async page => { await openApps(page); await appButton(page, "Install: Jcode").click(); await page.locator('[data-app="jcode"][data-state="failed"]').waitFor(); }, expect: async page => {
    assert.match(await page.locator('[data-app="jcode"] .app-status').textContent(), /Couldn’t install: The installer stopped with exit code 1/);
    await page.locator('[data-app="jcode"] summary').click();
    assert.match(await page.locator('[data-app="jcode"] pre').textContent(), /Connection reset by peer/);
    assert.equal(await appButton(page, "Try again: Jcode").isEnabled(), true);
    await page.locator("#apps-refresh").click();
    await appButton(page, "Install: Jcode").waitFor();
  } },
  { name: "agent-apps-installed-path", state: { ...connectedApps, pathAdded: "~/.zshrc" }, act: async page => { await openApps(page); await appButton(page, "Install: OpenCode").click(); await page.locator('[data-app="opencode"][data-state="installed"]').waitFor(); }, expect: async page => {
    assert.match(await page.locator("#apps-message").textContent(), /OpenCode is installed\. Cotal added its folder to PATH in ~\/\.zshrc\./);
  } },
  { name: "agent-apps-installed-waiting", state: { ...connectedApps, appService: { state: "pending", reason: "agents-running" }, agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 1) }] }, act: async page => {
    await page.click("#view-running");
    await page.locator("#agent-list .agent-row").waitFor();
    await page.waitForFunction(() => typeof window.__pushStatus === "function");
    await openApps(page);
    await page.evaluate(() => { window.__renderState.appsRequests = []; });
    await appButton(page, "Install: pi").click();
    await page.locator('[data-app="pi"][data-state="installed"]').waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#apps-message").textContent(), "pi is installed. Your spaces can use it once the running agents finish.");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appsRequests), [], "no pickup while the seat is running");
    await page.evaluate(() => {
      const state = window.__renderState;
      state.agents[0].agents = [];
      state.refreshService = { state: "refreshed" };
      window.__pushStatus();
    });
    await page.waitForFunction(() => document.querySelector("#apps-message").textContent === "", null, { timeout: 8000 });
    assert.deepEqual(await page.evaluate(() => window.__renderState.appsRequests), [true], "status push triggers one inventory refresh");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:pi"], "pickup does not replay install");
  } },
  // Each app row is one navigation button that opens the app's detail in the window; an action the row already offers
  // stays beside it as its own button, so one click still installs or signs in. Navigation sends nothing.
  { name: "agent-apps-navigation-rows", state: { ...connectedApps, agentApps: navigationApps }, act: openApps, expect: async page => {
    assert.equal(await page.locator("#apps-panel .pane-description").textContent(), "Choose an app to see its status and available actions.");
    for (const title of ["Claude Code", "Codex", "OpenCode", "pi", "Jcode", "Hermes"]) assert.equal(await appButton(page, `Open ${title} setup`).count(), 1, `one navigation button for ${title}`);
    assert.equal(await page.locator("#app-list button button").count(), 0, "no button inside another");
    assert.equal(await page.locator('[data-app="claude"] button').count(), 1, "a Ready row has only its navigation button");
    assert.equal(await appButton(page, "Sign in: Codex").isVisible(), true, "Sign in stays on the list");
    assert.equal(await appButton(page, "Install: OpenCode").isVisible(), true, "Install stays on the list");
    assert.equal(await page.locator('[data-app="pi"] button').count(), 1, "a row with no action has only its navigation button");
    assert.doesNotMatch(await page.locator('[data-app="pi"] .app-status').textContent(), /Ready/, "installed alone is not Ready");
  } },
  { name: "agent-apps-navigation-detail", state: { ...connectedApps, agentApps: navigationApps }, act: openApps, expect: async page => {
    const sent = () => page.evaluate(() => [...(window.__renderState.daemonOps ?? [])]);
    const before = await sent();
    await appButton(page, "Open Claude Code setup").focus();
    await page.keyboard.press("Enter");
    const heading = page.locator("#apps-panel").getByRole("heading", { name: "Claude Code", exact: true });
    await heading.waitFor({ timeout: 5000 });
    assert.equal(await heading.evaluate(el => el === document.activeElement), true, "the detail heading takes focus");
    assert.equal(await page.locator("#apps-panel").getByText("Signed in", { exact: true }).isVisible(), true);
    const back = appButton(page, "Back to Agent apps");
    assert.equal(await back.isVisible(), true);
    assert.equal(await back.locator('[aria-hidden="true"]').count() >= 1, true, "the chevron is hidden from assistive technology");
    await page.keyboard.press("Escape");
    assert.equal(await appButton(page, "Open Claude Code setup").evaluate(el => el === document.activeElement), true, "Escape returns to the row");
    await appButton(page, "Open pi setup").click();
    await page.locator("#apps-panel").getByRole("heading", { name: "pi", exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator("#apps-panel").getByText("Account", { exact: true }).count(), 0, "no Account section without a sign-in check");
    await appButton(page, "Back to Agent apps").click();
    assert.equal(await appButton(page, "Open pi setup").evaluate(el => el === document.activeElement), true, "Back returns to the row");
    assert.deepEqual(await sent(), before, "opening and leaving a detail sends nothing");
  } },
  { name: "agent-apps-navigation-progress", state: { ...connectedApps, agentApps: noApps, appInstallHold: true }, act: openApps, expect: async page => {
    await appButton(page, "Install: Jcode").click();
    const status = page.locator('[data-app="jcode"] .app-status');
    await status.filter({ hasText: "Installing from jcode.sh…" }).waitFor();
    const before = await page.evaluate(() => [...window.__renderState.daemonOps]);
    await appButton(page, "Open Jcode setup").click();
    // The hidden list holds the same words, so only visible text outside the list counts as the detail's.
    const shown = page.locator("#apps-panel").getByText("Installing Jcode from jcode.sh…").filter({ visible: true });
    await shown.first().waitFor({ timeout: 5000 });
    assert.deepEqual(await shown.evaluateAll(nodes => nodes.map(node => node.closest("#app-list") === null)), [true], "the detail shows the progress once");
    await appButton(page, "Back to Agent apps").click();
    assert.equal(await status.textContent(), "Installing from jcode.sh…", "the install keeps its progress");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:jcode"], "one install");
    assert.deepEqual(await page.evaluate(() => [...window.__renderState.daemonOps]), before, "navigation sends nothing");
  } },
  // An install's progress line names the app it installs, so opening a different app's setup while it runs leaves no
  // doubt which app is installing. The row keeps its own status; nothing else is sent.
  ...[["jcode", "Install: Jcode", "Installing Jcode from jcode.sh…", "Open Codex setup"], ["hermes", "Install: Hermes", "Installing uv for Hermes from astral.sh…", "Open Codex setup"]].map(([name, button, line, other]) => ({
    name: `agent-apps-install-progress-names-app-${name}`, state: { ...connectedApps, agentApps: noApps, appInstallHold: true }, act: openApps, expect: async page => {
      await appButton(page, button).click();
      await page.locator(`[data-app="${name}"] .app-status`).filter({ hasText: /Installing/ }).waitFor();
      const before = await page.evaluate(() => [...window.__renderState.daemonOps]);
      await appButton(page, other).click();
      const shown = page.locator("[data-action-progress]").filter({ visible: true });
      await shown.first().waitFor({ timeout: 5000 });
      assert.deepEqual(await shown.allTextContents(), [line], "the progress line names the app being installed");
      assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), [`agent-app-install:${name}`], "one install");
      assert.deepEqual(await page.evaluate(() => [...window.__renderState.daemonOps]), before, "opening another app sends nothing");
    } })),
  { name: "agent-apps-navigation-read-only", state: { ...connectedApps, agentApps: navigationApps, appManagement: "other-copy", serviceOwner: { kind: "app" } }, act: openApps, expect: async page => {
    // Another copy runs the service: navigation stays, and nothing that changes an app is offered, in the list or the detail.
    assert.equal(await page.locator("#app-list button:enabled").count(), 6, "only the six navigation buttons are enabled");
    assert.equal(await page.locator("#app-list .app-action button:enabled").count(), 0, "no action button is enabled");
    const sent = () => page.evaluate(() => [...(window.__renderState.daemonOps ?? [])]);
    const before = await sent();
    await appButton(page, "Open Codex setup").click();
    await page.locator("#apps-panel").getByRole("heading", { name: "Codex", exact: true }).waitFor({ timeout: 5000 });
    for (const label of ["Sign in: Codex", "Install: Codex", "Check again"]) assert.equal(await appButton(page, label).filter({ visible: true }).and(page.locator(":enabled")).count(), 0, `no ${label} in the detail`);
    assert.match(await page.locator("#apps-owner").textContent(), /^Another copy of Cotal runs the background service/, "the owner warning stays");
    assert.equal(await page.locator("#apps-owner").isVisible(), true, "the owner warning is visible");
    const offered = await page.locator("#apps-panel button:enabled").filter({ visible: true }).evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label") ?? node.textContent.trim()));
    assert.deepEqual(offered.filter(name => name !== "Back to Agent apps" && name !== "Fix in Connection"), [], "the detail offers no other button");
    assert.equal(await page.getByRole("button", { name: "Fix in Connection", exact: true }).isVisible(), true, "the recovery stays");
    await appButton(page, "Back to Agent apps").click();
    assert.equal(await appButton(page, "Open Codex setup").evaluate(el => el === document.activeElement), true, "Back returns to the row");
    assert.deepEqual(await sent(), before, "no request added");
  } },
  { name: "agent-apps-navigation-descriptions", state: { ...connectedApps, agentApps: navigationApps }, act: openApps, expect: async page => {
    // Each navigation button's accessible description is the status its row shows.
    const pairs = await page.locator("#app-list .app-row").evaluateAll(rows => rows.map(row => {
      const button = [...row.querySelectorAll("button")].find(node => /^Open .+ setup$/.test(node.getAttribute("aria-label") ?? ""));
      const described = (button?.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
        .map(id => document.getElementById(id)?.textContent.trim() ?? "").join(" ") || (button?.getAttribute("aria-description") ?? "");
      return [row.dataset.app, described, row.querySelector(".app-status")?.textContent.trim() ?? ""];
    }));
    assert.equal(pairs.length, 6);
    // The description also names the maker, so it holds the visible status rather than equalling it.
    for (const [app, described, shown] of pairs) assert.ok(shown && described.includes(shown), `${app}: the description holds the visible status`);
  } },
  { name: "agent-apps-navigation-hermes-space", state: { ...connectedApps, agentApps: navigationApps }, act: openApps, expect: async page => {
    await appButton(page, "Open Hermes setup").focus();
    await page.keyboard.press("Space");
    await page.locator("#apps-panel").getByRole("heading", { name: "Hermes", exact: true }).waitFor({ timeout: 5000 });
    const visible = text => page.locator("#apps-panel").getByText(text).filter({ visible: true });
    assert.ok(await visible(/uv installed/).count() >= 1, "the detail says uv is installed");
    assert.ok(await visible(/1\.4\.2/).count() >= 1, "with uv's version");
    assert.equal(await visible("Cotal uses uv to set up Hermes when you start an agent.").count(), 1);
    assert.equal(await page.locator("#apps-panel").getByText("Account", { exact: true }).filter({ visible: true }).count(), 0, "no Account section");
  } },
  { name: "agent-apps-navigation-refresh", state: { ...connectedApps, agentApps: navigationApps }, act: openApps, expect: async page => {
    const heading = name => page.locator("#apps-panel").getByRole("heading", { name, exact: true }).filter({ visible: true });
    // A read is done when the list shows the rows it returned; the request count alone only says the read started.
    const refresh = async (change, rows) => {
      await page.evaluate(change);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(n => document.querySelectorAll("#app-list .app-row").length === n, rows, { timeout: 5000 });
    };
    await appButton(page, "Open Codex setup").click();
    await heading("Codex").waitFor({ timeout: 5000 });
    // The window sorts every list it reads, so a reordered response alone moves nothing. Dropping Claude Code moves Codex from
    // the second row to the first: the selection must follow the name, not the position.
    const codexRow = () => page.locator("#app-list .app-row").evaluateAll(rows => rows.findIndex(row => row.dataset.app === "codex"));
    assert.equal(await codexRow(), 1, "Codex is the second row before the refresh");
    await refresh(() => { window.__renderState.agentApps = window.__renderState.agentApps.filter(app => app.name !== "claude"); }, 5);
    assert.equal(await codexRow(), 0, "Codex is the first row after Claude Code left");
    assert.equal(await page.locator("#app-list .app-row").nth(1).getAttribute("data-app"), "opencode", "OpenCode now holds Codex's old row");
    assert.equal(await heading("Codex").count(), 1, "a refresh that moves Codex keeps its detail open");
    assert.equal(await heading("OpenCode").count(), 0, "and does not open the app now at Codex's old row");
    await refresh(() => { window.__renderState.agentApps = window.__renderState.agentApps.filter(app => app.name !== "codex"); }, 4);
    assert.equal(await heading("Codex").count(), 0, "Codex's detail closes when it leaves the list");
    assert.equal(await appButton(page, "Back to Agent apps").filter({ visible: true }).count(), 0, "no other detail opens");
    assert.equal(await page.locator("#app-list").isVisible(), true, "the list is shown");
  } },
  // A detail that says "Choose Check again" offers one visible, enabled Check again on the detail itself.
  ...[
    ["jcode-install-unknown", { appManagement: "local", agentApps: noApps, appInstallUnknown: true }, "Jcode", false, ["agent-app-install:jcode"], async page => {
      await openAppsDuringSetup(page);
      await appButton(page, "Install: Jcode").click();
      await page.locator("#apps-message").filter({ hasText: unknownAppChangeText }).waitFor();
    }],
    ["pi-pickup-unconfirmed", { ...connectedApps, agentApps: noApps, appService: { state: "pending", reason: "unconfirmed" } }, "pi", true, ["agent-app-install:pi"], async page => {
      await openApps(page);
      await appButton(page, "Install: pi").click();
      await page.locator("#apps-message").filter({ hasText: "pi is installed. Cotal couldn't confirm that the background service can use it. Choose Check again." }).waitFor();
    }],
    ["no-user-services", { appManagement: "no-user-services", agentApps: noApps, platform: "linux" }, "Jcode", true, [], openAppsDuringSetup],
    ["codex-folder-missing", { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: "folder-missing" }, "Codex", true, ["agent-app-install:codex", "agent-app-install:codex"], async page => {
      await openApps(page);
      await appButton(page, "Install: Codex").click();
      await appButton(page, "Update Codex").click();
      await page.locator('[data-app="codex"]').getByText("The older Codex installation is no longer at the expected location. Choose Check again.", { exact: true }).waitFor();
    }],
  ].map(([id, state, title, refresh, actions, act]) => ({ name: `agent-apps-detail-check-again-${id}`, state, act, expect: async page => {
    await appButton(page, `Open ${title} setup`).click();
    await page.locator("#apps-panel").getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 5000 });
    assert.ok(await page.locator("#apps-panel").getByText(/choose Check again/i).filter({ visible: true }).count() >= 1, "the detail says to choose Check again");
    const check = await detailCheckAgain(page);
    const reads = await page.evaluate(() => window.__renderState.appsRequests?.length ?? 0);
    await check.click();
    await page.waitForFunction(n => (window.__renderState.appsRequests?.length ?? 0) > n, reads, { timeout: 5000 });
    assert.deepEqual(await page.evaluate(n => window.__renderState.appsRequests.slice(n), reads), [refresh], refresh ? "Check again asks for a refresh" : "after an unknown install, Check again only reads");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions ?? []), actions, "Check again replays no action");
  } })),
  // A read-only panel drops the app's own Check again, so the detail of an app whose sign-in check is unknown still
  // offers the list's one, and it only reads.
  ...[
    ["no-user-services", { appManagement: "no-user-services", platform: "linux", agentApps: [appState("claude", "auth-unknown"), appState("codex", "auth-unknown"), ...noApps.slice(2)] }, openAppsDuringSetup, true],
    ["install-unknown", { appManagement: "local", appInstallUnknown: true, agentApps: [appState("claude", "auth-unknown"), appState("codex", "auth-unknown"), ...noApps.slice(2)] }, async page => {
      await openAppsDuringSetup(page);
      await appButton(page, "Install: Jcode").click();
      await page.locator("#apps-message").filter({ hasText: unknownAppChangeText }).waitFor();
    }, false],
  ].flatMap(([id, state, act, refresh]) => ["Claude Code", "Codex"].map(title => ({ name: `agent-apps-detail-check-again-read-only-${id}-${title === "Codex" ? "codex" : "claude"}`, state, act, expect: async page => {
    await appButton(page, `Open ${title} setup`).click();
    await page.locator("#apps-panel").getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 5000 });
    const check = await detailCheckAgain(page);
    const before = await page.evaluate(() => ({ reads: window.__renderState.appsRequests?.length ?? 0, actions: [...(window.__renderState.appActions ?? [])] }));
    await check.click();
    await page.waitForFunction(n => (window.__renderState.appsRequests?.length ?? 0) > n, before.reads, { timeout: 5000 });
    assert.deepEqual(await page.evaluate(n => window.__renderState.appsRequests.slice(n), before.reads), [refresh], refresh ? "Check again asks for a refresh" : "after an unknown install, Check again only reads");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions ?? []), before.actions, "Check again changes no app");
  } }))),
  { name: "agent-apps-detail-check-again-auth-unknown", state: { ...connectedApps, agentApps: [appState("claude", "auth-unknown"), ...noApps.slice(1)] }, act: openApps, expect: async page => {
    // Guard, green before the change: the sign-in check's own Check again stays the only one on its detail.
    await appButton(page, "Open Claude Code setup").click();
    await page.locator("#apps-panel").getByRole("heading", { name: "Claude Code", exact: true }).waitFor({ timeout: 5000 });
    await detailCheckAgain(page);
  } },
  // An action taken on a detail keeps focus in the Agent apps panel when its button changes or goes, and Escape still
  // returns to the row.
  ...[
    ["install", { ...connectedApps, agentApps: noApps }, "Jcode", async page => {
      await appButton(page, "Install: Jcode").click();
      await page.locator("#apps-message").filter({ hasText: "Jcode is installed." }).waitFor();
    }],
    ["install-failed", { ...connectedApps, agentApps: noApps, appInstallFails: true }, "Jcode", async page => {
      await appButton(page, "Install: Jcode").click();
      await appButton(page, "Try again: Jcode").waitFor();
    }],
    ["install-unknown", { appManagement: "local", agentApps: noApps, appInstallUnknown: true }, "Jcode", async page => {
      await appButton(page, "Install: Jcode").click();
      await page.locator("#apps-message").filter({ hasText: unknownAppChangeText }).waitFor();
    }],
    ["sign-in", { ...connectedApps, agentApps: [appState("codex", "signed-out")] }, "Codex", async page => {
      await appButton(page, "Sign in: Codex").click();
      await page.locator("#apps-panel").getByText("Signed in", { exact: true }).filter({ visible: true }).waitFor();
    }],
    ["sign-in-failed", { ...connectedApps, agentApps: [appState("codex", "signed-out")], signInFails: true }, "Codex", async page => {
      await appButton(page, "Sign in: Codex").click();
      await appButton(page, "Try again: Codex").waitFor();
    }],
    ["codex-update", { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: "folder-missing" }, "Codex", async page => {
      await appButton(page, "Install: Codex").click();
      await appButton(page, "Update Codex").click();
      await page.locator("#apps-panel").getByText("The older Codex installation is no longer at the expected location. Choose Check again.", { exact: true }).filter({ visible: true }).first().waitFor();
    }],
  ].map(([id, state, title, run]) => ({ name: `agent-apps-detail-action-focus-${id}`, state, act: id === "install-unknown" ? openAppsDuringSetup : openApps, expect: async page => {
    await appButton(page, `Open ${title} setup`).click();
    await page.locator("#apps-panel").getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 5000 });
    await run(page);
    assert.equal(await page.evaluate(() => document.getElementById("apps-panel").contains(document.activeElement)), true, "focus stays in the Agent apps panel");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#app-detail").isHidden(), true, "Escape closes the detail");
    assert.equal(await appButton(page, `Open ${title} setup`).evaluate(el => el === document.activeElement), true, "Escape returns to the row");
  } })),
  ...[
    ["local", { ...connectedApps, agentApps: navigationApps }],
    ["other-copy", { ...connectedApps, agentApps: navigationApps, appManagement: "other-copy", serviceOwner: { kind: "app" } }],
    ["all-missing", { ...connectedApps, agentApps: noApps }],
  ].map(([id, state]) => ({ name: `agent-apps-navigation-hover-contrast-${id}`, state, act: openApps, expect: async page => {
    // The pointer rests on each row in turn, on purpose, so the hover background is measured rather than met by chance.
    await page.addScriptTag({ url: new URL("/axe.js", page.url()).href });
    for (const app of ["claude", "codex", "opencode", "pi", "jcode", "hermes"]) {
      const row = page.locator(`[data-app="${app}"] .app-main`);
      assert.equal(await row.count(), 1, `${app}: its row is listed`);
      await row.hover();
      assert.equal(await row.locator(".app-open").evaluate(button => button.matches(":hover")), true, `${app}: the row's button is hovered before contrast is measured`);
      const failures = await page.evaluate(async selector => (await axe.run(selector, { runOnly: ["color-contrast"] })).violations.flatMap(v => v.nodes.map(n => n.target.join(" "))), `[data-app="${app}"] .app-main`);
      assert.deepEqual(failures, [], `${app}: maker and status keep their contrast on the row's hover`);
    }
    await page.mouse.move(0, 0);
  } })),
  ...[
    ["local", { ...connectedApps, agentApps: navigationApps }],
    ["other-copy", { ...connectedApps, agentApps: navigationApps, appManagement: "other-copy", serviceOwner: { kind: "app" } }],
    ["all-missing", { ...connectedApps, agentApps: noApps }],
  ].map(([id, state]) => ({ name: `agent-apps-navigation-label-in-name-${id}`, state, act: openApps, expect: async page => {
    // The visible words of each navigation button are inside its accessible name; maker and status stay its description.
    const buttons = await page.locator("#app-list .app-open").evaluateAll(nodes => nodes.map(node => {
      const words = text => text.replace(/\s+/g, " ").trim().toLowerCase();
      const described = (node.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent ?? "").join(" ");
      return { label: node.getAttribute("aria-label") ?? "", visible: words(node.innerText), name: words(node.getAttribute("aria-label") ?? ""), described: words(described), row: words(node.closest(".app-row")?.querySelector(".app-maker")?.textContent ?? "") };
    }));
    assert.equal(buttons.length, 6);
    for (const button of buttons) {
      assert.ok(button.name.includes(button.visible), `${button.label}: visible text "${button.visible}" is inside the name`);
      assert.match(button.label, /^Open .+ setup$/);
      assert.ok(button.described.includes(button.row), `${button.label}: the maker is described`);
    }
  } })),
  { name: "agent-apps-list-install-unknown-focus", state: { appManagement: "local", agentApps: noApps, appInstallUnknown: true }, act: openAppsDuringSetup, expect: async page => {
    await appButton(page, "Install: Jcode").focus();
    await page.keyboard.press("Enter");
    await page.locator("#apps-message").filter({ hasText: unknownAppChangeText }).waitFor();
    assert.equal(await page.evaluate(() => document.getElementById("apps-panel").contains(document.activeElement)), true, "focus stays in the Agent apps panel when Install goes");
  } },
  ...[
    ["local", { ...connectedApps, agentApps: navigationApps }],
    ["other-copy", { ...connectedApps, agentApps: navigationApps, appManagement: "other-copy", serviceOwner: { kind: "app" } }],
  ].map(([id, state]) => ({ name: `agent-apps-detail-return-visible-${id}`, state, act: openApps, expect: async page => {
    // The row a detail returns to is in view, not only focused, in a short window.
    const size = page.viewportSize();
    await page.setViewportSize({ width: size.width, height: 540 });
    try {
      for (const leave of ["Escape", "Back"]) {
        await appButton(page, "Open Hermes setup").click();
        await page.locator("#apps-panel").getByRole("heading", { name: "Hermes", exact: true }).waitFor({ timeout: 5000 });
        if (leave === "Escape") await page.keyboard.press("Escape");
        else await appButton(page, "Back to Agent apps").click();
        const row = appButton(page, "Open Hermes setup");
        assert.equal(await row.evaluate(el => el === document.activeElement), true, `${leave} focuses the row`);
        // The focus ring belongs to the row's whole part, so all of it must be in view.
        const box = await row.evaluate(button => {
          const el = button.closest(".app-main") ?? button;
          const r = el.getBoundingClientRect();
          let top = 0, bottom = innerHeight;
          for (let node = el.parentElement; node; node = node.parentElement) {
            if (!/(auto|scroll|hidden)/.test(getComputedStyle(node).overflowY)) continue;
            const clip = node.getBoundingClientRect(); top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom);
          }
          return { top: r.top, bottom: r.bottom, clipTop: top, clipBottom: bottom };
        });
        assert.ok(box.top >= box.clipTop - 0.5 && box.bottom <= box.clipBottom + 0.5, `${leave}: the row is fully in view (${JSON.stringify(box)})`);
      }
    } finally { await page.setViewportSize(size); }
  } })),
  { name: "agent-apps-detail-action-focus-moved", state: { ...connectedApps, platform: "win32", agentApps: noApps, codexReplace: "done" }, act: openApps, expect: async page => {
    // Guard, green before the change: focus the person moved while an action ran is not taken back when it finishes.
    await appButton(page, "Open Codex setup").click();
    await page.locator("#apps-panel").getByRole("heading", { name: "Codex", exact: true }).waitFor({ timeout: 5000 });
    await appButton(page, "Install: Codex").click();
    await appButton(page, "Update Codex").click();
    await page.waitForFunction(() => typeof window.__codexProgress === "function");
    await appButton(page, "Back to Agent apps").focus();
    await page.evaluate(() => window.__codexProgress());
    await page.waitForFunction(() => typeof window.__codexFinish === "function");
    await page.evaluate(() => window.__codexFinish());
    await page.locator("#apps-panel").getByText("Codex is installed", { exact: true }).filter({ visible: true }).first().waitFor();
    assert.equal(await appButton(page, "Back to Agent apps").evaluate(el => el === document.activeElement), true, "focus stays where the person put it");
  } },
  // Official Hermes installs only uv, so what the window shows and says after Install names uv. The owner, service and PATH
  // facts keep their order. A connector that only carries the Hermes name, and every other app, keeps its own title.
  ...[
    ["plain", {}, "#apps-message", "uv is installed."],
    ["unconfirmed", { appService: { state: "pending", reason: "unconfirmed" } }, "#apps-message", "uv is installed. Cotal couldn't confirm that the background service can use it. Choose Check again."],
    ["agents-running", { appService: { state: "pending", reason: "agents-running" }, agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 1) }] }, "#apps-message", "uv is installed. The background service can’t pick it up while agents are running."],
    ["path", { pathAdded: "~/.zshrc" }, "#apps-message", "uv is installed. Cotal added its folder to PATH in ~/.zshrc."],
    ["owner-changed", { ownerChangesOnInstall: true }, "#apps-owner", "uv is installed. Another copy of Cotal runs the background service (the Cotal app), so this copy can't finish setting up Hermes."],
  ].map(([id, extra, where, sentence]) => ({ name: `agent-apps-hermes-uv-installed-${id}`, state: { ...connectedApps, agentApps: noApps, ...extra }, act: async page => {
    await openApps(page);
    await appButton(page, "Install: Hermes").click();
    await page.locator('[data-app="hermes"][data-state="installed"]').waitFor();
  }, expect: async page => {
    await page.waitForFunction(([selector, text]) => document.querySelector(selector)?.textContent === text, [where, sentence], { timeout: 5000 });
    assert.equal(await page.locator(where).isVisible(), true, "the sentence is visible");
    assert.equal(await page.locator("#announcer").textContent(), sentence, "the sentence is spoken");
    assert.doesNotMatch(await page.locator("#apps-panel").innerText(), /Hermes is installed/, "nothing says Hermes is installed");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appActions), ["agent-app-install:hermes"], "the connector's own name is installed");
    if (id === "owner-changed") assert.equal(await page.getByRole("button", { name: "Fix in Connection", exact: true }).isVisible(), true, "the owner's recovery stays");
  } })),
  { name: "agent-apps-hermes-uv-installing", state: { ...connectedApps, agentApps: noApps, appInstallHold: true }, act: openApps, expect: async page => {
    await appButton(page, "Install: Hermes").click();
    await page.waitForFunction(() => document.querySelector("#announcer")?.textContent === "Installing uv for Hermes.", null, { timeout: 5000 });
  } },
  ...[
    ["third-party-hermes", noApps.map(app => app.name === "hermes" ? { ...app, package: "cotal-connector-hermes-fork" } : app), "Hermes"],
    ["pi", noApps, "pi"],
  ].map(([id, agentApps, title]) => ({ name: `agent-apps-installed-title-${id}`, state: { ...connectedApps, agentApps }, act: async page => {
    // Guard, green before the change.
    await openApps(page);
    await appButton(page, `Install: ${title}`).click();
    await page.locator(`[data-app="${agentApps.find(app => app.title === title).name}"][data-state="installed"]`).waitFor();
  }, expect: async page => {
    await page.waitForFunction(text => document.querySelector("#apps-message")?.textContent === text, `${title} is installed.`, { timeout: 5000 });
    assert.equal(await page.locator("#announcer").textContent(), `${title} is installed.`);
  } })),
  { name: "agent-apps-signed-out-needs", state: { ...connectedApps, platform: "win32", agentApps: [appState("claude", "signed-in"), appState("codex", "signed-out"), { ...appState("opencode", "missing"), install: undefined }, appState("pi", "missing", { install: { source: "pi.dev", needs: ["node", "npm"] } }), appState("jcode", "installed"), appState("hermes", "missing")] }, act: openApps, expect: async page => {
    assert.equal(await appButton(page, "Sign in: Codex").isVisible(), true);
    assert.match(await page.locator('[data-app="opencode"] .app-status').textContent(), /No installer for Windows/);
    assert.match(await page.locator('[data-app="pi"] .app-status').textContent(), /Needs node and npm installed first/);
    assert.equal(await page.locator('[data-app="pi"] .app-action button').count(), 0);
  } },
];
// A window that settled on a start-up result, then a later setup: held, a status push while held, two answers that
// cannot say with a push after each, the bound with Check again at the third, then the confirmed end. And a late code
// 25 that offers Install again and dispatches nothing by itself. Driven on the window's own poll by running its kept timers.
const heldOutcome = (attempt, taken, result) => ({ attempt, taken, result });
const startupSuccess = heldOutcome("p-1", "startup", { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true });
const lateSuccess = heldOutcome("p-2", "late", { schema: 1, from: "0.156.0", target: "0.156.0", phase: "installed", reopen: true });
const pollOnce = async page => { await page.evaluate(() => window.__runTimers()); await page.waitForTimeout(150); };
const pushNow = page => page.evaluate(() => window.__pushStatus?.());
// Showing the window polls only when the push stream has closed. Keep the reconnect timer parked in these cases.
export async function closeStatusWatch(page) {
  await page.waitForFunction(() => typeof window.__closeStatusWatch === "function" && document.documentElement.dataset.watchMode === "push", null, PRESS_READ);
  await page.evaluate(() => window.__closeStatusWatch({ v: 1, event: "result", ok: true, result: { closed: true, watchMode: "push" } }));
}
export const showDesktop = page => page.evaluate(() => {
  window.__emitTauri("desktop-hidden", null);
  window.__emitTauri("desktop-shown", null);
});
const earlyWindowRenderScenarios = [
  ...["unknown", "reject"].map(miss => ({
    name: `setup-held-two-${miss === "reject" ? "rejected" : "unknown"}-then-bound-then-end`,
    state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: false, update: { ...update, automatic: false }, recordApplyVersion: true, keepLongTimers: true,
      appUpdate: { phase: "current" },
      resultScript: [startupSuccess, startupSuccess, { deferred: "held" }, miss === "reject" ? "reject" : { deferred: "unknown" }, miss === "reject" ? "reject" : { deferred: "unknown" }, miss === "reject" ? "reject" : { deferred: "unknown" }, lateSuccess] },
    expect: async page => {
      await page.waitForFunction(() => typeof window.__pushStatus === "function" && typeof window.__runTimers === "function");
      await pollOnce(page);
      // held, and a push while held
      await pollOnce(page); await pushNow(page); await page.waitForTimeout(150);
      assert.equal(await page.locator("#connection-title").textContent(), "Cotal is updating", "held");
      for (let n = 1; n <= 3; n++) {
        await pollOnce(page); await pushNow(page); await page.waitForTimeout(150);
        const title = await page.locator("#connection-title").textContent();
        if (n < 3) assert.equal(title, "Cotal is updating", `still in progress after miss ${n}`);
        else {
          assert.equal(await page.locator("#recover").textContent(), "Check again", "the bound at the third");
          assert.match(await page.locator("main").innerText(), /Cotal couldn't read the update result\./);
        }
      }
      await pollOnce(page); await pushNow(page); await page.waitForTimeout(150);
      assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected", "the confirmed end");
      assert.deepEqual(await page.evaluate(() => ({ takes: window.__renderState.resultTakes, applies: window.__renderState.appApplies ?? [], urls: window.__renderState.openedUrls ?? [] })),
        { takes: 2, applies: [], urls: [] }, "two takes, nothing dispatched");
    } })),
  // Setup runs while the window is open (every request refused as setup running), then stops partway: the previous app
  // stays and every request is refused as interrupted. Automatic updates are off, so nothing but the finish could apply.
  { name: "setup-late-code-25-install-again-no-dispatch",
    state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: false, update: { ...update, automatic: false },
      recordApplyVersion: true, keepLongTimers: true,
      statusRefusal: { code: "SETUP_RUNNING", message: "Cotal is being updated. This window updates when it finishes." },
      appUpdate: { phase: "available", version: "0.161.0" },
      resultScript: [{ deferred: "held" }, { deferred: "held" },
        { answer: heldOutcome("p-1", "late", { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, code: 25,
          reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." }),
          set: { statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } } }] },
    expect: async page => {
      await page.waitForFunction(() => typeof window.__runTimers === "function");
      for (let i = 0; i < 4; i++) await pollOnce(page);
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again", null, { timeout: 5000 });
      assert.deepEqual(await page.evaluate(() => ({ takes: window.__renderState.resultTakes, presented: window.__renderState.serviceRecordReads,
        applies: window.__renderState.appApplies ?? [], urls: window.__renderState.openedUrls ?? [] })),
        { takes: 1, presented: 1, applies: [], urls: [] }, "the late result is taken and shown once, nothing applied by itself");
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1, null, { timeout: 5000 });
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true, version: "0.161.0" }], "one press, one apply");
    } },
];
export const scenarios = [
  { name: "dashboard-without-a-space-stays-on-home", state: { installed: true },
    act: async page => {
      await page.evaluate(() => window.__emitTauri("desktop-open-settings", null));
      await page.locator("#settings-panel:not([hidden])").waitFor();
      await page.evaluate(() => window.__emitTauri("desktop-open-dashboard", null));
    }, expect: async page => {
      assert.equal(await page.locator("#connection-view").isVisible(), true);
      assert.equal(await page.locator("#notice").textContent(), "Connect this computer to a space first, then open the dashboard.");
      assert.equal(await page.locator("#notice").isVisible(), true);
      assert.equal(await page.locator("#connection-title").evaluate(node => document.activeElement === node), true);
    },
  },
  ...[
    ["stopped", "Cotal couldn't install version 0.161.0 automatically and won't try this version again. Open the release page to install it yourself.", "update-release-page"],
    ["setup-incomplete", "Cotal 0.161.0 is installed, but setup didn't finish. Choose Repair to check the background service.", "update-repair"],
    ["retry", "Cotal couldn't install version 0.161.0 automatically. It will try again.", null],
  ].map(([kind, copy, button]) => ({ name: `settings-service-install-${kind}`,
    state: { installed: true, connected: true, platform: "linux", appUpdate: { phase: "unconfigured" },
      update: { ...update, channel: "npm", installResult: { kind, version: "0.161.0" }, lastResult: "reconcile failed: test record" } },
    act: page => page.click("#view-settings"), expect: async page => {
      assert.equal(await page.locator("#settings-update-summary").textContent(), copy);
      const actions = page.locator("#settings-update-summary").locator("../..").locator("button:visible");
      assert.deepEqual(await actions.evaluateAll(items => items.map(item => item.id)), button ? [button] : []);
      assert.equal(await page.locator("#update-result-details").isVisible(), true);
      assert.equal(await page.locator("#update-result-detail").isVisible(), false);
    },
  })),
  ...[
    ["zero", { state: "known", count: 0 }, "No agents are running."],
    ["one", { state: "known", count: 1 }, "1 agent is running, but Cotal isn’t managing it right now."],
    ["two", { state: "known", count: 2 }, "2 agents are running, but Cotal isn’t managing them right now."],
    ["unknown", { state: "unknown" }, "No agents are listed."],
  ].map(([label, heldAgents, sentence]) => ({
    name: `running-unmanaged-${label}`,
    state: { installed: true, connected: true, servicePortrait: { availability: "running", own: true, kind: "app", version: "0.223.0", agents: [], lines: [], heldAgents } },
    act: async page => { await page.click("#view-settings"); await page.getByText(sentence, { exact: true }).waitFor(); },
    expect: async page => {
      assert.equal(await page.getByText(sentence, { exact: true }).count(), 1);
      assert.equal(await page.getByText("No agents are running.", { exact: true }).isVisible(), label === "zero");
    },
  })),
  ...["restart", "stop", "remove"].map(op => ({
    name: `running-unmanaged-${op}-question`,
    state: { installed: true, connected: true, servicePortrait: { availability: "running", own: true, kind: "app", version: "0.223.0", agents: [], lines: [], heldAgents: { state: "known", count: 2 } } },
    act: async page => {
      await page.click("#view-settings");
      await page.locator("#service-held-note:not([hidden])").waitFor();
      await page.click(`#${op}-service`);
      await page.locator(`${op === "stop" ? "#service-confirmation" : "#service-manage-confirmation"}:not([hidden])`).waitFor();
    },
    expect: async page => {
      const question = page.locator(op === "stop" ? "#service-confirmation" : "#service-manage-confirmation");
      assert.match(await question.textContent(), /2 agents are running, but Cotal isn’t managing them right now\./);
      assert.doesNotMatch(await question.textContent(), /No agents are running\./);
    },
  })),
  { name: "running-unmanaged-adopted", state: {
    installed: true, connected: true,
    servicePortrait: { availability: "running", own: true, kind: "app", version: "0.223.0", agents: [], lines: [], heldAgents: { state: "known", count: 1 } },
  }, act: async page => {
    await page.click("#view-settings");
    await page.locator("#service-held-note:not([hidden])").waitFor();
    await page.evaluate(() => {
      const state = window.__renderState;
      const agent = { name: "writer", lifecycleUid: "fixture-lifecycle", state: "running", application: "codex", cwd: "/fixture", startedAt: "2026-12-23T00:00:00Z" };
      state.servicePortrait.heldAgents = { state: "known", count: 0 };
      state.servicePortrait.agents = [agent.name];
      state.servicePortrait.lines = [{ id: agent.lifecycleUid, label: agent.name, kind: "agent" }];
      state.agents = [{ space: "acme-team", state: "read", agents: [agent] }];
      window.__pushStatus();
    });
    await page.locator("#service-agent-names li").waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#service-held-note").isVisible(), false);
    assert.equal(await page.locator("#service-agent-names").textContent(), "writer");
  } },
  { name: "remove-space-review-checking", state: { installed: true, connected: true, signedIn: true, holdDisconnectReview: true },
    act: async page => {
      await page.locator('#connected-spaces button[data-action="remove"]').first().click();
      await page.locator('[role="status"][data-action-progress]').waitFor();
    }, expect: async page => {
      const progress = page.locator('[role="status"][data-action-progress]');
      assert.equal(await progress.count(), 1);
      assert.equal(await progress.textContent(), "Checking which agents are running…");
      assert.equal(await progress.getAttribute("data-progress-spinner"), null, "one spinner, on the pressed Remove");
      assert.equal(await page.locator('#connected-spaces button[data-action="remove"][data-progress-control][aria-busy="true"]').count(), 1);
      assert.equal(await page.locator('.remove-confirmation [data-part="remove"]').isDisabled(), true);
    } },
  ...[
    ["named", [{ id: "uid_writer", name: "Writer", application: "codex" }], "This stops 1 running agent (Writer (Codex))."],
    ["unknown", null, "Cotal couldn't check which agents are running. Any that are running from this space stop."],
  ].map(([label, disconnectReviewAgents, expected]) => ({
    name: `remove-space-review-${label}`,
    state: { installed: true, connected: true, signedIn: true, disconnectReviewAgents },
    act: async page => {
      await page.locator('#connected-spaces button[data-action="remove"]').first().click();
      await page.locator(".remove-confirmation").getByText(expected, { exact: true }).waitFor();
    },
    expect: async page => {
      const question = page.locator(".remove-confirmation");
      assert.equal(await question.locator("#remove-confirmation-copy").textContent(), expected);
      assert.equal(await question.locator('[data-part="cancel"]').evaluate(node => document.activeElement === node), true);
      assert.equal(await question.locator('[data-part="remove"]').isEnabled(), true);
    },
  })),
  ...earlyWindowRenderScenarios,
  ...appsScenarios,
  ...[false, true].map(confirm => ({
    name: `custody-recovery-${confirm ? "confirm" : "cancel"}`,
    state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected", lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } }] } },
    expect: async page => {
      const button = page.getByRole("button", { name: /^Move to this account for / });
      await button.waitFor();
      assert.equal(await page.locator('[data-testid="connected-space-row"] small').last().textContent(), "This space is set up under another sign-in on this computer.");
      assert.doesNotMatch(await page.locator('[data-testid="connected-space-row"]').textContent(), /old\.example|https?:/);
      let asked = "";
      page.once("dialog", dialog => { asked = dialog.message(); return confirm ? dialog.accept() : dialog.dismiss(); });
      await button.click();
      assert.equal(asked, "Move Acme team to the account you're signed in with?");
      if (confirm) await page.waitForFunction(() => window.__renderState.accountRequests.some(row => row.op === "space-recover"));
      assert.deepEqual(await page.evaluate(() => window.__renderState.accountRequests.filter(row => row.op === "space-recover")), confirm ? [
        { op: "space-recover", space: "acme-team", candidate: "b".repeat(64), holder: "https://old.example/api/auth" },
      ] : []);
    },
  })),
  ...["proposal-expired", "proposal-refused"].map(lastRefusal => ({
    name: `space-row-connected-${lastRefusal}`,
    state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected", machineService: "refused", lastRefusal }] } },
    expect: async page => {
      const row = page.locator('[data-testid="connected-space-row"]');
      await row.waitFor();
      assert.equal(await row.locator(".space-word").textContent(), "Needs you");
      assert.match(await row.locator("small").last().textContent(), /^Connected\. The (request|space owner)/);
      assert.deepEqual(await row.locator(".space-actions button").allTextContents(), ["Ask again", "Remove"]);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    },
  })),
  // Each saved refusal shows a plain sentence and offers Remove alongside any fix.
  // The window carries no service sentence, address or command.
  ...[
    { state: "held", saved: ["The local space connection is held by https://cloud.cotal.ai/api/auth.", "The local space connection is held by https://cloud.cotal.ai/api/auth."], text: "This space is set up under another sign-in on this computer.", label: "Remove" },
    { state: "no-app", saved: ["no available application"], text: "No agent app is installed.", label: "Set up agent apps" },
    { state: "sign-in", saved: ["not-signed-in"], text: "Sign in again to use this space.", label: "Sign in" },
    { state: "starting", saved: ["Manager is not answering"], text: "Starting this space. Cotal keeps trying by itself.", label: "Remove", managerReason: "Manager exited (code 1)" },
    { state: "unreachable", saved: ["unreachable"], text: "Can't reach this space. Cotal keeps trying by itself.", label: "Remove" },
    { state: "removal-failed", saved: ["disconnect refused; inspect daemon status before retrying"], text: "Couldn't remove this space from this computer. Cotal keeps trying by itself.", label: "Remove" },
    { state: "unknown", saved: ["NEVER_SEEN_REFUSAL: run `cotal daemon setup --space acme-team`"], text: "Can't connect this space.", label: "Repair" },
  ].map(({ state, saved, text, label, managerReason }) => ({
    name: `space-row-${state}`,
    state: { installed: true, signedIn: true, multiple: saved.length > 1, account: { mode: "account", hostSupport: "supported", spaces: saved.map((lastRefusal, index) => ({ space: index ? "research" : "acme-team", desired: true, observed: "not-requested", lastRefusal })) }, ...(managerReason ? { managers: [{ space: "acme-team", state: "starting", restarts: 1, reason: managerReason, next: "read `cotal daemon status --space acme-team`; the daemon will retry" }] } : {}) },
    expect: async page => {
      const rows = page.locator('[data-testid="connected-space-row"]');
      await rows.first().waitFor();
      assert.equal(await rows.count(), saved.length);
      for (let index = 0; index < saved.length; index++) {
        assert.equal(await rows.nth(index).locator("small").last().textContent(), text);
        assert.deepEqual(await rows.nth(index).locator(".space-actions button").allTextContents(), label === "Remove" ? [label] : [label, "Remove"]);
      }
      assert.doesNotMatch(await page.locator("main").textContent(), /`|\bcotal [a-z]|https?:\/\/|held by|inspect |\bManager\b/);
      const statusReads = await page.evaluate(() => window.__renderState.statusRequests ?? 0);
      if (label === "Remove") {
        const dialogs = [];
        page.on("dialog", dialog => { dialogs.push(dialog.type()); return dialog.dismiss(); });
        await rows.first().locator(".space-actions button").click();
        const question = rows.first().locator(".remove-confirmation");
        assert.equal(await question.locator("h3").textContent(), "Remove Acme team from this computer?");
        await question.locator('[data-part="remove"]:enabled').waitFor();
        assert.equal(await question.locator("p").count(), 1, "the sentence about the check is gone");
        assert.equal(await question.locator("p").textContent(), "");
        assert.deepEqual(await question.locator("button").allTextContents(), ["Cancel", "Remove"]);
        assert.equal(await question.getByRole("button", { name: "Cancel" }).evaluate(button => button === document.activeElement), true, "Cancel has focus");
        await question.getByRole("button", { name: "Cancel" }).click();
        assert.equal(await question.count(), 0, "Cancel closes the question");
        assert.deepEqual(dialogs, [], "the question is in the window, never a script dialog");
        assert.equal(await page.evaluate(() => window.__renderState.accountRequests.filter(row => row.op === "service-disconnect").length), 0, "Cancel removes nothing");
        return;
      }
      await rows.first().locator("button", { hasText: label }).click();
      if (label === "Check again") await page.waitForFunction(count => (window.__renderState.statusRequests ?? 0) > count, statusReads);
      if (label === "Sign in") await page.waitForFunction(() => window.__renderState.logins === 1);
      if (label === "Set up agent apps") await page.locator("#apps-panel:not([hidden])").waitFor();
      if (label === "Repair") await page.waitForFunction(() => window.__renderState.repairPlans === 1);
      assert.equal(await page.evaluate(() => window.__renderState.accountRequests.filter(row => row.op === "service-disconnect").length), 0, "a fixing button never removes the space");
    },
  })),
  (() => {
    // What 0.184.1 records, word for word, when the agent app connectors could not be set up without npm.
    const reason = "hosted connector reconciliation failed: replacement connector reconciliation failed (exit 1): × a previous connector seed failed (package \"claude\", phase add): failed to seed connector \"claude\" from /Users/ada/.config/cotal/seed/store/0.177.0/claude: @cotal-ai/connector-claude-code npm install failed: npm is not on PATH - fix that, then run `cotal ext seed --repair`";
    const connectors = { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the agent app connectors on this computer.", change: "Set up the agent app connectors again." };
    const spaces = { step: "spaces", outcome: "fix", spaces: ["acme-team"], found: "1 space has stopped on this computer.", change: "Start those spaces again." };
    return { name: "connector-setup-repair", state: {
      installed: true, signedIn: true, connected: true,
      managers: [{ space: "acme-team", state: "refused", restarts: 0, hostingIntent: true, startupFailure: "connector-setup-failed", reason, next: "correct the connector cause, run `cotal ext seed --repair` with the daemon's installed CLI, then retry setup; the daemon will retry automatically" }],
      repairPlan: { digest: "c".repeat(64), steps: [{ step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." }, connectors, spaces] },
      repairApply: { repaired: true, remaining: [], steps: [{ ...connectors, changed: "The agent app connectors were set up again." }, { ...spaces, changed: "acme-team was started again." }] },
    }, expect: async page => {
      await page.locator("#recovery-panel:not([hidden])").waitFor();
      assert.equal(await page.locator("#connection-title").textContent(), "The agent host for this space stopped");
      assert.notEqual(await page.locator("#connection-title").textContent(), "The background service is stopped");
      assert.equal(await page.locator("button:visible", { hasText: /^Repair$/ }).count(), 1, "1 Repair button on the screen");
      assert.doesNotMatch(await page.locator("main").textContent(), /`|\bcotal [a-z]|\bnpm\b|\/Users\//, "no command line, npm or path in the window or Details");
      await page.locator("#recover").click();
      await page.locator("#repair-panel:not([hidden])").waitFor();
      assert.deepEqual(await page.locator("#repair-steps li").allTextContents(), [
        "This copy of Cotal runs the background service.",
        "Cotal couldn't set up the agent app connectors on this computer.Set up the agent app connectors again.",
        "1 space has stopped on this computer.Start those spaces again.",
      ]);
      await page.locator("#repair-apply").click();
      await page.waitForFunction(() => (window.__renderState.repairApplies ?? []).length === 1);
      await page.waitForFunction(() => document.querySelector("#repair-title")?.textContent === "The agent app connectors were set up again. acme-team was started again.");
      assert.equal(await page.locator("#repair-steps li").count(), 0, "nothing is left, so no row is listed");
      assert.deepEqual(await page.locator("#repair-panel button:visible").allTextContents(), ["Home"], "one Home and no Cancel once finished");
      assert.deepEqual(await page.evaluate(() => window.__renderState.repairApplies), [{ op: "repair-apply", digest: "c".repeat(64), consent: [] }], "1 apply, asking for nothing");
      await page.locator("#repair-apply").click();
      await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent === "This computer is connected");
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    } };
  })(),
  (() => {
    // A reported Repair result: one step fixed, and the old registration in demo still left after
    // the space said an older copy still answers. The applied list and the new check both name demo.
    const running = { step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", change: "Restart the background service with this version." };
    const stale = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "demo", found: "An old copy of this computer's agent host is still registered in demo.", change: "Remove the old registration and start the agent host again." };
    const fine = [
      { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
      { step: "agent-apps", outcome: "ok", found: "The background service finds your agent apps." },
      { step: "connectors", outcome: "ok", found: "The agent app connectors are set up." },
      { step: "spaces", outcome: "ok", found: "Every space on this computer is running." },
    ];
    return { name: "repair-result-left-for-you", state: {
      installed: true, signedIn: true, connected: true,
      repairPlan: { digest: "e".repeat(64), steps: [fine[0], running, ...fine.slice(1), stale] },
      repairApply: { repaired: false, remaining: [stale], steps: [fine[0], { ...running, changed: "The background service was restarted with this version." }, ...fine.slice(1), { ...stale, changed: "An older copy of this computer's agent host still answers in demo, so Repair left it alone." }] },
    }, act: async page => {
      await page.locator("#connected-panel:visible").waitFor();
      await page.evaluate(() => window.__emitTauri("desktop-open-repair", null));
      await page.locator("#repair-panel:not([hidden])").waitFor();
      await page.locator("#repair-apply").click();
      await page.waitForFunction(() => (window.__renderState.repairApplies ?? []).length === 1);
      await page.waitForFunction(() => document.querySelector("#repair-apply")?.textContent === "Home");
    }, expect: async page => {
      const panel = page.locator("#repair-panel");
      assert.equal(await page.locator("#repair-title").textContent(), "The background service was restarted with this version.", "one line says what was fixed");
      assert.equal(await page.locator("#notice:visible").count(), 0, "no second boxed sentence");
      assert.equal(await page.locator("#connection-description:visible").count(), 0, "no subtitle under the title while the result shows");
      const rows = panel.locator("#repair-steps li");
      assert.deepEqual(await rows.allTextContents(), ["An old copy of this computer's agent host is still registered in demo.Repair again"], "only the step left for the person, once");
      assert.equal(await rows.locator("small").count(), 0, "no second grey sentence on a row");
      assert.deepEqual(await rows.first().locator("button").allTextContents(), ["Repair again"], "the row's one button");
      assert.equal(await rows.first().locator("button").evaluate(button => document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent), "An old copy of this computer's agent host is still registered in demo.", "a screen reader hears which row the button is for");
      assert.deepEqual(await panel.locator("button:visible").allTextContents(), ["Repair again", "Home"], "one Home and no Cancel once finished");
      const edge = await page.locator(".connection-card").evaluate(el => el.getBoundingClientRect().right);
      for (const box of await panel.locator("li, li button, #repair-title").evaluateAll(els => els.map(el => el.getBoundingClientRect().right))) assert.ok(box <= edge + 0.5, "nothing past the card's right edge");
      await rows.first().locator("button").click();
      await page.waitForFunction(() => (window.__renderState.repairApplies ?? []).length === 2);
      assert.deepEqual(await page.evaluate(() => window.__renderState.repairApplies[1]), { op: "repair-apply", digest: "e".repeat(64), consent: ["remove-old-registration"] }, "Repair again runs the same approved change again");
    } };
  })(),
  ...[false, true].map(hosted => {
    const fix = { step: "service-running", outcome: "fix", found: "The background service needs to restart.", change: "Restart the background service." };
    const stale = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "cotal_cloud", found: "An old registration is still in cotal_cloud." };
    return { name: `repair-registration-${hosted ? "used" : "unused"}`, state: {
      installed: true, connected: true, repairPlan: { digest: "e".repeat(64), steps: [fix] },
      repairApply: { repaired: !hosted, steps: [{ ...fix, changed: "The background service was restarted." }], remaining: hosted ? [stale] : [] },
    }, act: async page => {
      await page.evaluate(() => window.__emitTauri("desktop-open-repair", null));
      await page.locator("#repair-apply:visible").click();
      await page.waitForFunction(() => document.querySelector("#repair-apply").textContent === "Home");
    }, expect: async page => {
      assert.doesNotMatch(await page.locator("#repair-panel").innerText(), /demo/);
      assert.deepEqual(await page.locator("#repair-steps button").allTextContents(), hosted ? ["Repair again"] : []);
      await page.getByRole("tab", { name: "Home" }).click();
      assert.equal(await page.locator("#repair-panel").isVisible(), false);
    } };
  }),
  { name: "repair-takeover-waits-for-update-handover", state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: false, agents: [] },
    repairPlan: { digest: "e".repeat(64), steps: [{ step: "service-running", outcome: "unchecked", found: "Cotal is finishing an update and restarts the background service itself. Repair leaves the service alone until the update is done." }] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-manage-action")?.textContent === "Repair");
    await page.locator("#service-manage-action").click();
    await page.locator("#repair-panel:not([hidden])").waitFor();
  }, expect: async page => {
    assert.deepEqual(await page.locator("#repair-steps li").allTextContents(), ["Cotal is finishing an update and restarts the background service itself. Repair leaves the service alone until the update is done."]);
    assert.equal(await page.locator("#repair-apply").textContent(), "Done");
    assert.equal(await page.locator("#repair-consent").isHidden(), true);
    assert.equal(await page.locator("#repair-panel").getByRole("button", { name: "Use this app", exact: true }).count(), 0);
    assert.equal(await page.locator("#repair-panel").getByRole("button", { name: "Repair", exact: true }).count(), 0);
  } },
  (() => {
    // The plan was read just before an update handed the service over, and Repair was pressed during it: the apply is
    // refused before any step ran. The person reads that the update is finishing and that Repair changed nothing, with
    // one way on that reads the service again. The sidebar says Updating, not Repair needed.
    const title = "Cotal is being updated";
    const description = "Cotal is finishing an update and restarts the background service itself, so Repair changed nothing. Check again once the update is done.";
    const waiting = "Cotal is finishing an update and restarts the background service itself. Repair leaves the service alone until the update is done.";
    const fix = { step: "service-running", outcome: "fix", found: "The background service is not running.", change: "Start the background service." };
    return { name: "repair-refused-during-update-handover", state: {
      installed: true, connected: true, signedIn: true,
      repairPlan: { digest: "e".repeat(64), steps: [{ step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." }, fix] },
      repairApplyRefusal: { code: "LIFECYCLE_BLOCKED", message: `${waiting} Nothing was changed.`, native: "HANDOVER_PENDING" },
    }, act: async page => {
      await page.evaluate(() => window.__emitTauri("desktop-open-repair", null));
      await page.locator("#repair-apply:visible").click();
      await page.waitForFunction(() => (window.__renderState.repairApplies ?? []).length === 1);
      await page.waitForFunction(() => document.querySelector("#repair-panel").hidden);
    }, expect: async page => {
      assert.equal(await page.locator("#connection-title").textContent(), title);
      assert.equal(await page.locator("#connection-description").textContent(), description);
      const recover = page.locator("#recovery-panel").getByRole("button");
      assert.deepEqual(await recover.allTextContents(), ["Check again"], "one way on");
      assert.equal(await page.locator("#recovery-panel").getByRole("button", { name: "Repair", exact: true }).count(), 0, "no Repair button in this view");
      assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal couldn't finish updating", "with no installed update receipt in the fixture, the refusal alone does not turn the sidebar to Repair needed");
      assert.doesNotMatch(await page.locator("#connection-title, #connection-description, #recovery-panel").evaluateAll(nodes => nodes.map(node => node.textContent).join("\n")), /LIFECYCLE_BLOCKED|HANDOVER_PENDING/, "no raw code outside Details");
      const details = await page.locator("#refusal-detail").textContent();
      assert.match(details, /HANDOVER_PENDING/, "Details keep the raw line");
      assert.ok(details.includes(waiting), "Details keep the service's own text");
      const before = await page.evaluate(() => ({ ops: [...window.__renderState.daemonOps], applies: window.__renderState.repairApplies.length, plans: window.__renderState.repairPlans }));
      await recover.first().click();
      await page.waitForFunction(count => window.__renderState.daemonOps.filter(op => op === "status").length > count, before.ops.filter(op => op === "status").length);
      const after = await page.evaluate(() => ({ ops: [...window.__renderState.daemonOps], applies: window.__renderState.repairApplies.length, plans: window.__renderState.repairPlans }));
      assert.ok(after.ops.slice(before.ops.length).includes("status"), "Check again sends a status read");
      assert.equal(after.ops.slice(before.ops.length).filter(op => op === "repair-plan" || op === "repair-apply").length, 0, "Check again sends no repair request");
      assert.equal(after.applies, before.applies);
      assert.equal(after.plans, before.plans);
    } };
  })(),
  (() => {
    // Repair again after the computer changed: the fresh plan removes a registration in a space the
    // person never saw. The same kind of change was approved, but not this one, so it is shown first.
    const stale = space => ({ step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space, found: `An old copy of this computer's agent host is still registered in ${space}.`, change: "Remove the old registration and start the agent host again." });
    const owner = { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." };
    return { name: "repair-again-changed-plan", state: {
      installed: true, signedIn: true, connected: true,
      repairPlan: { digest: "e".repeat(64), steps: [owner, stale("demo")] },
      repairPlanAgain: { digest: "f".repeat(64), steps: [owner, stale("demo"), stale("research")] },
      repairApply: { repaired: false, remaining: [stale("demo")], steps: [owner, { ...stale("demo"), changed: "An older copy of this computer's agent host still answers in demo, so Repair left it alone." }] },
    }, act: async page => {
      await page.locator("#connected-panel:visible").waitFor();
      await page.evaluate(() => window.__emitTauri("desktop-open-repair", null));
      await page.locator("#repair-panel:not([hidden])").waitFor();
      await page.locator("#repair-apply").click();
      await page.waitForFunction(() => (window.__renderState.repairApplies ?? []).length === 1);
      await page.locator("#repair-steps li button").first().click();
      await page.waitForFunction(() => window.__renderState.repairPlans === 2);
      // Settled either way: the plan is shown for approval, or it was applied without asking.
      await page.waitForFunction(() => document.querySelector("#repair-title")?.textContent === "Repair this computer" || window.__renderState.repairApplies.length === 2);
      await page.waitForTimeout(200);
    }, expect: async page => {
      assert.equal(await page.evaluate(() => window.__renderState.repairApplies.length), 1, "a changed plan is not applied without asking");
      assert.match(await page.locator("#repair-consent").textContent(), /\bresearch\b/, "the approval names the space that is new");
      assert.equal(await page.locator("#repair-apply").textContent(), "Repair", "the one button asks for the new approval");
      await page.locator("#repair-apply").click();
      await page.waitForFunction(() => window.__renderState.repairApplies.length === 2);
      assert.equal(await page.evaluate(() => window.__renderState.repairApplies[1].digest), "f".repeat(64), "approving runs exactly the plan shown");
    } };
  })(),
  { name: "single-space-manager-details", state: { installed: true, signedIn: true, connected: true, managers: [{ space: "acme-team", state: "refused", restarts: 0, reason: "the space refused remote supervision", next: "run `cotal daemon login --idp https://cloud.cotal.ai/api/auth`, correct the reported cause, then run `cotal daemon setup --space acme-team`" }] }, expect: async page => {
    await page.locator("#details:not([hidden])").waitFor();
    assert.equal(await page.locator("#refusal-detail").textContent(), "MANAGER_UNAVAILABLE\nThe agent host for this space stopped. The background service said: the space refused remote supervision");
    assert.doesNotMatch(await page.locator("main").textContent(), /`|\bcotal [a-z]|https?:\/\//);
  } },
  { name: "details-address-for-terminal", state: { installed: true, signedIn: true, connected: true }, act: async page => {
    await page.locator("#connected-panel:visible").waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.watchMode === "push");
    await page.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args) => command === "daemon_request" && args.request.op === "status"
        ? Promise.resolve({ v: 1, event: "result", ok: false, error: { code: "UNREACHABLE", message: "the service stopped at https://cloud.cotal.ai/api/auth" } })
        : invoke(command, args);
      window.__closeStatusWatch({ v: 1, event: "result", ok: true, result: { closed: true, watchMode: "push" } });
    });
    await page.locator("#recovery-panel:visible").waitFor();
  }, expect: async page => {
    const detail = await page.locator("#refusal-detail").textContent();
    assert.match(detail, /^UNREACHABLE\n/);
    assert.doesNotMatch(detail, /https?:\/\//);
    assert.doesNotMatch(await page.locator("main").textContent(), /cloud\.cotal\.ai\/api/);
  } },
  { name: 'mac-apply-busy-reason', state: { installed: true, signedIn: true, connected: true, update, appUpdate: { phase: 'available', version: '0.161.0', reason: 'An app operation is still running. Finish it, then choose Restart to update.' } },
    act: page => page.click('#view-settings'), expect: async page => { assert.match(await page.locator('#settings-update-summary').textContent(), /An app operation is still running/); } },
  { name: "desktop-download-interrupted", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, arch: "arm64", update,
      appUpdate: { phase: "preparing", version: "0.161.0" } },
    expect: async page => {
      await page.click("#view-settings");
      await page.getByRole("button", { name: "Download update" }).click();
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "download-failed", version: "0.161.0", reason: "The download was interrupted.", downloaded: 62914560, total: 68475598 }));
      const settings = page.locator("#settings-panel");
      assert.equal(await page.locator("#settings-update-summary").textContent(), "The download was interrupted.");
      assert.equal(await settings.getByRole("button", { name: "Restart to update" }).count(), 0);
      assert.equal(await settings.getByRole("button", { name: "Check now" }).count(), 0);
      assert.equal(await settings.getByRole("button", { name: "Retry download" }).count(), 1);
      assert.equal(await settings.getByText(/Install the downloaded version/).count(), 0);
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      await page.click("#view-connection");
      const banner = page.locator("#update-banner");
      assert.equal(await page.locator("#update-banner-copy").textContent(), "The download was interrupted.");
      assert.deepEqual(await banner.locator("button:visible").allTextContents(), ["Retry download", "Later"]);
      await banner.getByRole("button", { name: "Retry download" }).click();
      await banner.getByRole("button", { name: "Restart to update" }).waitFor();
      assert.equal(await page.evaluate(() => window.__renderState.appDownloads), 1);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
      await page.click("#view-settings");
      assert.match(await page.locator("#settings-update-summary").textContent(), /downloaded and verified/);
      assert.equal(await settings.getByRole("button", { name: "Restart to update" }).isVisible(), true);
      assert.equal(await settings.getByRole("button", { name: "Retry download" }).count(), 0);
    } },
  { name: 'mac-apply-visible', state: { installed: true, signedIn: true, connected: true, update, appUpdate: { phase: 'available', version: '0.161.0' } },
    act: page => page.click('#view-settings'), expect: async page => {
      assert.equal(await page.locator('#restart-update').isVisible(), true);
      assert.match(await page.locator('#settings-update-summary').textContent(), /Download update/);
      assert.equal(await page.evaluate(() => window.__renderState.appDownloads ?? 0), 0);
      await page.click('#restart-update');
      assert.equal(await page.evaluate(() => window.__renderState.appDownloads), 1);
    } },
  { name: "mac-update-disk-image", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); }, expect: async page => {
      assert.match(await page.locator("#settings-update-summary").textContent(), /disk image/);
      assert.equal(await page.locator("#restart-update").isVisible(), false);
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      await page.getByRole("button", { name: "Move to Applications" }).click();
      assert.deepEqual(await page.evaluate(() => window.__renderState.updateMoves), [{ forUpdate: true }]);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
    } },

  // The banner offers the same in-app action as Settings, without checking browser installer assets.
  ...[["darwin", "available"], ["darwin", "ready"], ["darwin", "failed"], ["win32", "available"], ["win32", "ready"]].map(([platform, phase]) => ({
    name: `banner-restart-${platform}-${phase}`,
    state: { installed: true, signedIn: true, connected: true, platform, arch: platform === "win32" ? "x64" : "arm64", autoUpdates: false, update,
      appUpdate: { phase, version: "0.161.0", ...(phase === "failed" ? { reason: "Signature verification failed" } : {}) },
      releaseAssets: ["Cotal_0.161.0_aarch64.dmg", "Cotal_0.161.0_x64-setup.exe"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), {
        available: "Version 0.161.0 is available. Automatic updates are off. Choose Download update.",
        ready: "Cotal 0.161.0 is downloaded and verified. Choose Restart to update.",
        failed: "Cotal 0.161.0 is available.",
      }[phase]);
      const action = page.locator("#update-banner").getByRole("button", { name: phase === "ready" ? "Restart to update" : phase === "failed" ? "Try again" : "Download update" });
      assert.equal(await action.isVisible(), true);
      assert.equal(await page.locator("#update-download").isVisible(), false, "no download where the app updates itself");
      assert.equal(await page.locator("#update-move").isVisible(), false);
      assert.equal(await page.locator("#update-later").isVisible(), true);
      await action.click();
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1 || window.__renderState.appDownloads === 1);
      const state = await page.evaluate(() => window.__renderState);
      if (phase === "available") {
        assert.equal(state.appDownloads, 1);
        assert.deepEqual(state.appApplies ?? [], [], "Download update never hands off to the installer");
      }
      else assert.deepEqual(state.appApplies, [{ explicit: true }], "the same operation as the Settings button");
      if (phase === "failed") assert.equal((state.appChecks ?? []).filter(check => check.manual).length, 1, "Try again after a failed check checks again before it installs");
      assert.equal(state.browserOpens ?? 0, 0, "nothing opens in the browser");
      assert.equal(state.releaseReads ?? 0, 0, "the installer list is not read for a button that is not shown");
    },
  })),
  // Try again after a failed check checks again first, in the same press: a confirmed candidate installs, "current" installs nothing,
  // and a second failed check installs the held verified candidate. The press shows the check line while it runs.
  ...[
    ["settings", { phase: "ready", version: "0.161.0" }, true],
    ["banner", { phase: "ready", version: "0.161.0" }, true],
    ["settings", { phase: "current", checkedAt: Date.now() }, false],
    ["settings", { phase: "failed", version: "0.161.0", reason: "error sending request for url (http://127.0.0.1/latest.json)" }, true],
    // The release is between publications: the updater keeps the verified candidate, and the retry installs it.
    ["settings", { phase: "preparing", version: "0.161.0" }, true],
  ].map(([place, after, applies]) => ({
    name: `failed-check-try-again-${place}-then-${after.phase}`,
    state: { installed: true, signedIn: true, connected: true, platform: "darwin", arch: "arm64", autoUpdates: false, update, nativeManualCheckHold: true,
      appUpdate: { phase: "failed", version: "0.161.0", reason: "error sending request for url (http://127.0.0.1/latest.json)" },
      appUpdateAfterCheck: after },
    act: async page => {
      await page.evaluate(() => {
        window.__updateCalls = [];
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command === "app_update_check" || command === "app_update_apply") window.__updateCalls.push({ command, ...args });
          return invoke(command, args);
        };
      });
      if (place === "settings") await page.click("#view-settings");
      else await page.locator("#update-banner:visible").waitFor();
    },
    expect: async page => {
      const button = page.locator(place === "settings" ? "#restart-update" : "#update-restart");
      assert.equal(await button.textContent(), "Try again");
      await button.click();
      await page.waitForFunction(() => window.__updateCalls.length > 0);
      const first = await page.evaluate(() => window.__updateCalls[0]);
      console.log(`REPRO failed-check Try again (${place}, then ${after.phase}) first call:`, JSON.stringify(first));
      assert.deepEqual(first, { command: "app_update_check", manual: true }, "a failed check is checked again before any install");
      if (place === "settings") assert.equal(await page.locator("#settings-update-summary").textContent(), "Checking for updates…");
      await page.evaluate(() => window.__releaseCheck());
      if (applies) await page.waitForFunction(() => window.__updateCalls.some(call => call.command === "app_update_apply"));
      else {
        await page.waitForFunction(() => document.querySelector("#settings-update-summary").textContent === "Automatic updates are off. You are up to date.");
        await page.waitForTimeout(300);
      }
      const calls = await page.evaluate(() => window.__updateCalls);
      assert.deepEqual(calls, [{ command: "app_update_check", manual: true }, ...(applies ? [{ command: "app_update_apply", explicit: true }] : [])]);
    },
  })),
  // Check now pressed while Try again's check runs is acknowledged once; the next Check now is a new check, not "already checking".
  { name: "failed-check-try-again-check-now-acknowledged-once",
    state: { installed: true, signedIn: true, connected: true, platform: "darwin", arch: "arm64", autoUpdates: false, update, nativeManualCheckHold: true,
      appUpdate: { phase: "failed", version: "0.161.0", reason: "error sending request for url (http://127.0.0.1/latest.json)" }, appUpdateAfterCheck: { phase: "current", checkedAt: Date.now() } },
    act: page => page.click("#view-settings"),
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      // The window's own automatic check at start is in appChecks too, so only manual checks are counted.
      const manualChecks = () => page.evaluate(() => (window.__renderState.appChecks ?? []).filter(check => check.manual).length);
      await page.click("#restart-update");
      await page.waitForFunction(() => (window.__renderState.appChecks ?? []).filter(check => check.manual).length === 1);
      await page.click("#check-updates");
      assert.equal(await summary.textContent(), "Already checking for updates…");
      assert.equal(await manualChecks(), 1, "Check now during the retry's check starts no second check");
      await page.evaluate(() => window.__releaseCheck());
      await page.waitForFunction(() => document.querySelector("#settings-update-summary").textContent === "Automatic updates are off. You are up to date.");
      await page.click("#check-updates");
      await page.waitForFunction(() => (window.__renderState.appChecks ?? []).filter(check => check.manual).length === 2);
      assert.equal(await summary.textContent(), "Checking for updates…", "a new check after the retry's check ended is not already running");
      await page.evaluate(() => window.__releaseCheck());
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
    } },
  ...[
    ["available", "on", "Version 0.161.0 is available. Download update, or close the window to update automatically."],
    ["available", "off", "Version 0.161.0 is available. Automatic updates are off. Choose Download update."],
    ["available", "unreadable", "Version 0.161.0 is available. Choose Download update. Could not read the automatic update preference."],
    ["ready", "on", "Cotal 0.161.0 is downloaded and verified. Restart to update, or close the window to update automatically."],
    ["ready", "off", "Cotal 0.161.0 is downloaded and verified. Choose Restart to update."],
    ["ready", "unreadable", "Cotal 0.161.0 is downloaded and verified. Choose Restart to update. Could not read the automatic update preference."],
  ].map(([phase, preference, copy]) => ({
    name: `banner-copy-${phase}-${preference}`,
    state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: preference !== "off", policyError: preference === "unreadable",
      appUpdate: { phase, version: "0.161.0" } },
    expect: async page => {
      const banner = page.locator("#update-banner");
      assert.equal(await page.locator("#settings-update-summary").textContent(), copy);
      assert.equal(await banner.isVisible(), true);
      assert.equal(await page.locator("#update-banner-copy").textContent(), copy);
      assert.deepEqual(await banner.locator("button:visible").allTextContents(), [phase === "available" ? "Download update" : "Restart to update", "Later"]);
      assert.equal(await page.evaluate(() => window.__renderState.trayUpdate), "0.161.0");
    },
  })),
  { name: "banner-move-temporary-mac-copy", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      const move = page.locator("#update-banner").getByRole("button", { name: "Move to Applications" });
      assert.equal(await move.isVisible(), true);
      assert.equal(await page.locator("#update-restart").isVisible(), false, "a temporary copy cannot restart into an update");
      assert.equal(await page.locator("#update-download").isVisible(), false);
      await move.click();
      await page.waitForFunction(() => (window.__renderState.updateMoves ?? []).length === 1);
      const state = await page.evaluate(() => window.__renderState);
      assert.deepEqual(state.updateMoves, [{ forUpdate: true }]);
      assert.deepEqual(state.appApplies ?? [], []);
      assert.equal(state.browserOpens ?? 0, 0);
    } },
  // A refused restart is said on the main screen, where the person chose it, not only inside Settings.
  { name: "banner-restart-refused", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "ready", version: "0.161.0" },
      applyError: "Cotal could not install 0.161.0: the update file could not be opened." },
    act: async page => { await page.locator("#update-banner").getByRole("button", { name: "Restart to update" }).click(); },
    expect: async page => {
      await page.locator("#notice:visible").waitFor();
      assert.equal(await page.locator("#notice").textContent(), "Cotal could not install 0.161.0: the update file could not be opened.");
      assert.equal(await page.locator("#notice").evaluate(node => node.classList.contains("error")), true);
      assert.equal(await page.locator("#update-restart").isEnabled(), true, "it can be chosen again");
    } },
  // While Move runs from the banner, the banner says so: a full copy of the app takes a while, and quitting
  // part way leaves a partial copy in Applications.
  { name: "banner-move-progress", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, moveHold: true, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      await page.locator("#update-banner").getByRole("button", { name: "Move to Applications" }).click();
      await page.waitForFunction(() => typeof window.__releaseMove === "function");
      assert.equal(await page.locator("#update-banner-copy").textContent(), "Moving Cotal to Applications…", "the banner says what is happening");
      assert.equal(await page.locator("#update-move").isDisabled(), true);
      await page.evaluate(() => window.__releaseMove());
      await page.waitForFunction(() => !document.querySelector("#update-move").disabled);
      assert.notEqual(await page.locator("#update-banner-copy").textContent(), "Moving Cotal to Applications…", "cleared when the move ends");
    } },
  // A refused or failed Move from the banner is said on the main screen, and the button can be chosen again.
  ...[["refused", "MOVE_NOT_PERMITTED: This account can't add apps to Applications. Ask an administrator to install Cotal."], ["failed", "Cotal could not be copied to Applications. Try again."]].map(([kind, message]) => ({
    name: `banner-move-${kind}`,
    state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, moveError: message, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    act: async page => { await page.locator("#update-banner").getByRole("button", { name: "Move to Applications" }).click(); },
    expect: async page => {
      await page.locator("#notice:visible").waitFor();
      assert.match(await page.locator("#notice").textContent(), kind === "refused" ? /administrator/ : /could not be copied/);
      assert.equal(await page.locator("#notice").evaluate(node => node.classList.contains("error")), true);
      await page.waitForFunction(() => !document.querySelector("#update-move").disabled);
      assert.notEqual(await page.locator("#update-banner-copy").textContent(), "Moving Cotal to Applications…");
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), [], "a move never applies an update");
    },
  })),
  // The common refusal: the updater answers with its state and a reason instead of throwing.
  { name: "banner-restart-refused-view", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "ready", version: "0.161.0" },
      applyResult: { phase: "ready", version: "0.161.0", reason: "An app operation is still running. Finish it, then choose Restart to update." } },
    act: async page => { await page.locator("#update-banner").getByRole("button", { name: "Restart to update" }).click(); },
    expect: async page => {
      await page.locator("#notice:visible").waitFor();
      assert.equal(await page.locator("#notice").textContent(), "An app operation is still running. Finish it, then choose Restart to update.");
      await page.waitForFunction(() => !document.querySelector("#update-restart").disabled);
      assert.equal(await page.locator("#update-restart").isVisible(), true, "it can be chosen again");
    } },
  // While the newest release is still being prepared, the banner says what Settings says and offers the
  // same installer download, so the two screens never disagree.
  ...["darwin", "win32"].map(platform => ({
    name: `banner-preparing-${platform}`,
    state: { installed: true, signedIn: true, connected: true, platform, arch: platform === "win32" ? "x64" : "arm64", update,
      appUpdate: { phase: "preparing", version: "0.161.0" },
      releaseAssets: ["Cotal_0.161.0_aarch64.dmg", "Cotal_0.161.0_x64-setup.exe"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), "The newest release is still being prepared.");
      await page.waitForFunction(() => document.querySelector("#update-download").textContent === "Download update");
      assert.equal(await page.locator("#update-download").isVisible(), true, "the installer step Settings offers");
      assert.equal(await page.locator("#update-restart").isVisible(), false);
      await page.click("#view-settings");
      assert.equal(await page.locator("#settings-update-summary").textContent(), "The newest release is still being prepared.");
      assert.equal(await page.locator("#settings-download-row").isVisible(), true);
      await page.click("#view-connection");
      await page.click("#update-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls.at(-1)), `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${platform === "win32" ? "Cotal_0.161.0_x64-setup.exe" : "Cotal_0.161.0_aarch64.dmg"}`);
    },
  })),
  // A temporary Mac copy's banner says why a move is needed, as Settings does, not only "available".
  { name: "banner-move-says-why", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), "Cotal 0.161.0 is available. Move Cotal to Applications to update it.");
    } },
  // A move only an administrator or Finder can finish leaves no button, but the banner keeps saying why,
  // never a bare "available" line.
  ...[["MOVE_NOT_PERMITTED", "Ask an administrator to install Cotal in Applications, then open it from there."], ["MOVE_OPEN_FAILED", "Cotal is in Applications but could not be opened from here. Open it from Applications in Finder."]].map(([code, reason]) => ({
    name: `banner-move-no-step-keeps-reason-${code.toLowerCase().replaceAll("_", "-")}`,
    state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, moveError: `${code}: native sentence`, appUpdate: { phase: "available", version: "0.161.0", moveRequired: true } },
    act: async page => { await page.locator("#update-banner").getByRole("button", { name: "Move to Applications" }).click(); },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), `Cotal 0.161.0 is available. ${reason}`);
      assert.deepEqual(await page.locator("#update-banner button:visible").allTextContents(), ["Later"], "no action that cannot work; Later still closes the banner");
    },
  })),
  // A failed update's reason on the main screen ends with the step that retries it.
  { name: "banner-restart-failed-says-retry", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "ready", version: "0.161.0" },
      applyResult: { phase: "failed", version: "0.161.0", reason: "The update file could not be verified" } },
    act: async page => { await page.locator("#update-banner").getByRole("button", { name: "Restart to update" }).click(); },
    expect: async page => {
      await page.locator("#notice:visible").waitFor();
      assert.equal(await page.locator("#notice").textContent(), "Desktop update failed: The update file could not be verified. Choose Try again.");
      await page.waitForFunction(() => !document.querySelector("#update-restart").disabled);
      assert.equal(await page.locator("#update-restart").isVisible(), true, "the step the sentence names is there");
    } },
  // With Settings open the refusal is shown there, not as a second notice behind it.
  { name: "settings-restart-refused-no-banner-notice", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "ready", version: "0.161.0" },
      applyResult: { phase: "ready", version: "0.161.0", reason: "An app operation is still running. Finish it, then choose Restart to update." } },
    act: async page => { await page.click("#view-settings"); await page.click("#restart-update"); },
    expect: async page => {
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1 && !document.querySelector("#restart-update").disabled);
      assert.match(await page.locator("#settings-update-summary").textContent(), /An app operation is still running/);
      assert.equal(await page.locator("#notice").isVisible(), false, "no main-screen notice from Settings");
    } },
  // Two quick presses of the banner's Restart to update make one update, never two.
  { name: "banner-restart-double-press", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, update, appUpdate: { phase: "ready", version: "0.161.0" } },
    act: async page => { await page.locator("#update-restart").evaluate(button => { button.click(); button.click(); }); },
    expect: async page => {
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length >= 1);
      await page.waitForTimeout(300);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true }]);
    } },
  // While the verified download is still arriving there is nothing to choose yet, and no installer either.
  ...["darwin", "win32"].map(platform => ({ name: platform === "darwin" ? "banner-downloading-no-installer" : "banner-downloading-no-installer-win32", state: { installed: true, signedIn: true, connected: true, platform, arch: platform === "win32" ? "x64" : "arm64", update, appUpdate: { phase: "downloading", version: "0.161.0", downloaded: 25, total: 100 } },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      assert.equal(await page.locator("#update-banner-copy").textContent(), "Cotal 0.161.0 is downloading.");
      assert.equal(await page.locator("#update-download").isVisible(), false);
      assert.equal(await page.locator("#update-restart").isVisible(), false);
      assert.equal(await page.locator("#update-move").isVisible(), false);
    } })),
  // A Mac or Windows build without the built-in updater still offers its installer.
  ...["darwin", "win32"].map(platform => ({
    name: `banner-installer-only-${platform}`,
    state: { installed: true, signedIn: true, connected: true, platform, arch: platform === "win32" ? "x64" : "arm64", update,
      releaseAssets: ["Cotal_0.161.0_aarch64.dmg", "Cotal_0.161.0_x64-setup.exe"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    expect: async page => {
      await page.locator("#update-banner:visible").waitFor();
      await page.waitForFunction(() => document.querySelector("#update-download").textContent === "Download update");
      assert.equal(await page.locator("#update-restart").isVisible(), false);
      assert.equal(await page.locator("#update-move").isVisible(), false);
      await page.click("#update-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls.at(-1)), `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${platform === "win32" ? "Cotal_0.161.0_x64-setup.exe" : "Cotal_0.161.0_aarch64.dmg"}`);
    },
  })),
  ...[["darwin", "arm64", "Cotal_0.161.0_aarch64.dmg"], ["win32", "x64", "Cotal_0.161.0_x64-setup.exe"]].map(([platform, arch, file]) => ({
    name: `installer-only-feed-without-service-version-${platform}`,
    state: { installed: true, signedIn: true, connected: true, platform, arch, update: { channel: "desktop", automatic: false, lastResult: "update the desktop app with its signed platform installer", current: "0.156.0", notify: true },
      feedVersion: "0.161.0", releaseAssets: [{ name: file, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${file}` }] },
    expect: async page => {
      const state = () => page.evaluate(() => window.__renderState);
      assert.equal((await state()).trayUpdate, "0.161.0", "the app announces the release without a version from the service");
      assert.equal(await page.locator("#update-banner").isVisible(), true);
      await page.getByRole("button", { name: "Download update" }).click();
      assert.deepEqual((await state()).openedUrls, [`https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${file}`]);
      assert.deepEqual((await state()).appApplies ?? [], [], "installer-only builds never try native installation");
      await page.evaluate(() => { window.__renderState.update.notify = false; window.__pushStatus(); });
      await page.locator("#update-banner").waitFor({ state: "hidden" });
      assert.equal((await state()).trayUpdate, null, "a shared notification preference change clears the tray notice");
    },
  })),
  { name: "installer-only-feed-service-stopped", state: { installed: true, explicitStop: true, serviceStopped: true, feedVersion: "0.161.0" },
    act: async page => {
      await page.locator("#update-banner:visible").waitFor();
      await page.click("#view-settings"); await page.click("#check-updates");
    },
    expect: async page => {
      await page.getByRole("button", { name: "Download update" }).click();
      const state = () => page.evaluate(() => window.__renderState);
      assert.deepEqual((await state()).openedUrls, ["https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/Cotal_0.161.0_aarch64.dmg"]);
      assert.equal((await state()).releaseChecks, 2);
      await page.uncheck("#update-preference");
      await page.waitForFunction(() => window.__renderState.update?.notify === false && !document.querySelector("#update-preference").disabled);
      await page.click("#view-connection");
      assert.equal(await page.locator("#update-banner").isVisible(), false);
    },
  },
  { name: "installer-only-release-assets-unavailable", state: { installed: true, signedIn: true, connected: true, feedVersion: "0.161.0", releaseError: true },
    expect: async page => {
      await page.getByRole("button", { name: "Open release page" }).click();
      assert.deepEqual(await page.evaluate(() => window.__renderState.openedUrls), ["https://github.com/Cotal-AI/Cotal/releases/tag/v0.161.0"]);
    },
  },

  ...["available", "current", "failed", "notify-off", "pending", "native-error", "policy-error"].map(mode => ({
    name: `installer-only-${mode}`,
    state: { installed: true, signedIn: true, connected: true, nativeCheckPending: mode === "pending", nativeCheckError: mode === "native-error", policyError: mode === "policy-error", feedFailure: mode === "failed" ? "The release feed answered with an error. Check again later." : undefined,
      update: { ...update, ...(mode === "current" ? { latest: "0.156.0" } : {}), ...(mode === "failed" ? { latest: undefined, lastResult: "check failed" } : {}), notify: mode !== "notify-off" } },
    act: page => page.click("#view-settings"),
    expect: async page => {
      assert.equal(await page.locator("#update-preference-label").textContent(), "Notify me about updates");
      assert.equal(await page.locator("#update-preference").isChecked(), mode !== "notify-off");
      assert.equal(await page.locator("#update-preference").isEnabled(), true);
      assert.equal(await page.locator("#settings-update-summary").textContent(), mode === "current" ? "You are up to date." : mode === "failed" ? "The update check failed." : "Version 0.161.0 is available.");
      if (!["pending", "native-error", "policy-error"].includes(mode)) assert.match(await page.locator("#update-policy").textContent(), /This build updates through the installer/);
      if (mode === "notify-off") {
        await page.check("#update-preference");
        await page.waitForFunction(() => window.__renderState.update.notify === true);
        assert.equal(await page.evaluate(() => window.__renderState.autoUpdates), undefined, "notify does not write shared auto");
      }
      await page.click("#view-connection");
      assert.equal(await page.locator("#update-banner").isVisible(), !["current", "failed"].includes(mode));
    },
  })),
  ...["on", "off", "unreadable", "checked"].map(mode => ({
    name: `app-current-time-${mode}`,
    state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: mode !== "off", policyError: mode === "unreadable",
      appUpdate: { phase: "current", ...(mode === "checked" ? { checkedAt: Date.now() } : {}) },
      appUpdateAfterCheck: { phase: "current", checkedAt: Date.now() } },
    act: page => page.click("#view-settings"),
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      const last = page.locator("#settings-last-check");
      const check = page.locator("#check-updates");
      const manual = () => page.evaluate(() => (window.__renderState.appChecks ?? []).filter(c => c.manual).length);
      await page.locator('#settings-update-summary[data-update-state="current"]').waitFor();
      if (mode === "checked") {
        assert.equal(await summary.innerText(), "You are up to date.");
        assert.match(await last.innerText(), /^Last checked /);
        return;
      }
      await page.click("#view-connection");
      await page.click("#view-settings");
      assert.equal(await manual(), 0);
      assert.equal(await last.innerText(), "Not checked yet");
      assert.equal(await check.innerText(), mode === "unreadable" ? "Check again" : "Check now");
      if (mode === "off") assert.match(await summary.innerText(), /Automatic updates are off\./);
      if (mode === "unreadable") assert.match(await summary.innerText(), /Could not read the automatic update preference\./);
      assert.doesNotMatch(await page.locator('section[aria-labelledby="updates-heading"]').innerText(), /You are up to date/i);
      assert.match(await summary.innerText(), /Latest version unknown\./);
      if (mode === "unreadable") return;
      await check.click();
      await page.waitForFunction(() => document.querySelector("#settings-last-check").textContent.startsWith("Last checked "));
      assert.equal(await manual(), 1);
      assert.match(await summary.innerText(), /You are up to date\./);
    },
  })),
  ...["current", "failed"].map(phase => ({
    name: `app-manual-check-${phase}`,
    state: { installed: true, signedIn: true, connected: true, autoUpdates: false, appUpdate: { phase, checkedAt: Date.now(), reason: "Network unavailable" }, update },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => { assert.deepEqual(await page.evaluate(() => window.__renderState.appChecks), [{ manual: false }, { manual: true }]); },
  })),

  // The Linux app reads the installer release feed even while the background service is stopped.
  ...[["deb", "Cotal_0.161.0_amd64.deb"], ["rpm", "Cotal-0.161.0-1.x86_64.rpm"]].map(([linuxPackage, file]) => ({
    name: `linux-check-now-service-stopped-${linuxPackage}`,
    state: { installed: true, signedIn: true, connected: true, serviceStopped: true, explicitStop: true, platform: "linux", arch: "x64", update: undefined,
      feedVersion: "0.161.0", linuxPackage, releaseAssets: ["Cotal_0.161.0_amd64.deb", "Cotal-0.161.0-1.x86_64.rpm"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      const read = id => page.locator(id).textContent();
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      assert.match(await read("#settings-last-check"), /^Last checked /);
      assert.equal(await read("#settings-message"), "");
      await page.waitForFunction(() => document.querySelector("#settings-download").textContent === "Download update");
      assert.equal(await page.locator("#settings-download-row").isVisible(), true);
      assert.equal(await page.locator("#settings-download-copy").isVisible(), false, "a known format needs no reason beside the button");
      const state = await page.evaluate(() => window.__renderState);
      assert.equal(state.releaseChecks, 1);
      assert.equal((state.appChecks ?? []).some(check => check.manual), false, "Linux has no built-in updater to ask");
      // The stopped service is said in plain words in Settings, with the one button that starts it.
      assert.equal(await read("#settings-service-copy"), "The background service is stopped.");
      assert.equal(await read("#settings-service-fix"), "Start service");
      assert.doesNotMatch(await page.locator("#settings-panel").innerText(), /daemon/i);
      await page.click("#settings-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await read("#settings-last-check"), "Opening the installer download in your browser.");
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls?.at(-1)), `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${file}`);
      await page.click("#settings-service-fix");
      await page.waitForFunction(() => window.__renderState.powerRequests?.some(body => body.op === "start"));
      assert.equal(await page.locator("#connection-view").isVisible(), true, "the start runs where its progress is shown");
    },
  })),
  { name: "linux-check-now-feed-unreachable", state: { installed: true, signedIn: true, connected: true, serviceStopped: true, platform: "linux", arch: "x64", update: undefined,
      feedFailure: "Cotal could not reach the release feed. Check this computer's internet connection, then check again." },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      const read = id => page.locator(id).textContent();
      // The failure sits in the Updates row next to Check now, and the last-check line moves off "Not checked yet".
      assert.equal(await read("#settings-update-summary"), "The update check failed.");
      assert.equal(await read("#settings-last-check"), "Cotal could not reach the release feed. Check this computer's internet connection, then check again.");
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
    } },
  // The bridge itself can't answer: still a failed check in the Updates row, never only at the bottom of the page.
  { name: "linux-check-now-bridge-fails", state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", update: undefined,
      latestBridgeError: "The operation could not be completed, and no success is assumed. Settings shows the background service log." },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
      const read = id => page.locator(id).textContent();
      assert.equal(await read("#settings-update-summary"), "The update check failed.");
      assert.equal(await read("#settings-last-check"), "Cotal could not check for updates. The operation could not be completed, and no success is assumed. Settings shows the background service log.");
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
    } },
  // A service the system stopped (not you) is NOT_RUNNING: Settings says so and its one button starts it.
  { name: "linux-settings-service-not-running", state: { installed: true, signedIn: true, connected: true, serviceStopped: true, platform: "linux", arch: "x64", update: undefined },
    act: async page => { await page.click("#view-settings"); },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#settings-service-row").hidden);
      const read = id => page.locator(id).textContent();
      const copy = await read("#settings-service-copy");
      assert.equal(copy, "The background service is not running, so agents can't run on this computer.");
      assert.equal(await read("#settings-service-fix"), await read("#recover"), "the same one button the main window offers");
      assert.doesNotMatch(await page.locator("#settings-panel").innerText(), /daemon/i);
      await page.click("#settings-service-fix");
      await page.waitForFunction(() => (window.__renderState.powerRequests ?? []).length > 0 || (window.__renderState.installRequests ?? 0) > 0);
      assert.equal(await page.locator("#connection-view").isVisible(), true);
    } },
  // Linux with the service running, before any Check now: the banner, its Download target and the Settings row
  // all come from the service's result, and Download names this copy's own package from the first render.
  ...[["deb", "Cotal_0.161.0_amd64.deb"], ["rpm", "Cotal-0.161.0-1.x86_64.rpm"]].map(([linuxPackage, file]) => ({
    name: `linux-service-running-${linuxPackage}`,
    state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", update, linuxPackage,
      releaseAssets: ["Cotal_0.161.0_amd64.deb", "Cotal-0.161.0-1.x86_64.rpm"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    expect: async page => {
      const read = id => page.locator(id).textContent();
      assert.equal(await read("#update-banner-copy"), "Cotal 0.161.0 is available.");
      await page.waitForFunction(() => document.querySelector("#update-download").textContent === "Download update");
      await page.click("#update-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls.at(-1)), `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${file}`);
      await page.click("#view-settings");
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      assert.equal(await read("#settings-last-check"), "Opening the installer download in your browser.");
      assert.equal(await page.evaluate(() => window.__renderState.releaseChecks ?? 0), 0, "nothing is read until Check now");
    },
  })),
  // With the service running, the newer of the two checks wins: the app's own feed read from Check now, or the
  // service's own check. A later service result replaces an earlier Check now, and a failed Check now does not
  // hide a version the service has already found.
  { name: "linux-service-newer-after-check-now", state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", linuxPackage: "deb",
      update: { ...update, lastCheck: new Date(Date.now() - 3_600_000).toISOString() }, feedVersion: "0.161.0",
      releaseAssets: ["0.161.0", "0.162.0"].map(v => ({ name: `Cotal_${v}_amd64.deb`, url: `https://github.com/Cotal-AI/Cotal/releases/download/v${v}/Cotal_${v}_amd64.deb` })) },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      const read = id => page.locator(id).textContent();
      await page.waitForFunction(() => window.__renderState.releaseChecks === 1 && !document.querySelector("#check-updates").disabled);
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      // The service's next check, an hour after the feed read, finds 0.162.0.
      await page.evaluate(() => {
        const state = window.__renderState;
        state.update = { ...state.update, latest: "0.162.0", lastCheck: new Date(Date.now() + 3_600_000).toISOString() };
        state.releaseAssets = state.releaseAssets.filter(asset => asset.name.includes("0.162.0"));
        window.__pushStatus();
      });
      await page.waitForFunction(() => document.querySelector("#settings-update-summary").textContent === "Version 0.162.0 is available.");
      assert.match(await read("#settings-last-check"), /^Last checked /);
      await page.waitForFunction(() => document.querySelector("#settings-download").textContent === "Download update");
      await page.click("#settings-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls.at(-1)), "https://github.com/Cotal-AI/Cotal/releases/download/v0.162.0/Cotal_0.162.0_amd64.deb");
      await page.click("#view-connection");
      assert.equal(await read("#update-banner-copy"), "Cotal 0.162.0 is available.");
      assert.equal(await page.evaluate(() => window.__renderState.trayUpdate), "0.162.0");
    } },
  { name: "linux-check-now-fails-keeps-service-version", state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", linuxPackage: "deb", update,
      feedFailure: "Cotal could not reach the release feed. Check this computer's internet connection, then check again.",
      releaseAssets: [{ name: "Cotal_0.161.0_amd64.deb", url: "https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/Cotal_0.161.0_amd64.deb" }] },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      const read = id => page.locator(id).textContent();
      await page.waitForFunction(() => window.__renderState.releaseChecks === 1 && !document.querySelector("#check-updates").disabled);
      // The failure is said beside Check now, and the version the service already found stays offered.
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      assert.equal(await read("#settings-last-check"), "Cotal could not reach the release feed. Check this computer's internet connection, then check again.");
      await page.waitForFunction(() => document.querySelector("#settings-download").textContent === "Download update");
      assert.equal(await page.locator("#settings-download-row").isVisible(), true);
      await page.click("#view-connection");
      assert.equal(await read("#update-banner-copy"), "Cotal 0.161.0 is available.");
      assert.equal(await page.evaluate(() => window.__renderState.trayUpdate), "0.161.0");
    } },
  // A Check now newer than the service's last check still wins over it, including when the feed is behind.
  { name: "linux-check-now-newer-than-service", state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", linuxPackage: "deb",
      update: { ...update, lastCheck: new Date(Date.now() - 3_600_000).toISOString() }, feedVersion: "0.156.0" },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      await page.waitForFunction(() => window.__renderState.releaseChecks === 1 && !document.querySelector("#check-updates").disabled);
      assert.equal(await page.locator("#settings-update-summary").textContent(), "You are up to date.");
      await page.evaluate(() => window.__pushStatus());
      await page.waitForTimeout(300);
      assert.equal(await page.locator("#settings-update-summary").textContent(), "You are up to date.", "an older service check does not come back");
      assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      await page.evaluate(() => { window.__renderState.feedFailure = "The release feed answered with an error. Check again later."; });
      await page.click("#check-updates");
      await page.waitForFunction(() => window.__renderState.releaseChecks === 2 && !document.querySelector("#check-updates").disabled);
      assert.equal(await page.locator("#settings-update-summary").textContent(), "Version 0.161.0 is available.", "a failed check leaves the version reported by the service visible");
    } },
  { name: "linux-service-running-settings", state: { installed: true, signedIn: true, connected: true, platform: "linux", arch: "x64", update, linuxPackage: "deb" },
    act: page => page.click("#view-settings"),
    expect: async page => {
      const read = id => page.locator(id).textContent();
      // The service's result and its last check, not "Not checked yet".
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      assert.match(await read("#settings-last-check"), /^Last checked /);
      assert.notEqual(await read("#settings-last-check"), "Not checked yet");
    } },
  // A copy whose package carries no format marker (an AppImage, a build folder) is never offered a guessed file.
  { name: "linux-check-now-format-unknown", state: { installed: true, signedIn: true, connected: true, serviceStopped: true, platform: "linux", arch: "x64", update: undefined,
      feedVersion: "0.161.0", releaseAssets: ["Cotal_0.161.0_amd64.deb", "Cotal-0.161.0-1.x86_64.rpm"].map(name => ({ name, url: `https://github.com/Cotal-AI/Cotal/releases/download/v0.161.0/${name}` })) },
    act: async page => { await page.click("#view-settings"); await page.click("#check-updates"); },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#check-updates").disabled && document.querySelector("#settings-download").textContent !== "Checking release…");
      const read = id => page.locator(id).textContent();
      assert.equal(await read("#settings-update-summary"), "Version 0.161.0 is available.");
      assert.equal(await read("#settings-download"), "Open release page");
      assert.equal(await read("#settings-download-copy"), "Cotal couldn't tell how it was installed, so the release page lists every download.");
      assert.equal(await page.locator("#settings-download-copy").isVisible(), true, "the reason is shown, not only in the DOM");
      await page.click("#settings-download");
      await page.waitForFunction(() => window.__renderState.browserOpens === 1);
      assert.equal(await page.evaluate(() => window.__renderState.openedUrls.at(-1)), "https://github.com/Cotal-AI/Cotal/releases/tag/v0.161.0");
      assert.equal(await read("#settings-last-check"), "Cotal couldn't tell how it was installed, so it opened the release page. Choose the .deb or .rpm there.");
    } },
  { name: "app-updater-lost-preference", state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: "unknown",
      appUpdate: { phase: "current", checkedAt: Date.now() } },
    act: page => page.getByRole("tab", { name: "Settings" }).click(),
    expect: async page => {
      const turnOn = page.getByRole("button", { name: "Turn on automatic updates", exact: true });
      await turnOn.waitFor();
      assert.equal(await page.locator("#update-policy").innerText(), "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself.");
      assert.equal(await page.locator("#settings-update-summary").innerText(), "You are up to date.");
      assert.equal(await page.locator("#check-updates").innerText(), "Check now");
      assert.equal(await page.locator("#update-preference-switch").isVisible(), false);
      assert.equal(await page.evaluate(() => window.__renderState.policyWrites ?? 0), 0);
    } },
  { name: "app-updater-lost-preference-turned-on", state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: "unknown",
      appUpdate: { phase: "current", checkedAt: Date.now() } },
    act: async page => {
      await page.getByRole("tab", { name: "Settings" }).click();
      const turnOn = page.getByRole("button", { name: "Turn on automatic updates", exact: true });
      await turnOn.focus();
      await page.keyboard.press("Enter");
      await turnOn.waitFor({ state: "hidden" });
    },
    expect: async page => {
      assert.equal(await page.evaluate(() => window.__renderState.policyWrites), 1, "one press saves one choice");
      assert.equal(await page.evaluate(() => window.__renderState.autoUpdates), true);
      assert.equal(await page.locator("#update-preference-switch").isVisible(), true);
      assert.equal(await page.locator("#update-preference").isChecked(), true);
      assert.equal(await page.evaluate(() => document.activeElement?.id), "update-preference", "keyboard focus moves to the switch that replaced the button");
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
    } },
  { name: "app-updater-unreadable-preference", state: { installed: true, signedIn: true, connected: true, policyError: true,
      appUpdate: { phase: "available", version: "0.161.0" } },
    act: page => page.getByRole("tab", { name: "Settings" }).click(),
    expect: async page => {
      const summary = page.locator("#settings-update-summary");
      const retry = page.getByRole("button", { name: "Check again", exact: true });
      await retry.waitFor();
      assert.match(await summary.textContent(), /Version 0\.161\.0 is available.*Could not read the automatic update preference/);
      assert.doesNotMatch(await summary.textContent(), /Automatic updates are off/);
      assert.equal(await page.locator("#update-preference-switch").isVisible(), false);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
      await page.getByRole("button", { name: "Download update" }).click();
      assert.equal(await page.evaluate(() => window.__renderState.appDownloads), 1);
      await page.evaluate(() => { window.__renderState.policyError = false; });
      await retry.click();
      await page.getByRole("button", { name: "Check now", exact: true }).waitFor();
      assert.doesNotMatch(await summary.textContent(), /Could not read/);
      assert.equal(await page.locator("#update-preference").isChecked(), true);
      assert.equal(await page.evaluate(() => window.__renderState.appChecks.at(-1).manual), true);
    } },

  // A real code-25 receipt, as the app reads it after Windows setup stopped partway: the handover stays
  // open, so the service reports SETUP_INTERRUPTED, and the updater still offers the same signed version.
  ...[
    [21, "Close programs using this installation before retrying: node.exe (5724). No files were replaced."],
    [24, "Programs from this installation were still running when setup was ready to replace its files: node.exe (5724). No files were replaced. The previous version is still installed and its background service is running again."],
    [25, "Setup could not replace a file and stopped partway. Run the installer again to finish."],
  ].map(([code, reason]) => ({ name: `settings-update-refusal-${code}`, state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update, recordApplyVersion: true,
    ...(code === 25 ? { finishedStoppedUpdate: "0.161.0", statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } } : {}),
    appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: `Setup code ${code}: ${reason}` }, appUpdate: { phase: "available", version: "0.161.0" } },
    act: async page => {
      const button = code === 25 ? "Install again" : "Try again";
      const homeAction = page.locator(code === 25 ? "#recover" : "#applied-update-retry");
      assert.equal(await homeAction.isVisible(), true);
      assert.equal(await homeAction.textContent(), button);
      await page.click("#view-settings");
    }, expect: async page => {
      const button = code === 25 ? "Install again" : "Try again";
      const summary = await page.locator("#applied-update").textContent();
      assert.ok(summary.includes(button));
      assert.equal(await page.locator("#settings-update-summary").textContent(), summary);
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), button);
      const row = page.locator(".settings-row", { has: page.locator("#settings-update-summary") });
      assert.doesNotMatch(await row.innerText(), /Version .* is available|Download update/);
      if (code === 25) assert.doesNotMatch(await row.innerText(), /Could not read the automatic update preference\./);
      assert.equal(await page.locator("#release-notes").isVisible(), true, "the native app version is known even if setup interrupted the bridge");
    } })),
  { name: "settings-version-while-setup-interrupted", state: { platform: "win32", nativeAppVersion: "0.164.7",
    statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } },
  act: async page => { await page.click("#view-settings"); }, expect: async page => {
    assert.equal(await page.locator("#settings-versions").textContent(), "App 0.164.7 · Service Unavailable");
    assert.equal(await page.locator("#release-notes").isVisible(), true);
  } },
  { name: "update-stopped-partway",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      const main = await page.locator("main").innerText();
      assert.match(main, /Cotal 0\.161\.0 stopped partway through installing, so its background service is off\. Install again finishes the update\./);
      // One visible action: no installer link beside it, and the receipt's own wording never shows.
      assert.equal(await page.locator("#recovery-panel a").count(), 0, "no separate installer link");
      assert.equal(main.split("stopped partway through installing").length, 2, "the sentence shows once");
      assert.doesNotMatch(main, /Setup code|Download installer/i);
      assert.equal(await page.locator("#recover").isVisible(), true);
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true, version: "0.161.0" }]);
      assert.equal(await page.evaluate(() => (window.__renderState.openedUrls ?? []).length), 0);
    } },
  // Right after launch the updater holds nothing yet: Install again checks once, then applies what it found.
  { name: "update-stopped-partway-not-checked",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "idle" }, appUpdateAfterCheck: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      const before = await page.evaluate(() => (window.__renderState.appChecks ?? []).length);
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      assert.equal(await page.evaluate(() => (window.__renderState.appChecks ?? []).length), before + 1);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true, version: "0.161.0" }]);
      assert.equal(await page.evaluate(() => (window.__renderState.openedUrls ?? []).length), 0);
    } },
  // A newer verified version is out: Install again applies that one.
  { name: "settings-update-stopped-partway-not-checked",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "idle" }, appUpdateAfterCheck: { phase: "available", version: "0.161.0" } },
    act: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      assert.equal(await page.locator("#recover").isVisible(), true);
      await page.click("#view-settings");
    }, expect: async page => {
      assert.match(await page.locator("#settings-update-summary").textContent(), /Install again/);
      assert.equal(await page.locator("#restart-update").textContent(), "Install again");
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#settings-last-check").isVisible(), false);
      assert.equal(await page.locator("#release-notes").isVisible(), true, "the app knows its own version while setup is interrupted");
    } },
  { name: "settings-update-stopped-partway-check-failed",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "failed", version: "0.161.0", reason: "The update check failed." } },
    act: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      await page.click("#view-settings");
    }, expect: async page => {
      assert.equal(await page.locator("#restart-update").isVisible(), true);
      assert.equal(await page.locator("#restart-update").textContent(), "Install again");
      assert.match(await page.locator("#settings-update-summary").textContent(), /Install again/);
      assert.equal(await page.locator("#release-notes").isVisible(), true, "the app knows its own version while setup is interrupted");
    } },
  { name: "update-stopped-partway-newer",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "available", version: "0.162.0" } },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true, version: "0.162.0" }]);
    } },
  // While Install again runs, the card shows the updater's progress, as the updater reports it, with the
  // same button disabled; never a different button.
  { name: "update-stopped-partway-downloading",
    state: { finishedStoppedUpdate: "0.161.0", installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "available", version: "0.161.0" }, applyHold: true },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Install again");
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      await page.evaluate(() => window.__emitTauri("desktop-update", { phase: "downloading", version: "0.161.0", downloaded: 40, total: 100 }));
      await page.waitForFunction(() => /Downloading Cotal 0\.161\.0 \(40%\)/.test(document.querySelector("main")?.innerText ?? ""));
      assert.equal(await page.locator("#recover").textContent(), "Install again");
      assert.equal(await page.locator("#recover").isDisabled(), true);
      assert.equal(await page.locator("#recovery-panel a").count(), 0, "no separate installer link");
      await page.evaluate(() => window.__releaseApply?.());
    } },
  // The check finds nothing for this build (the stopped release was withdrawn): no in-app path is left,
  // so after one check the card names the cause and offers the installer, never a repeat of the empty check.
  { name: "update-stopped-partway-withdrawn",
    state: { recordApplyVersion: true, installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "idle" }, appUpdateAfterCheck: { phase: "current", checkedAt: Date.now() } },
    expect: async page => {
      // The app opens on a stopped update and finishes it by itself once: here its check finds nothing.
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Download installer");
      assert.equal(await page.evaluate(() => window.__renderState.appChecks.filter(row => row.manual).length), 1);
      const main = await page.locator("main").innerText();
      assert.match(main, /Cotal 0\.161\.0 is no longer offered as an update\./);
      assert.doesNotMatch(main, /Install again/);
      assert.equal(await page.evaluate(() => (window.__renderState.appApplies ?? []).length), 0);
      await page.click("#recover");
      await page.waitForFunction(() => (window.__renderState.openedUrls ?? []).length === 1);
    } },
  // Code 25 leaves the service off, so the app that opens on it finishes the update by itself once: one
  // check, one apply, the card showing its progress, with no click. A later launch waits for the button.
  { name: "update-stopped-partway-finishes",
    state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Cotal opens so you can finish the update." },
      appUpdate: { phase: "idle" }, appUpdateAfterCheck: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1, undefined, { timeout: 30_000 }).catch(async error => {
        throw new Error(`${error.message}; checks=${JSON.stringify(await page.evaluate(() => window.__renderState.appChecks))} recover=${await page.locator("#recover").textContent()} notice=${await page.locator("#notice").textContent()} stored=${await page.evaluate(() => localStorage.getItem("finished-stopped-update"))}`);
      });
      assert.equal(await page.evaluate(() => (window.__renderState.openedUrls ?? []).length), 0);
    } },
  // A build whose updater is not configured has no in-app path, so the card keeps the installer download.
  { name: "update-stopped-partway-unconfigured",
    state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      recordApplyVersion: true, statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." },
      appUpdate: { phase: "unconfigured" } },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#recover")?.textContent === "Download installer");
      assert.equal(await page.locator("#recover").isVisible(), true);
    } },
  // A Cotal command still running from the installation (code 24): the row names it, and its one Try again
  // sits beside it on the main pane, the same action as the Settings and banner buttons.
  { name: "update-still-closing",
    state: { recordApplyVersion: true, installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 24: Programs from this installation were still running when setup was ready to replace its files: node.exe (5724). No files were replaced. The previous version is still installed and its background service is running again." },
      appUpdate: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#applied-update")?.hidden);
      assert.equal(await page.locator("#applied-update").textContent(), "Cotal 0.161.0 wasn't installed because a Cotal command or program is still running from this installation. Nothing changed. Close it, then choose Try again.");
      assert.equal(await page.locator("#applied-update-retry").isVisible(), true);
      assert.equal(await page.locator("#applied-update-retry").textContent(), "Try again");
      // The banner's own button offers the same action under the same name.
      assert.equal(await page.locator("#update-restart").textContent(), "Try again");
      assert.equal(await page.locator("#restart-update").textContent(), "Try again");
      await page.click("#applied-update-retry");
      await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length === 1);
      assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true, version: "0.161.0" }]);
    } },
  // Try again while that program still runs: setup refuses with its own close-programs code. The row stays
  // the same sentence, with no process id, and the same button.
  { name: "update-still-closing-again",
    state: { recordApplyVersion: true, installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 21: Close programs using this installation before retrying: node.exe (5724). No files were replaced." },
      appUpdate: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#applied-update")?.hidden);
      const row = await page.locator("#applied-update").textContent();
      assert.match(row, /a Cotal command or program is still running from this installation\. Nothing changed\. Close it, then choose Try again\./);
      assert.doesNotMatch(row, /node\.exe|\(\d+\)|Setup code/);
      assert.equal(await page.locator("#applied-update-retry").isVisible(), true);
    } },
  // The same refusal when prepare could not confirm it put the previous service back: the row must not
  // claim that nothing changed.
  { name: "update-still-closing-unconfirmed",
    state: { recordApplyVersion: true, installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 21: Close programs using this installation before retrying: node.exe (5724). No files were replaced. Recovery was not confirmed: The owned task could not complete enable. Run the installer again." },
      appUpdate: { phase: "available", version: "0.161.0" } },
    expect: async page => {
      await page.waitForFunction(() => !document.querySelector("#applied-update")?.hidden);
      const row = await page.locator("#applied-update").textContent();
      assert.equal(row, "Cotal 0.161.0 wasn't installed because a Cotal command or program is still running from this installation. Close it, then choose Try again.");
      assert.doesNotMatch(row, /Nothing changed/);
    } },
  // The app opened while setup is still running (the Start menu during an update): the handover is open,
  // so every bridge request is refused, but this is an update in progress, not an interrupted one. The
  // window says so, offers no installer, and reads no update result yet.
  { name: "update-setup-running",
    state: { installed: true, signedIn: true, connected: true, platform: "win32", arch: "x64", autoUpdates: true, update,
      statusRefusal: { code: "SETUP_RUNNING", message: "Cotal is being updated. This window updates when it finishes." },
      appUpdate: { phase: "idle" } },
    expect: async page => {
      await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent === "Cotal is updating");
      const main = await page.locator("main").innerText();
      assert.match(main, /Cotal is updating/);
      assert.match(main, /Installing Cotal…/, "the step line takes the place of the sentence about agents");
      assert.doesNotMatch(main, /Your agents keep running\./);
      assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), []);
      assert.doesNotMatch(main, /Setup was interrupted|Download installer|didn't finish updating/i);
      assert.equal(await page.locator("#recovery-panel a").count(), 0, "no separate installer link");
      assert.equal(await page.evaluate(() => (window.__renderState.appApplies ?? []).length), 0);
      assert.equal(await page.evaluate(() => (window.__renderState.openedUrls ?? []).length), 0);
    } },
  { name: "windows-update-continuity-loss", state: { installed: true, signedIn: true, connected: true, platform: "win32",
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "updated-with-loss", continuity: { state: "lost", lost: [{ kind: "agent", name: "writer", space: "acme-team", now: "absent" }] } } },
    expect: async page => {
      const sentence = "Cotal 0.156.0 is installed, but writer stopped while it was installing.";
      assert.notEqual(await page.locator("#sidebar-status-word").textContent(), "Updated");
      assert.equal(await page.locator("#notice").textContent(), "");
      assert.equal(await page.locator("#applied-update").textContent(), sentence);
      assert.equal(await page.locator("#applied-update-retry").isVisible(), false);
      assert.equal(await page.locator("#recovery-panel").isVisible(), false);
    } },
  // The updater started the new service and it never answered. Settings says it in the one sentence Home shows, never in the raw setup
  // line: no "Setup code" and no command outside Details. Windows gets that setup line on the receipt.
  ...[["windows", "win32", { appUpdate: { phase: "current" }, appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", reason: "Cotal 0.156.0 is installed and service startup was requested, but readiness was not confirmed within 60 seconds. Check cotal daemon status.", continuity: { state: "unconfirmed" } } }],
    ["macos", "darwin", { appUpdate: { phase: "current" }, appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.156.0", outcome: "started-unconfirmed", code: 23 } }]].map(([system, platform, extra]) => ({ name: `settings-service-not-confirmed-${system}`, state: {
    installed: true, signedIn: true, connected: true, platform, statusRefusal: { code: "NOT_RUNNING", message: "The service did not answer." }, ...extra,
  }, act: async page => { await page.click("#view-settings"); }, expect: async page => {
    const sentence = "Cotal 0.156.0 is installed, but its background service has not answered. Repair starts it.";
    assert.equal(await page.locator("#settings-update-summary").textContent(), sentence, "Settings says what Home says");
    const settings = await page.locator("#settings-panel").innerText();
    assert.doesNotMatch(settings, /Setup code/, "no raw setup line in Settings");
    assert.doesNotMatch(settings, /cotal daemon status/, "no command in Settings");
    assert.doesNotMatch(await page.locator("#settings-update-summary").textContent(), /You are up to date/, "the update view's own message does not stand beside it");
    if (system === "windows") assert.match(await page.locator("#update-result-detail").textContent(), /cotal daemon status/, "the raw line stays available in Details");
    // The row carries its one action, the way the still-closing row carries Try again: Repair, the same Repair Home opens, and no install or retry button beside it.
    const row = page.locator(".settings-row", { has: page.locator("#settings-update-summary") });
    assert.deepEqual(await row.getByRole("button", { name: "Repair", exact: true }).allTextContents(), ["Repair"], "the Updates row shows its Repair button");
    for (const id of ["restart-update", "move-update"]) assert.equal(await page.locator(`#${id}`).isVisible(), false, `${id} is not shown beside Repair`);
    const before = await page.evaluate(() => window.__renderState.repairPlans ?? 0);
    await row.getByRole("button", { name: "Repair", exact: true }).click();
    await page.waitForFunction(count => (window.__renderState.repairPlans ?? 0) > count, before);
  } })),
  // The record shows AND an update is offered: the Updates row offers Repair only, the way Home shows only Repair and no banner. A Mac copy that must move
  // before it can update is the same: its Move to Applications button gives way too.
  ...[["windows", "win32", { appUpdate: { phase: "available", version: "0.170.0" }, appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }],
    ["macos", "darwin", { appUpdate: { phase: "available", version: "0.170.0" }, appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.156.0", outcome: "started-unconfirmed", code: 23 } }],
    ["macos-must-move", "darwin", { appUpdate: { phase: "available", version: "0.170.0", moveRequired: true }, appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.156.0", outcome: "started-unconfirmed", code: 23 } }]].map(([system, platform, extra]) => ({ name: `settings-service-not-confirmed-update-offered-${system}`, state: {
    installed: true, signedIn: true, connected: true, platform, statusRefusal: { code: "NOT_RUNNING", message: "The service did not answer." }, ...extra,
  }, act: async page => { await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Needs you"); await page.click("#view-settings"); }, expect: async page => {
    const row = page.locator(".settings-row", { has: page.locator("#settings-update-summary") });
    assert.deepEqual(await row.getByRole("button").allTextContents(), ["Repair"], "the Updates row offers Repair only");
    for (const id of ["restart-update", "move-update", "check-updates"]) assert.equal(await page.locator(`#${id}`).isVisible(), false, `${id} is not shown while the record shows`);
    // The half that already holds: Home shows only Repair and no banner.
    await page.click("#view-connection");
    assert.equal(await page.locator("#update-banner").isVisible(), false, "no banner on Home");
    assert.deepEqual(await page.locator("#recovery-panel").getByRole("button").allTextContents(), ["Repair"], "Home shows only Repair");
  } })),
  ...[false, true].map(retained => ({ name: `windows-update-gap-${retained ? "retained" : "ordinary"}`, state: { installed: true, signedIn: true, connected: true, platform: "win32", statusRefusal: { code: "NOT_RUNNING", message: "The service did not answer." },
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, ...(retained ? { continuity: { state: "pending", before: {} } } : {}) } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.equal(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.equal(await page.locator("#connection-description").textContent(), retained ? "Restarting the background service… Your agents keep running." : "Restarting the background service…");
    assert.equal(await page.locator("#recovery-panel").isVisible(), false);
  } })),
  // A real Windows setup result for a service that was started and never answered, with the service away: the updater's own fact, so Repair needed
  // with the one sentence, at once. And the same wait on a receipt that carries continuity pending, past 30 s: the slow line, never a failure.
  { name: "windows-update-code-23-service-away", state: { installed: true, signedIn: true, connected: true, platform: "win32", statusRefusal: { code: "NOT_RUNNING", message: "The service did not answer." },
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "Cotal couldn't finish updating");
    assert.equal(await page.locator("#connection-description").textContent(), "Cotal 0.156.0 is installed, but its background service has not answered. Repair starts it.");
    assert.deepEqual(await page.locator("#recovery-panel").getByRole("button").allTextContents(), ["Repair"], "one button");
    assert.equal(await page.locator("#applied-update").textContent(), "Cotal 0.156.0 is installed, but its background service has not answered. Repair starts it.", "Settings says what Home says");
  } },
  { name: "windows-update-gap-retained-past-30-seconds", state: { installed: true, signedIn: true, connected: true, platform: "win32", statusRefusal: { code: "NOT_RUNNING", message: "The service did not answer." },
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, continuity: { state: "pending", before: {} } } }, act: async page => {
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Working");
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 45_000; });
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#settings-update-summary")?.textContent === "Restarting the background service is taking longer than usual. Your agents keep running.", undefined, { timeout: 5000 });
  }, expect: async page => {
    assert.equal(await page.locator("#settings-update-summary").textContent(), "Restarting the background service is taking longer than usual. Your agents keep running.");
    await page.click("#view-connection");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working", "30 s of silence is not a failed restart");
    assert.equal(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.equal(await page.locator("#connection-description").textContent(), "Restarting the background service is taking longer than usual. Your agents keep running.");
    assert.equal(await page.locator("#recovery-panel").isVisible(), false, "no Repair");
    assert.equal(await page.locator("#recovery-panel").getByRole("button", { name: "Repair", exact: true }).count(), 0);
  } },
  ...[false, true].map(cap => ({ name: cap ? "windows-restart-bounds-wait-for-portrait" : "windows-restart-waits-for-portrait", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true, holdNextServiceRead: true,
  }, expect: async page => {
    await page.waitForFunction(() => window.__pushStatus && !document.querySelector(".app").classList.contains("loading"));
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__releaseServiceRead && window.__renderState.daemonOps.includes("update-policy"));
    const calls = () => page.evaluate(() => window.__renderState.appApplies ?? []);
    const policies = () => page.evaluate(() => window.__renderState.daemonOps.filter(op => op === "update-policy").length);
    if (cap) {
      const time = new Date();
      await page.clock.install({ time });
      await page.clock.pauseAt(new Date(time.getTime() + 1000));
    }
    const before = await policies();
    // Click through the DOM in the same clock turn as the wait begins.
    await page.locator("#restart-update").evaluate(button => button.click());
    assert.deepEqual(await calls(), [], "Restart must wait for the in-flight service portrait");
    if (cap) {
      await page.clock.runFor(29_999);
      assert.deepEqual(await calls(), [], "Restart must wait for the full thirty-second bound");
      await page.clock.runFor(1);
      await page.clock.resume();
    } else {
      await page.evaluate(() => {
        document.querySelector("#view-connection").click();
        document.querySelector("#view-settings").click();
      });
      assert.equal(await policies(), before, "a new policy read stays behind the pending Restart");
      await page.evaluate(() => window.__releaseServiceRead());
    }
    await page.waitForFunction(() => window.__releaseApply, null, { timeout: 5000 });
    await page.evaluate(() => {
      document.querySelector("#view-connection").click();
      document.querySelector("#view-settings").click();
    });
    assert.equal(await policies(), before, "a new policy read stays behind the pending Restart");
    if (cap) await page.evaluate(() => window.__releaseServiceRead());
    await page.evaluate(() => window.__releaseApply());
    await page.waitForFunction(expected => window.__renderState.daemonOps.filter(op => op === "update-policy").length === expected, before + (cap ? 1 : 2));
    assert.deepEqual(await calls(), [{ explicit: true }], "the original press invokes apply once");
  } })),
  { name: "windows-restart-does-not-hold-persons-update-preference", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true, holdNextServiceRead: true,
  }, expect: async page => {
    await page.waitForFunction(() => window.__pushStatus && !document.querySelector(".app").classList.contains("loading"));
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__releaseServiceRead && !document.querySelector("#update-preference").disabled);
    await page.click("#restart-update");
    await page.locator("#update-preference").check();
    assert.deepEqual(await page.evaluate(() => ({ auto: window.__renderState.autoUpdates, applies: window.__renderState.appApplies ?? [] })),
      { auto: true, applies: [] }, "the preference change reaches native immediately while Restart still waits");
    await page.evaluate(() => window.__releaseServiceRead());
    await page.waitForFunction(() => window.__releaseApply);
    await page.evaluate(() => window.__releaseApply());
    assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: true }]);
  } },
  { name: "windows-install-again-waits-for-portrait", state: {
    installed: true, signedIn: true, platform: "win32", autoUpdates: false, holdInterruptedPortrait: true,
    finishedStoppedUpdate: "0.161.0", statusRefusal: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." },
    appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, reason: "Setup code 25: Setup stopped partway." },
    appUpdate: { phase: "available", version: "0.161.0" }, applyHold: true,
  }, expect: async page => {
    await page.locator("#recover").waitFor();
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__releaseInterruptedPortrait);
    await page.click("#view-connection");
    await page.click("#recover");
    assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), [], "Install again must wait for the portrait");
    await page.evaluate(() => window.__releaseInterruptedPortrait());
    await page.waitForFunction(() => window.__releaseApply);
    await page.evaluate(() => window.__releaseApply());
  } },
  { name: "windows-restart-persons-apps-check-supersedes-background", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true,
    refreshService: { state: "pending", reason: "agents-running" },
    agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 1) }],
  }, expect: async page => {
    await page.click("#view-apps");
    await page.locator('[data-app="claude"]').waitFor();
    await page.click("#apps-refresh");
    await page.waitForFunction(() => document.querySelector("#apps-message").textContent.includes("running agents finish"));
    await page.click("#view-settings");
    await page.click("#restart-update");
    await page.waitForFunction(() => window.__releaseApply);
    const reads = () => page.evaluate(() => window.__renderState.appsRequests.length);
    const before = await reads();
    await page.click("#view-apps");
    assert.equal(await reads(), before, "the background read is deferred");
    const check = page.locator("#apps-refresh");
    assert.equal(await check.isEnabled(), true, "the person's Check stays available");
    await check.click();
    assert.equal(await reads(), before + 1, "the person's Check goes first");
    await page.evaluate(() => window.__releaseApply());
    await page.waitForFunction(() => !document.querySelector("#restart-update").disabled);
    assert.equal(await reads(), before + 1, "the superseded read never reaches native");
  } },
  { name: "windows-restart-persons-connection-check-keeps-its-origin", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true,
  }, expect: async page => {
    await page.waitForFunction(() => window.__closeStatusWatch && document.querySelector("#space").value);
    await page.evaluate(() => {
      window.__renderState.statusRefusal = { code: "UNREACHABLE", message: "The background service did not answer." };
      window.__closeStatusWatch({ v: 1, event: "result", ok: true, result: { closed: true } });
    });
    await page.locator("#recover").waitFor();
    await page.click("#view-settings");
    await page.click("#restart-update");
    await page.waitForFunction(() => window.__releaseApply);
    const calls = await page.evaluate(() => {
      const state = window.__renderState;
      delete state.statusRefusal;
      state.connected = false;
      state.account = undefined;
      const before = state.daemonOps.length;
      document.querySelector("#view-connection").click();
      document.querySelector("#recover").click();
      return before;
    });
    await page.waitForFunction(before => window.__renderState.daemonOps.slice(before).includes("service-status"), calls, { timeout: 5000 }).catch(() => {
      assert.fail("the person's connection check must send its scoped service-status without waiting for apply");
    });
    await page.evaluate(() => window.__releaseApply());
  } },
  { name: "windows-restart-throw-releases-background-reads-in-order", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true, applyError: "The update did not start.",
    servicePortrait: { availability: "unknown", version: null, identityKnown: false, busy: true },
  }, expect: async page => {
    await page.click("#view-settings");
    await page.click("#restart-update");
    await page.waitForFunction(() => window.__releaseApply);
    const before = await page.evaluate(() => {
      const before = window.__renderState.daemonOps.length;
      document.querySelector("#view-connection").click();
      document.querySelector("#view-settings").click();
      return before;
    });
    const reads = () => page.evaluate(before => window.__renderState.daemonOps.slice(before).filter(op => ["service", "update-policy"].includes(op)), before);
    assert.deepEqual(await reads(), []);
    assert.equal(await page.locator("#service-manage-action").isDisabled(), true);
    await page.evaluate(() => window.__releaseApply());
    await page.waitForFunction(before => window.__renderState.daemonOps.slice(before).includes("update-policy"), before);
    assert.deepEqual(await reads(), ["service", "update-policy"]);
    await page.click("#service-manage-action");
    assert.deepEqual(await reads(), ["service", "update-policy", "service"], "the deferred portrait cleared loading after apply threw");
  } },
  ...["darwin", "linux"].map(platform => ({ name: `${platform}-restart-does-not-defer-window-reads`, state: {
    installed: true, signedIn: true, connected: true, platform, autoUpdates: false, holdNextServiceRead: true,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true,
  }, expect: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__releaseServiceRead);
    if (platform === "darwin") {
      await page.click("#restart-update");
      await page.waitForFunction(() => window.__releaseApply);
    }
    const before = await page.evaluate(() => window.__renderState.daemonOps.length);
    await page.evaluate(() => {
      document.querySelector("#view-connection").click();
      document.querySelector("#view-settings").click();
    });
    await page.waitForFunction(before => window.__renderState.daemonOps.slice(before).includes("update-policy"), before);
    await page.evaluate(() => { window.__releaseServiceRead(); window.__releaseApply?.(); });
    assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), platform === "darwin" ? [{ explicit: true }] : []);
  } })),
  { name: "windows-update-cancelled-reads-stay-quiet-and-status-returns", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: false,
    appUpdate: { phase: "ready", version: "0.161.0" }, applyHold: true, recordPaints: true, relaunchWithOccupiedReceipt: true,
  }, expect: async page => {
    await page.waitForFunction(() => window.__closeStatusWatch && window.__renderState.appsRequests?.length);
    await page.click("#view-settings");
    const before = await page.evaluate(() => ({
      watch: window.__renderState.statusWatchRequests,
      tray: window.__renderState.nativeConnection,
      word: document.querySelector("#sidebar-status-word").textContent,
      title: document.querySelector("#connection-title").textContent,
    }));
    await page.evaluate(() => {
      const state = window.__renderState;
      const now = Date.now;
      Date.now = () => now() + 31_000;
      state.holdNextApps = true;
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForFunction(() => typeof window.__finishApps === "function");
    await page.click("#restart-update");
    await page.waitForFunction(() => typeof window.__releaseApply === "function");
    await page.evaluate(() => {
      const state = window.__renderState;
      state.cancelPlainListing = true;
      window.__finishApps();
      window.__closeStatusWatch({ v: 1, event: "result", ok: false, error: { code: "APP_READ_CANCELLED" } });
    });
    await page.waitForFunction(() => window.__renderState.cancelledListings === 1);
    await page.evaluate(() => {
      // Finishing the cancelled listing updates the refresh timestamp too.
      const now = Date.now;
      Date.now = () => now() + 31_000;
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForFunction(() => window.__renderState.cancelledListings === 2);
    assert.deepEqual(await page.evaluate(() => ({
      watch: window.__renderState.statusWatchRequests,
      tray: window.__renderState.nativeConnection,
      word: document.querySelector("#sidebar-status-word").textContent,
      title: document.querySelector("#connection-title").textContent,
    })), before, "cancelled reads leave Home and tray unchanged while apply is held");
    assert.equal(await page.locator("#apps-message").textContent(), "");
    assert.equal(await page.locator("#settings-message").textContent(), "");
    await page.evaluate(() => {
      const state = window.__renderState;
      state.cancelPlainListing = false;
      state.applyResult = { phase: "ready", version: "0.161.0" };
      window.__releaseApply();
    });
    await page.waitForFunction(count => window.__renderState.statusWatchRequests > count, before.watch, { timeout: 5000 });
    assert.equal(await page.locator("#sidebar-status-word").textContent(), before.word);
    // Code 20 restarts the process. Reload the page with the receipt the new renderer reads.
    await page.evaluate(() => sessionStorage.setItem("render-occupied-relaunch", "1"));
    await page.reload();
    await page.waitForFunction(() => window.__renderState.statusWatchRequests > 0);
    await page.click("#view-settings");
    assert.match(await page.locator("#settings-update-summary").textContent(), /wasn't installed because an agent was using files it replaces/);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), before.word);
  } },
  // A real Windows code 23 receipt while the service is ALREADY answering on the target: Repair needed must never be painted, not only gone at the end.
  { name: "windows-update-code-23-service-already-answering", state: { installed: true, signedIn: true, connected: true, platform: "win32", recordPaints: true,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }, expect: async page => {
    await page.waitForFunction(() => window.__renderState.statusRequests >= 1);
    await page.waitForTimeout(300);
    const paints = await page.evaluate(() => window.__paints);
    assert.ok(paints.length > 0, "the window painted");
    assert.equal(paints.some(paint => paint.title === "Cotal couldn't finish updating"), false, `The failed update was painted: ${JSON.stringify(paints)}`);
    assert.equal(paints.some(paint => paint.title === "Cotal couldn't finish updating"), false, "the failed title was painted");
    assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal couldn't finish updating");
  } },
  // The first status read is held open. The watch is started only after a read has completed (refresh and start() both need ready), so with the
  // read pending no watch has been asked for, no read has ended, and the window holds the ordinary line and paints no verdict. Released with the service
  // answering on the target, Repair needed is still never painted.
  { name: "windows-update-code-23-first-read-held", state: { installed: true, signedIn: true, connected: true, platform: "win32", recordPaints: true, holdSelectionStatus: true,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }, expect: async page => {
    await page.waitForFunction(() => window.__renderState.statusRequests >= 1 && typeof window.__releaseSelectionStatus === "function");
    await page.waitForTimeout(400);
    assert.equal((await page.evaluate(() => window.__renderState.daemonOps)).includes("status-watch"), false, "no watch is started while the first read is pending");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
    assert.equal(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.equal(await page.locator("#connection-description").textContent(), "Checking the background service…");
    await page.evaluate(() => { window.__renderState.holdSelectionStatus = false; window.__releaseSelectionStatus(); });
    await page.waitForFunction(() => window.__renderState.daemonOps.includes("status-watch"));
    await page.waitForTimeout(300);
    const paints = await page.evaluate(() => window.__paints);
    assert.equal(paints.some(paint => paint.title === "Cotal couldn't finish updating"), false, `The failed update was painted: ${JSON.stringify(paints)}`);
  } },
  // The mirror: the same receipt, and the first read ends by the app's own limit. A read that ended counts as completed, so the verdict shows.
  { name: "windows-update-code-23-first-read-times-out", state: { installed: true, signedIn: true, connected: true, platform: "win32", statusTimesOut: true, recordPaints: true,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }, expect: async page => {
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Needs you", undefined, { timeout: 5000 });
    assert.equal(await page.locator("#connection-description").textContent(), "Cotal 0.156.0 is installed, but its background service has not answered. Repair starts it.");
    const paints = await page.evaluate(() => window.__paints);
    const first = paints.findIndex(paint => paint.title === "Cotal couldn't finish updating");
    assert.ok(first > 0 && paints.slice(0, first).every(paint => paint.title !== "Cotal couldn't finish updating"), "the verdict follows an earlier state, it is not the first paint");
  } },
  // macOS: the app stopped between writing "installing" and writing the result. At start-up the updater reads that record against the
  // running version (update_receipt::finish_unrecorded), so the window gets the target installed, a failed install, or no record.
  ...[["target", { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, relaunchPending: true, reason: null }, /^(Restarting the background service…|Updated to Cotal 0\.156\.0\.)$/],
    ["previous", { schema: 1, from: "0.156.0", target: "0.157.0", phase: "failed", reopen: true, relaunchPending: false, reason: null }, /^Cotal 0\.157\.0 couldn't finish installing\.$/],
    ["newer", undefined, /^$/]].map(([running, receipt, applied]) => ({ name: `mac-unfinished-install-record-${running}`,
    state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: running === "previous" ? { phase: "available", version: "0.157.0" } : { phase: "current" }, appReceipt: receipt },
    expect: async page => {
      await page.waitForTimeout(1500);
      const seen = { word: await page.locator("#sidebar-status-word").textContent(), title: await page.locator("#connection-title").textContent(), description: await page.locator("#connection-description").textContent(), applied: await page.locator("#applied-update").textContent() };
      console.log(`unfinished install record (${running} version running):`, JSON.stringify(seen));
      assert.notEqual(seen.description, "Installing Cotal…", "an install the app did not finish is not shown as still running");
      assert.match(seen.applied, applied);
    } })),
  // The record an unfinished install becomes when the app is still on the old version: failed, with no reason. Details stays closed and empty.
  { name: "mac-unfinished-install-failed-no-reason", state: { installed: true, signedIn: true, connected: true, platform: "darwin", autoUpdates: false,
      appUpdate: { phase: "available", version: "0.157.0" }, appReceipt: { schema: 1, from: "0.156.0", target: "0.157.0", phase: "failed", reopen: true, relaunchPending: false, reason: null } },
    act: page => page.click("#view-settings"),
    expect: async page => {
      assert.equal(await page.locator("#applied-update").textContent(), "Cotal 0.157.0 couldn't finish installing.");
      assert.equal(await page.locator("#applied-update-retry").textContent(), "Try again");
      const details = { hidden: await page.locator("#details").isHidden(), text: await page.locator("#refusal-detail").textContent() };
      assert.ok(details.hidden || details.text.trim() !== "", `no empty Details block: ${JSON.stringify(details)}`);
      await page.click("#view-connection");
      assert.ok(await page.locator("#details").isHidden() || (await page.locator("#refusal-detail").textContent()).trim() !== "", "no empty Details block on Home");
    } },
  { name: "windows-update-ready-unconfirmed", state: { installed: true, signedIn: true, connected: true, platform: "win32",
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true, code: 23, outcome: "started-unconfirmed", continuity: { state: "unconfirmed" } } }, expect: async page => {
    assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.");
    assert.equal(await page.locator("#notice").textContent(), "");
  } },
  ...[false, true, "unreadable"].flatMap(preference => [
    ["legacy", [], "an agent was"],
    ["one-agent", ["writer"], "writer was"],
    ["several-agents", ["writer", "reviewer"], "2 agents (writer, reviewer) were"],
  ].map(([kind, names, cause]) => ({ name: `windows-update-${kind}-${preference === true ? "automatic" : preference === false ? "manual" : "unreadable"}`, state: { installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: preference === true, policyError: preference === "unreadable",
    appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, code: 20, outcome: "refused", reason: "An agent is running from this installation.", blocking: names.map(name => ({ kind: "agent", name, space: "acme-team" })) }, appUpdate: { phase: "ready", version: "0.161.0" } }, act: page => page.click("#view-settings"), expect: async page => {
    const tail = preference === true ? "Cotal installs it by itself once no agent is running and this window is closed." : "Try again once no agent is running.";
    assert.equal(await page.locator("#settings-update-summary").textContent(), `Cotal 0.161.0 wasn't installed because ${cause} using files it replaces. Nothing changed. ${tail}`);
  } }))),
  ...[
    { name: "windows-update-retries-when-last-agent-ends" },
    { name: "windows-update-defers-early-retry-while-visible", visible: true },
    { name: "windows-update-retries-once-when-inventory-flaps", flap: true },
    { name: "windows-update-does-not-retry-on-unreadable-inventory", unreadable: true },
    { name: "windows-update-code-21-keeps-the-retry-deadline", code: 21 },
  ].map(({ name, visible, flap, unreadable, code = 20 }) => ({ name, state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: true, startedHidden: !visible, fixedDateNow: true,
    appReceipt: { schema: 1, from: "0.156.0", target: "0.161.0", phase: "failed", reopen: true, code, outcome: "refused" },
    appUpdate: { phase: "ready", version: "0.161.0" }, recordApplyVersion: true,
    agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 1) }],
  }, expect: async page => {
    await page.click("#view-running");
    const agent = page.locator("#agent-list .agent-row").filter({ hasText: "writer-1" });
    await agent.waitFor();
    await page.waitForFunction(() => typeof window.__pushStatus === "function" && !document.querySelector(".app").classList.contains("loading"));
    assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), [], "no automatic retry while the blocking agent runs");
    await page.evaluate(({ visible, unreadable }) => {
      if (visible) window.__renderState.fixedDateNow += 30_000;
      window.__renderState.agents[0].agents = [];
      if (unreadable) window.__renderState.agents.push({ space: "research", state: "unreadable" });
      window.__pushStatus();
    }, { visible, unreadable });
    await agent.waitFor({ state: "detached" });
    if (unreadable) await page.locator("#agents-unavailable").waitFor();
    const applies = () => page.evaluate(() => window.__renderState.appApplies ?? []);
    if (visible || unreadable || code === 21) {
      assert.deepEqual(await applies(), [], "no early automatic apply");
      if (visible) {
        // The regular automatic request is still due at the original deadline. The
        // native stub records it; a real visible window would turn it away.
        await page.evaluate(() => {
          window.__renderState.fixedDateNow += 570_000;
          window.__pushStatus();
        });
        await page.waitForFunction(() => window.__renderState.appApplies?.length === 1, null, { timeout: 5000 });
        assert.deepEqual(await applies(), [{ explicit: false, version: "0.161.0" }], "the visible frame did not move the ordinary deadline");
      }
      return;
    }
    await page.waitForFunction(() => (window.__renderState.appApplies ?? []).length > 0, null, { timeout: 5000 }).catch(() => {
      assert.fail("the first empty inventory frame should retry the refused update without waiting for the automatic deadline");
    });
    if (flap) {
      await page.evaluate(agent => {
        window.__renderState.agents[0].agents = [agent];
        window.__pushStatus();
      }, auditAgents[0].agents[0]);
      await agent.waitFor();
      await page.evaluate(() => {
        window.__renderState.agents[0].agents = [];
        window.__pushStatus();
      });
      await agent.waitFor({ state: "detached" });
    }
    assert.deepEqual(await applies(), [{ explicit: false, version: "0.161.0" }]);
  } })),
  ...[
    { name: "windows-automatic-update-retries-when-last-agent-ends" },
    { name: "windows-automatic-update-defers-early-retry-while-visible", visible: true },
    { name: "windows-automatic-update-does-not-retry-on-unreadable-inventory", unreadable: true },
    { name: "windows-automatic-update-status-timeout-keeps-the-deadline", timeout: true },
    { name: "windows-automatic-update-retries-only-once", flap: true },
  ].map(({ name, visible, unreadable, timeout, flap }) => ({ name, state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: true, startedHidden: true, fixedDateNow: true,
    appUpdate: { phase: "available", version: "0.161.0" }, recordApplyVersion: true,
    automaticApplyWaiting: { version: "0.161.0", phase: timeout ? "failed" : "available",
      reasonCode: timeout ? "status-timeout" : "agents-running",
      reason: timeout ? "The background service status did not answer within five seconds. No app files were changed." :
        "writer-1 still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped." },
    agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 1) }],
  }, expect: async page => {
    await page.click("#view-running");
    const agent = page.locator("#agent-list .agent-row").filter({ hasText: "writer-1" });
    const apply = { explicit: false, version: "0.161.0" };
    const applies = () => page.evaluate(() => window.__renderState.appApplies);
    const expectNoMoreApplies = async (count, message) => {
      const extra = await page.waitForFunction(count => window.__renderState.appApplies.length > count, count, { timeout: 500 }).then(() => true, error => {
        if (error.name !== "TimeoutError") throw error;
        return false;
      });
      assert.equal(extra, false, message);
    };
    const setInventory = (agents, unreadable = false) => page.evaluate(({ agents, unreadable }) => {
      window.__renderState.agents[0].agents = agents;
      if (unreadable) window.__renderState.agents.push({ space: "research", state: "unreadable" });
      window.__pushStatus();
    }, { agents, unreadable });
    await agent.waitFor();
    await page.waitForFunction(() => window.__pushStatus && window.__renderState.appApplies?.length && !document.querySelector(".app").classList.contains("loading"));
    assert.deepEqual(await applies(), [apply], "one automatic attempt was turned away while the agent ran");
    if (visible) await page.evaluate(() => window.__emitTauri("desktop-shown", null));
    await setInventory([], unreadable);
    await agent.waitFor({ state: "detached" });
    if (visible || unreadable || timeout) {
      if (unreadable) await page.locator("#agents-unavailable").waitFor();
      await expectNoMoreApplies(1, "the empty frame must not bypass the deadline in this state");
      if (timeout) {
        await page.evaluate(() => { window.__renderState.fixedDateNow += 600_000; window.__pushStatus(); });
        await page.waitForFunction(() => window.__renderState.appApplies.length === 2, null, { timeout: 5000 });
      }
      return;
    }
    await page.waitForFunction(() => window.__renderState.appApplies.length > 1, null, { timeout: 5000 }).catch(() => {
      assert.fail("the first readable empty inventory frame should retry the automatic update before the deadline");
    });
    if (flap) {
      await setInventory([auditAgents[0].agents[0]]);
      await agent.waitFor();
      await setInventory([]);
      await agent.waitFor({ state: "detached" });
      await expectNoMoreApplies(2, "another empty frame must not spend a second early retry");
    }
    assert.deepEqual(await applies(), [apply, apply]);
  } })),
  { name: "windows-automatic-update-waits-for-post-refusal-inventory", state: {
    installed: true, signedIn: true, connected: true, platform: "win32", autoUpdates: true, startedHidden: true, fixedDateNow: true,
    appUpdate: { phase: "available", version: "0.161.0" }, applyHold: true,
    automaticApplyWaiting: { phase: "available", version: "0.161.0", reasonCode: "agents-running" },
    agents: [{ ...auditAgents[0], agents: [] }],
  }, expect: async page => {
    await page.waitForFunction(() => window.__releaseApply && window.__pushStatus);
    await page.evaluate(() => {
      window.__pushStatus();
      window.__renderState.applyHold = false;
      window.__releaseApply();
    });
    const retried = () => window.__renderState.appApplies.length > 1;
    assert.equal(await page.waitForFunction(retried, null, { timeout: 500 }).then(() => true, error => {
      if (error.name !== "TimeoutError") throw error;
      return false;
    }), false, "empty inventory received before the refusal must not spend the early retry");
    await page.evaluate(() => window.__pushStatus());
    await page.waitForFunction(retried, null, { timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies), [{ explicit: false }, { explicit: false }]);
  } },
  ...[false, true].map(failed => ({ name: `update-starting-spaces${failed ? "-failed" : ""}`, state: {
    installed: true, signedIn: true, autoUpdates: true,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true },
    account: { mode: "account", hostSupport: "supported", spaces: [
      { space: "done", desired: true, observed: "connected" },
      { space: "cotal_cloud", desired: true, observed: failed ? "refused" : "starting" },
      { space: "later", desired: true, observed: "starting" },
    ] },
    managers: [{ space: "done", state: "answering", instanceId: "machine-1", connectors: [{ state: "available" }] }, { space: "cotal_cloud", state: failed ? "refused" : "starting", hostingIntent: true }],
    agents: [{ space: "cotal_cloud", state: "unreadable" }],
  }, expect: async page => {
    const main = await page.locator("main").innerText();
    assert.doesNotMatch(main, /readable agent inventory|This computer is connected/);
    if (failed) {
      assert.match(main, /Couldn't start cotal_cloud/);
      assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), ["Repair"]);
    } else {
      // A space whose Manager is still starting cannot stand behind "Your agents keep running.", so its step line takes that place.
      assert.match(main, /This computer is starting/);
      assert.equal(await page.locator("#sidebar-status-word").innerText(), "Reconnecting");
      assert.match(main, /Starting cotal_cloud \(2 of 3\)/);
      assert.doesNotMatch(main, /Your agents keep running\./);
      assert.equal(await page.locator("#another-space, #dashboard").evaluateAll(nodes => nodes.length === 2 && nodes.every(node => node.hidden)), true);
      assert.equal(await page.getByTestId("connected-space-row").count(), 3);
    }
  } })),
  ...[
    ["offline", "No internet connection", "Cotal reconnects by itself when this computer is back online.", "this computer cannot look up cotal.cloud (ENOTFOUND)", "No internet connection", ["done", "research"]],
    ["unreachable", "Can't reach your space", "Cotal reconnects by itself when the space answers again.", "cotal.cloud is not answering", "Can't reach this space", ["research"]],
  ].map(([kind, title, description, reason, row, lost]) => {
    const ready = space => ({ space, state: "answering", instanceId: `${space}-1`, hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] });
    const managers = lost.length === 1 ? [ready("done"), { ...ready("research"), connection: { state: kind, reason } }] : lost.map(space => ({ ...ready(space), connection: { state: kind, reason } }));
    const spaces = lost.length === 1 ? [{ space: "done", desired: true, observed: "connected" }, { space: "research", desired: true, observed: kind }] : lost.map(space => ({ space, desired: true, observed: kind }));
    return { name: `update-${kind}-space`, state: {
      installed: true, signedIn: true, connected: true,
      appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true },
      account: { mode: "account", hostSupport: "supported", spaces },
      managers,
    }, expect: async page => {
      for (const space of lost) assert.equal(await page.locator(`[data-space="${space}"] small`).last().textContent(), `${row}: ${reason}`, "a row shows the outage at once");
      assert.equal(await page.locator("#connection-title").textContent(), title, "an initial check is not a prior working connection");
      assert.equal(await page.locator("#connection-description").textContent(), description);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
      await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 61_000; window.__pushStatus(); });
      await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent !== "Cotal is updating", null, { timeout: 5000 });
      const main = await page.locator("main").innerText();
      assert.doesNotMatch(main, /Starting (research|done)|Cotal is updating|Couldn't start|Checking agent apps/, "an unreachable space is not an update step");
      assert.equal(await page.locator("#connection-title").textContent(), title);
      assert.equal(await page.locator("#connection-description").textContent(), description);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
      for (const space of lost) assert.equal(await page.locator(`[data-space="${space}"] small`).last().textContent(), `${row}: ${reason}`);
      assert.equal(await page.locator("#recovery-panel").isHidden(), true, "automatic reconnect must not show a Setup action");
      await page.click("#view-settings");
      assert.equal(await page.locator("#applied-update").textContent(), "Updated to Cotal 0.156.0.", "the update is installed and the space is offline");
      await page.click("#view-connection");
      await page.evaluate(() => {
        const state = window.__renderState;
        state.account.spaces.forEach(item => { item.observed = "starting"; });
        state.managers.forEach(item => { item.state = "starting"; delete item.connection; });
        window.__pushStatus();
      });
      await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent === "This computer is starting", null, { timeout: 5000 });
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
      assert.doesNotMatch(await page.locator("main").innerText(), /Starting (research|done)|Cotal is updating|Couldn't start|Checking agent apps/, "a space that starts again after the outage is not an update step");
      await page.evaluate(() => {
        const state = window.__renderState;
        state.account.spaces.forEach(item => { item.observed = "connected"; });
        state.managers.forEach(item => { item.state = "answering"; });
        window.__pushStatus();
      });
      await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent === "This computer is connected", null, { timeout: 5000 });
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
      assert.doesNotMatch(await page.locator("main").innerText(), /Starting |Cotal is updating|Couldn't start|Checking agent apps/, "nothing about the update comes back when the space answers");
    } };
  }),
  { name: "update-unreachable-space-unreadable-agents", state: {
    installed: true, signedIn: true, connected: true,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true },
    account: { mode: "account", hostSupport: "supported", spaces: [{ space: "research", desired: true, observed: "unreachable" }] },
    managers: [{ space: "research", state: "answering", instanceId: "research-1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }], connection: { state: "unreachable", reason: "cotal.cloud is not answering" } }],
    agents: [{ space: "research", state: "unreadable" }],
  }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "Can't reach your space");
    assert.equal(await page.locator("#applied-update").innerText(), "Checking agent apps…");
    assert.doesNotMatch(await page.locator("main").innerText(), /Couldn't start|Starting research/);
  } },
  ...["checking", "current", "downloading", "ready", "preparing", "unconfigured", "failed", "off"].map(phase => ({
    name: `app-updater-${phase}`,
    state: { installed: true, signedIn: true, connected: true, autoUpdates: phase !== "off", update,
      appUpdate: { phase: phase === "off" ? "available" : phase, ...(phase === "preparing" || phase === "unconfigured" || phase === "current" || phase === "checking" ? {} : { version: "0.161.0" }), downloaded: 25, total: 100, ...(phase === "failed" ? { reason: "Signature verification failed" } : {}) } },
    act: page => page.click("#view-settings"),
    expect: async page => {
      assert.equal(await page.locator("#settings-update-summary").getAttribute("data-update-state"), phase === "unconfigured" ? null : phase === "off" ? "available" : phase);
      assert.equal(await page.locator("#update-preference-label").textContent(), phase === "unconfigured" ? "Notify me about updates" : "Install updates automatically");
      assert.equal(await page.locator("#update-preference").isChecked(), phase !== "off");
      if (phase === "off") {
        assert.match(await page.locator("#settings-update-summary").textContent(), /Automatic updates are off/);
        assert.deepEqual(await page.evaluate(() => window.__renderState.appApplies ?? []), []);
        assert.equal(await page.locator("#settings-download-row").isVisible(), false);
        await page.getByRole("button", { name: "Download update" }).click();
        assert.equal(await page.evaluate(() => window.__renderState.appDownloads), 1);
      }
      if (phase === "preparing") {
        assert.equal(await page.locator("#settings-update-summary").textContent(), "The newest release is still being prepared.");
        assert.equal(await page.evaluate(() => window.__renderState.trayUpdate ?? null), null);
        assert.equal(await page.locator("#settings-download-row").isVisible(), false);
      }
      if (phase === "unconfigured") {
        assert.equal(await page.locator("#settings-update-summary").textContent(), "Version 0.161.0 is available.");
        assert.match(await page.locator("#update-policy").textContent(), /This build updates through the installer/);
      }
      if (phase === "failed") assert.match(await page.locator("#settings-update-summary").textContent(), /Signature verification failed/);
    },
  })),
  { name: "connected-short-spaces-padding", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: Array.from({ length: 6 }, (_, i) => ({ space: `team-${i + 1}`, desired: true, observed: "connected" })) } } },
  { name: "connected-short-spaces-6", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: Array.from({ length: 6 }, (_, i) => ({ space: `team-${i + 1}`, desired: true, observed: "connected" })) } }, expect: async page => {
    const inline = await page.locator('[data-testid="connected-space-row"] > span').evaluateAll(copies => copies.every(copy => {
      const boxes = [...copy.children].map(child => child.getBoundingClientRect());
      return Math.max(...boxes.map(box => box.top)) < Math.min(...boxes.map(box => box.bottom));
    }));
    assert.ok(inline, "short names, pills and statuses share one line");
    const heights = await page.locator('[data-testid="connected-space-row"]').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
    assert.ok(heights.every(height => height < 70), "short names retain natural compact row heights");
    assert.equal(heights.length, 6, "all six short-name rows are rendered");
  } },
  // A start the daemon never admitted because Cotal was still starting. It arrives as the top-level code on the app's own path
  // and as the native field when a command line client's refusal is forwarded; both end in the same screen.
  // The space owner has to allow this computer to start agents in the space, so the row needs the person and keeps its Check again.
  ...[["top-level", { code: "MANAGER_START_NOT_ADMITTED" }], ["native", { code: "LIFECYCLE_BLOCKED", native: "MANAGER_START_NOT_ADMITTED" }]].map(([form, refusal]) => ({ name: `manager-start-not-admitted-${form}`, state: {
    installed: true, signedIn: true, connected: true,
    account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "refused", lastRefusal: "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status." }] },
    managerStartRefusal: { ...refusal, message: "Cotal was still starting up, so the Manager was not started. Try again once Cotal has finished starting." },
  }, act: async page => {
    await page.locator('[data-space="acme-team"] button', { hasText: "Check again" }).click();
    await page.waitForFunction(() => (window.__renderState.managerStarts ?? []).length === 1);
    await page.locator("#recovery-panel:not([hidden])").waitFor();
  }, expect: async page => {
    assert.equal(await page.locator('[data-space="acme-team"] .space-word').textContent(), "Needs you", "the row needs the person");
    assert.equal(await page.locator("#connection-title").textContent(), "The agent host can't start yet");
    assert.equal(await page.locator("#connection-description").textContent(), "Cotal was still starting up, so the agent host for this space was not started.");
    assert.deepEqual(await page.locator("#recovery-panel").getByRole("button").allTextContents(), ["Check again"], "one way on");
    assert.equal(await page.locator("#recovery-panel").getByRole("button", { name: "Repair", exact: true }).count(), 0, "no Repair button");
    assert.doesNotMatch(await page.locator("#connection-title, #connection-description, #recovery-panel").evaluateAll(nodes => nodes.map(node => node.textContent).join("\n")), /MANAGER_START_NOT_ADMITTED|LIFECYCLE_BLOCKED|needs fixing/);
    const before = await page.evaluate(() => [...window.__renderState.daemonOps]);
    await page.locator("#recovery-panel").getByRole("button", { name: "Check again" }).click();
    await page.waitForFunction(count => window.__renderState.daemonOps.filter(op => op === "status").length > count, before.filter(op => op === "status").length);
    const sent = (await page.evaluate(() => [...window.__renderState.daemonOps])).slice(before.length);
    assert.ok(sent.includes("status"), "Check again reads the service again");
    assert.equal(sent.filter(op => op === "manager-start" || op === "repair-plan" || op === "repair-apply").length, 0, "Check again starts nothing and asks for no repair");
  } })),
  { name: "account-manager-starting", state: { installed: true, signedIn: true, connected: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "research", desired: true, observed: "connected" }] } }, expect: async page => {
    assert.equal(await page.locator('[data-space="research"] .space-state').textContent(), "Starting this space. Cotal keeps trying by itself.", "a space without a ready Manager must not claim it is connected");
  } },
  ...[false, true].map(failed => ({ name: `home-mixed-spaces${failed ? "-failed" : ""}`, state: {
    installed: true, signedIn: true, connected: true,
    account: { mode: "account", hostSupport: "supported", spaces: [
      { space: "acme-team", desired: true, observed: "connected" },
      { space: "cotal_cloud", desired: true, observed: failed ? "refused" : "starting", ...(failed ? { lastRefusal: "Manager is not answering" } : {}) },
    ] },
  }, act: async page => {
    await page.evaluate(() => window.__emitTauri("desktop-open-repair", null));
    await page.locator("#repair-panel:visible").waitFor();
    await page.getByRole("tab", { name: "Home" }).click();
  }, expect: async page => {
    assert.equal(await page.locator("#repair-panel").isVisible(), false);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
    assert.notEqual(await page.locator("#connection-title").textContent(), "This computer is connected");
    assert.deepEqual(await page.locator('[data-space="cotal_cloud"] button').allTextContents(), ["Remove"], "a Reconnecting row offers only Remove");
  } })),
  ...[
    ["offline", "No internet connection", "Cotal reconnects by itself when this computer is back online.", "Reconnecting", "this computer cannot look up cotal.cloud (ENOTFOUND)", "No internet connection"],
    ["unreachable", "Can't reach your space", "Cotal reconnects by itself when the space answers again.", "Reconnecting", "cotal.cloud is not answering", "Can't reach this space"],
  ].map(([kind, title, description, pill, reason, row]) => ({
    name: `account-connection-${kind}`,
    state: { installed: true, signedIn: true, connected: true, managers: [{ space: "research", state: "answering", instanceId: "machine-1", connectors: [{ agent: "claude", state: "available" }], connection: { state: kind, reason } }], account: { mode: "account", hostSupport: "supported", spaces: [{ space: "research", desired: true, observed: kind }] } },
    expect: async page => {
      assert.equal(await page.locator("#connection-title").textContent(), title, "a lost connection must not claim Connected or Starting");
      assert.equal(await page.locator("#connection-description").textContent(), description);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), pill);
      assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "waiting");
      assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: false, label: pill }, "the native command must receive the sidebar's words");
      assert.equal(await page.locator("#recovery-panel").isHidden(), true, "automatic reconnect must not show a Setup action");
      assert.equal(await page.locator('[data-space="research"] small').last().textContent(), `${row}: ${reason}`);
    },
  })),

  ...["edit", "invalid", "current"].map(mode => ({
    name: `audit-settings-name-location-${mode}`, state: { installed: true, signedIn: true, connected: true, update: { ...update, ...(mode === "current" ? { latest: "0.156.0" } : {}) } },
    act: async page => { await page.click("#view-settings"); await page.click("#settings-name"); if (mode === "invalid") { await page.fill("#computer-name-input", ""); await page.press("#computer-name-input", "Enter"); } },
    expect: async page => {
      assert.equal(await page.locator("#settings-panel #computer-name-form").isVisible(), true);
      assert.equal(await page.locator("#computer-name-input").evaluate(el => el === document.activeElement), true);
      if (mode === "invalid") assert.match(await page.locator("#computer-name-error").textContent(), /1 to 128/);
      await page.press("#computer-name-input", "Escape");
      assert.equal(await page.locator("#computer-name-form").isVisible(), false);
      assert.equal(await page.locator("#settings-name").evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator("#settings-computer").isVisible(), true);
    },
  })),
  ...[false, true].map(missingAsset => ({
    name: `audit-settings-installer-outcome-${missingAsset ? "missing" : "available"}`, state: { installed: true, signedIn: true, connected: true, missingAsset, update },
    act: async page => { await page.click("#view-settings"); await page.click("#settings-download"); },
    expect: async page => {
      assert.equal(await page.locator("#settings-last-check").textContent(), missingAsset ? "No installer for this platform is on this release. Opening its release page." : "Opening the installer download in your browser.");
      assert.equal(await page.locator("#settings-last-check").isVisible(), true);
      assert.equal(await page.locator("#announcer").textContent(), await page.locator("#settings-last-check").textContent());
    },
  })),
  ...["connected-label", "settings-label", "add-space", "approval-copy"].map(mode => ({
    name: `audit-account-${mode}`,
    state: mode === "approval-copy" ? { installed: true, signedIn: true, serviceState: "approval-pending" } : { installed: true, signedIn: true, connected: true, multiple: true, account: { mode: "account", hostSupport: "supported", idpUrl: "https://cloud.cotal.ai/api/auth", label: "david@cotal.ai", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, ...(mode === "add-space" ? [] : [{ space: "research", desired: true, observed: "starting" }])] } },
    act: async page => {
      if (mode === "settings-label") await page.click("#view-settings");
      if (mode === "add-space") await page.click("#another-space");
    },
    expect: async page => {
      if (mode === "connected-label") assert.equal(await page.locator('[data-space="acme-team"] strong').textContent(), "Acme team");
      if (mode === "settings-label") {
        assert.match(await page.locator("#settings-account").textContent(), /david@cotal\.ai/);
        assert.equal(await page.locator("#settings-spaces").textContent(), "Signed in · 2 spaces");
      }
      if (mode === "add-space") {
        assert.equal(await page.locator("#space").isVisible(), true);
        assert.deepEqual(await page.locator("#space option").evaluateAll(options => options.filter(option => option.value).map(option => ({ value: option.value, label: option.textContent }))), [{ value: "acme-team", label: "Acme team" }, { value: "research", label: "Research" }]);
      }
      if (mode === "approval-copy") {
        assert.match(await page.locator("#connection-description").textContent(), /approve this computer/i);
        assert.doesNotMatch(await page.locator("#connection-description").textContent(), /approve this machine/i);
      }
    },
  })),
  { name: "audit-settings-name-edit", state: { installed: true, signedIn: true, connected: true, update }, act: async page => { await page.click("#view-settings"); await page.click("#settings-name"); } },
  { name: "audit-settings-name-invalid", state: { installed: true, signedIn: true, connected: true, update }, act: async page => { await page.click("#view-settings"); await page.click("#settings-name"); await page.fill("#computer-name-input", ""); await page.press("#computer-name-input", "Enter"); } },
  { name: "audit-settings-current-name-edit", state: { installed: true, signedIn: true, connected: true, update: { ...update, latest: "0.156.0" } }, act: async page => { await page.click("#view-settings"); await page.click("#settings-name"); } },
  { name: "audit-settings-download-click", state: { installed: true, signedIn: true, connected: true, update }, act: async page => { await page.click("#view-settings"); await page.click("#settings-download"); } },
  { name: "audit-settings-missing-click", state: { installed: true, signedIn: true, connected: true, missingAsset: true, update }, act: async page => { await page.click("#view-settings"); await page.click("#settings-download"); } },
  { name: "audit-account-several-spaces", state: { installed: true, signedIn: true, connected: true, multiple: true, account: { mode: "account", hostSupport: "supported", label: "david@cotal.ai", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, { space: "research", desired: true, observed: "starting" }] } } },
  { name: "audit-move-offer", state: { installed: true, relocationOffer: true }, expect: presenceOffer("move-offer") },
  { name: "audit-pin-offer", state: { installed: true, signedIn: true, connected: true, pinOffer: true }, act: page => page.click("#view-settings"), expect: presenceOffer("pin-offer") },
  // Settings keeps its Startup row while the main card asks for attention behind it.
  ...[["sign-in-required", { installed: true, account: { mode: "sign-in-required", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "starting" }] } }],
    ["service-update", { installed: true, signedIn: true, connected: true, version: "0.155.0" }]].map(([mode, state]) => ({
    name: `settings-startup-${mode}`, state,
    act: page => page.click("#view-settings"),
    expect: async page => {
      assert.equal(await page.locator("#settings-panel").isVisible(), true);
      assert.equal(await page.locator("#settings-startup #preferences").isVisible(), true, "the Startup row shows in Settings");
      assert.match(await page.locator("#settings-startup").innerText(), /Open at login/);
    },
  })),
  { name: "audit-pin-message", state: { installed: true, signedIn: true, connected: true, pinMessage: "Cotal is pinned to your taskbar." }, act: page => page.click("#view-settings"), expect: async page => assert.equal(await page.locator("#settings-startup > #pin-availability").count(), 1) },
  ...[1.25, 1.5].map(factor => ({ name: `audit-zoom-${factor * 100}-connected`, state: { installed: true, signedIn: true, connected: true, agents: auditAgents }, act: zoom(factor), expect: async page => {
    await page.locator("#dashboard").scrollIntoViewIfNeeded();
    assert.ok(await page.locator("#dashboard").evaluate(el => { const box = el.getBoundingClientRect(); const card = el.closest(".connection-card").getBoundingClientRect(); return box.top >= card.top && box.bottom <= card.bottom && box.bottom <= innerHeight; }), "dashboard stays fully reachable inside the connection card");
  } })),
  ...[1.25, 1.5].map(factor => ({ name: `audit-zoom-${factor * 100}-settings`, state: { installed: true, signedIn: true, connected: true, update }, act: async page => { await page.click("#view-settings"); await zoom(factor)(page); }, expect: reachable })),

  { name: "audit-update-banner-agents", state: { installed: true, signedIn: true, connected: true, update, agents: auditAgents } },
  { name: "audit-account-spaces-agents", state: { installed: true, signedIn: true, connected: true, multiple: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, { space: "research", desired: true, observed: "connected" }] }, agents: auditAgents } },
  { name: "audit-account-refusal-agents", state: { installed: true, signedIn: true, connected: true, multiple: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, { space: "research", desired: true, observed: "refusal", lastRefusal: "No available connector in the hosted Manager environment. Install Claude Code or Codex, then check again." }] }, agents: auditAgents } },
  { name: "audit-agents-unavailable", state: { installed: true, signedIn: true, connected: true, omitAgents: true }, expect: async page => { assert.equal(await page.locator("#view-apps").isVisible(), true); } },

  ...["signed-out", "pending", "unconnected"].map(mode => ({
    name: `agents-hidden-${mode}`,
    state: { installed: true, signedIn: mode !== "signed-out", account: { mode: mode === "signed-out" ? "sign-in-required" : "account", hostSupport: "supported", spaces: mode === "unconnected" ? [] : [{ space: "acme-team", desired: true, observed: mode === "pending" ? "approval-pending" : "starting" }] } },
    expect: async page => { assert.equal(await page.locator("#running-agents").isVisible(), false); assert.equal(await page.locator("#view-apps").isVisible(), true); },
  })),
  {
    // A long list's last Remove: the removal's progress must show at the row the person confirmed it in, not at the top of
    // the card, which is scrolled out of view. Run at 880 wide and again in a short window.
    name: "remove-question-long-list-progress",
    state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, holdDisconnect: true, account: { mode: "account", hostSupport: "supported", spaces: Array.from({ length: 24 }, (_, index) => ({ space: `team-${index + 1}`, desired: true, observed: "connected" })) } },
    expect: async page => {
      const size = page.viewportSize();
      for (const viewport of [{ width: 880, height: 660 }, { width: 560, height: 540 }]) {
        await page.setViewportSize(viewport);
        const space = "team-24";
        const row = page.locator(`#connected-spaces [data-space="${space}"]`);
        const remove = row.getByRole("button", { name: `Remove ${space}`, exact: true });
        await row.scrollIntoViewIfNeeded();
        const idleWidth = await remove.evaluate(button => button.getBoundingClientRect().width);
        await remove.click();
        const question = row.locator(".remove-confirmation");
        await question.getByRole("button", { name: "Cancel" }).waitFor();
        await page.keyboard.press("Escape");
        assert.equal(await question.count(), 0, "Escape closes the question");
        await remove.click();
        await question.getByRole("button", { name: "Remove", exact: true }).click();
        await page.waitForFunction(() => window.__renderState.accountRequests.some(request => request.op === "service-disconnect"));
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const seen = await page.evaluate(name => {
          const inView = box => box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
          const rowNow = document.querySelector(`#connected-spaces [data-space="${name}"]`);
          const button = [...(rowNow?.querySelectorAll("button") ?? [])].find(item => item.getAttribute("aria-label") === `Remove ${name}`);
          const spinner = button && getComputedStyle(button, "::after");
          const box = button?.getBoundingClientRect();
          return {
            row: !!rowNow && inView(rowNow.getBoundingClientRect()),
            button: !!button && inView(box),
            busy: button?.getAttribute("aria-busy") === "true" && button.hasAttribute("data-progress-control") && button.disabled,
            spinner: !!spinner && spinner.content !== "none" && parseFloat(spinner.width) > 0 && spinner.animationName !== "none",
            requests: window.__renderState.accountRequests.filter(request => request.op === "service-disconnect").map(request => request.space),
            width: box?.width,
          };
        }, space);
        // A busy row button keeps its idle box, so the column every row shares does not change and the list does not reflow.
        assert.equal(seen.width, idleWidth, `${viewport.width}x${viewport.height}: the busy Remove keeps its idle width`);
        delete seen.width;
        assert.deepEqual(seen, { row: true, button: true, busy: true, spinner: true, requests: [space] },
          `${viewport.width}x${viewport.height}: the confirmed row stays in view and its Remove shows the progress, with one request for that space`);
        await page.evaluate(() => window.__releaseDisconnect());
        await page.reload();
        await page.locator(`#connected-spaces [data-space="team-1"]`).waitFor();
      }
      await page.setViewportSize(size);
    },
  },
  ...[12, 30].map(count => ({
    name: `connected-long-spaces-${count}`,
    state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: Array.from({ length: count }, (_, index) => ({ space: `team-${index + 1}-${"nested-project-path-".repeat(5)}`, desired: true, observed: "connected" })) } },
    expect: async page => {
      assert.equal(await page.locator("#connected-panel").isVisible(), true);
      assert.equal(await page.locator('[data-testid="connected-space-row"]').count(), count);
      assert.equal(await page.locator("#spaces-heading").textContent(), `Spaces using this computer (${count})`);
      assert.ok(await page.locator("footer").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), "long-space footer stays inside the viewport");
      assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
      assert.deepEqual(await page.locator('[data-testid="connected-space-row"] .space-state').allTextContents(), Array(count).fill("Connected to this space."));
      assert.equal(await page.locator("#settings-panel").isVisible(), false);
      const main = page.getByRole("main");
      assert.equal(await main.getAttribute("tabindex"), "0");
      const lastRow = page.locator('[data-testid="connected-space-row"]').last();
      await main.press("End");
      await page.waitForFunction(() => { const el = document.querySelector("main"); return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2; });
      await lastRow.scrollIntoViewIfNeeded();
      const lastButton = lastRow.locator("button").last();
      await lastButton.focus();
      assert.equal(await lastButton.evaluate(el => el === document.activeElement), true);
      assert.equal(await lastButton.evaluate(el => { const row = el.getBoundingClientRect(); const bounds = el.closest("main").getBoundingClientRect(); return row.top >= bounds.top && row.bottom <= bounds.bottom; }), true);
      assert.equal(await page.locator("#dashboard").isVisible(), true);
      await page.click("#view-settings", { timeout: 5000 });
      assert.equal(await page.locator("#settings-panel").isVisible(), true);
      assert.equal(await page.locator("#view-settings").getAttribute("aria-selected"), "true");
      await page.click("#view-connection", { timeout: 5000 });
      assert.equal(await page.locator("#connected-panel").isVisible(), true);
    },
  })),
  { name: "agents-per-space-connected", state: { installed: true, signedIn: true, connected: true, account: { mode: "per-space", hostSupport: "unsupported", spaces: [{ space: "acme-team", desired: false, observed: "connected" }] }, agents: [{ space: "acme-team", state: "read", agents: [{ name: "writer", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" }] }] }, expect: async page => {
    await page.click("#view-running");
    assert.equal(await page.locator("#running-agents").isVisible(), true);
    assert.equal(await page.locator("#agents-heading .agent-count").textContent(), "(1)");
    assert.equal(await page.locator("#agent-list .agent-row").count(), 1);
    assert.equal(await page.locator("#agent-list .agent-name").textContent(), "writer");
    assert.equal(await page.locator("#agents-empty").isVisible(), false);
  } },
  ...["none", "one", "many", "unreadable", "long", "long-last", "spaces"].map(mode => ({
    name: `agents-${mode}`,
    state: { installed: true, signedIn: true, connected: true, agents: mode === "none" ? [] : mode === "unreadable" ? [{ space: "acme-team", state: "unreadable" }] :
      ["acme-team", ...(mode === "spaces" ? ["research"] : [])].map(space => ({ space, state: "read", agents: Array.from({ length: mode === "many" ? 12 : 1 }, (_, i) => ({ name: mode === "long" ? "writer-with-a-very-long-agent-name-".repeat(3) : `writer-${i + 1}`, application: "codex", model: "gpt-model", cwd: mode === "long" ? `/projects/${"long-folder/".repeat(20)}work` : mode === "long-last" ? `/projects/cotal/${"a-very-long-last-folder-name-".repeat(6)}end` : "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" })) })) },
    expect: async page => { await page.click("#view-running"); assert.equal(await page.locator("#running-agents").isVisible(), true); if (mode === "unreadable") assert.match(await page.locator("#agents-unavailable").textContent(), /Could not read/); else assert.equal(await page.locator(".agent-row").count(), mode === "none" ? 0 : mode === "many" ? 12 : mode === "spaces" ? 2 : 1); if (mode === "long" || mode === "long-last") { const parts = await page.evaluate(() => { const box = selector => document.querySelector(selector).getBoundingClientRect(); const space = box(".agent-space"), tail = box(".agent-path-tail"), head = box(".agent-path-head"); return { spaceShown: space.width > 0 && space.right <= innerWidth, tailWidth: tail.width, headWidth: head.width, tailTitle: document.querySelector(".agent-path-tail").title, tailCut: document.querySelector(".agent-path-tail").scrollWidth > document.querySelector(".agent-path-tail").clientWidth + 1 }; }); assert.equal(parts.spaceShown, true, "the space stays visible"); if (mode === "long") { assert.ok(parts.headWidth > 0 && !parts.tailCut, "the last folder stays whole while the head is cut"); assert.equal(parts.tailTitle, "/work"); } else assert.ok(parts.tailCut, "a last folder that alone does not fit is cut, with only the ellipsis of the head left"); } },
  })),
  ...["started", "refused"].map(outcome => ({
    name: `agent-terminal-${outcome}`,
    state: { installed: true, signedIn: true, connected: true, agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 2).map((agent, index) => ({ ...agent, lifecycleUid: `test-${index}` })) }] },
    act: async page => {
      await page.click("#view-running");
      await page.clock.setFixedTime(new Date('2026-12-04T16:50:34Z'));
      await page.evaluate(outcome => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          if (command === 'daemon_request' && args.request.op === 'agent-terminal') {
            window.__terminalRequest = args.request;
            return new Promise(resolve => { window.__finishTerminal = () => resolve(outcome === 'started'
              ? { v: 1, event: 'result', ok: true, result: { started: true } }
              : { v: 1, event: 'result', ok: false, error: { code: 'TARGET_NOT_FOUND', message: 'The selected local agent is no longer running.' } }); });
          }
          return invoke(command, args);
        };
        window.__renderState.agentTerminal = true;
        window.__pushStatus();
      }, outcome);
      await page.getByRole('button', { name: 'Open in Terminal writer-1', exact: true }).click();
    },
    expect: async page => {
      assert.deepEqual(await page.evaluate(() => window.__terminalRequest), { op: 'agent-terminal', space: 'acme-team', lifecycleUid: 'test-0' });
      assert.equal(await page.getByRole('button', { name: 'Open in Terminal writer-1', exact: true }).isDisabled(), true);
      const chip = page.locator('.agent-row .application-chip').first();
      assert.equal(await chip.getAttribute('title'), await chip.textContent(), 'pending terminal chip exposes its full text');
      assert.equal(await page.getByRole('button', { name: 'Open in Terminal writer-2' }).isEnabled(), true);
      assert.equal(await page.locator('#view-settings').isEnabled(), true);
      await page.evaluate(() => window.__finishTerminal());
      await page.getByRole('button', { name: 'Open in Terminal writer-1', exact: true }).waitFor();
      assert.equal(await chip.getAttribute('title'), await chip.textContent(), 'completed terminal chip exposes its full text');
      if (outcome === 'refused') {
        assert.match(await page.locator('#running-message').textContent(), /The selected local agent is no longer running/);
        assert.equal(await page.locator('#running-message').isVisible(), true);
      } else await page.getByText('Terminal opened for writer-1.', { exact: true }).first().waitFor();
    },
  })),
  {
    name: 'agent-space-access-unconfirmed',
    state: { installed: true, signedIn: true, connected: true, agentTerminal: true, agents: [{ ...auditAgents[0], agents: [{ ...auditAgents[0].agents[0], lifecycleUid: 'test-0' }] }] },
    act: async page => {
      await page.click('#view-running');
      await page.evaluate(() => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command !== 'daemon_request' || !['agent-stop', 'agent-terminal'].includes(args.request.op)) return invoke(command, args);
          return Promise.resolve({ v: 1, event: 'result', ok: false, error: window.__ordinaryAgentRefusal
            ? { code: 'TARGET_UNAVAILABLE', message: 'The Manager for this local agent is not answering.' }
            : { code: 'TARGET_UNAVAILABLE', native: { code: 'SPACE_ACCESS_UNCONFIRMED' }, message: 'Private fixture diagnostic' } });
        };
      });
    },
    expect: async page => {
      const message = page.locator('#running-message');
      const expected = "Cotal couldn't confirm this computer's access to this space, so it can't open or stop this agent from here. The agent keeps running.";
      for (const action of ['Open in Terminal', 'Stop']) {
        await page.getByRole('button', { name: `${action} writer-1`, exact: true }).click();
        await message.getByText(expected, { exact: true }).waitFor();
      }
      await page.evaluate(() => { window.__ordinaryAgentRefusal = true; });
      await page.getByRole('button', { name: 'Stop writer-1', exact: true }).click();
      await message.getByText(/TARGET_UNAVAILABLE\s+The Manager for this local agent is not answering/).waitFor();
    },
  },
  ...["success", "refused", "exited"].map(outcome => ({
    name: `agent-stop-${outcome}`,
    state: { installed: true, signedIn: true, connected: true, agents: [{ ...auditAgents[0], agents: auditAgents[0].agents.slice(0, 2).map((agent, index) => ({ ...agent, lifecycleUid: `test-${index}` })) }] },
    act: async page => {
      await page.click("#view-running");
      await page.evaluate(outcome => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command !== 'daemon_request' || args.request.op !== 'agent-stop') return invoke(command, args);
          window.__selectedAgent = args.request.lifecycleUid;
          return new Promise(resolve => { window.__finishStop = () => {
            if (outcome !== 'success') return resolve({ v: 1, event: 'result', ok: false, error: { code: 'TARGET_NOT_FOUND', message: 'The selected local agent is no longer running.' } });
            window.__renderState.agents[0].agents.shift();
            resolve({ v: 1, event: 'result', ok: true, result: {} });
          }; });
        };
      }, outcome);
      await page.getByRole('button', { name: 'Stop writer-1', exact: true }).click();
    },
    expect: async page => {
      assert.equal(await page.evaluate(() => window.__selectedAgent), 'test-0');
      assert.equal(await page.getByRole('button', { name: /Open in Terminal/ }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Stop writer-1', exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole('button', { name: 'Stop writer-2' }).isEnabled(), true);
      assert.equal(await page.locator('#view-settings').isEnabled(), true);
      if (outcome === 'exited') {
        await page.evaluate(() => {
          window.__renderState.agents[0].agents.shift();
          const remaining = window.__renderState.agents[0].agents[0];
          remaining.model = 'updated-model';
          window.__pushStatus();
        });
        await page.getByText('Codex · updated-model').waitFor();
        assert.equal(await page.getByRole('button', { name: 'Stop writer-1', exact: true }).isDisabled(), true);
      }
      await page.evaluate(() => window.__finishStop());
      if (outcome !== 'success') {
        await page.waitForFunction(() => document.querySelector('#running-message').textContent.includes('The selected local agent is no longer running.'));
        assert.equal(await page.locator('#running-message').isVisible(), true);
      }
      if (outcome !== 'refused') {
        await page.locator('.agent-row').filter({ hasText: 'writer-1' }).waitFor({ state: 'detached' });
      }
    },
  })),
  { name: "account-disconnect-long-confirmation", state: { installed: true, signedIn: true, connected: true, accountAction: "disconnect-confirmation", catalogSpaces: longAccountSpaces, account: { idpUrl: "https://cloud.cotal.ai/api/auth", mode: "account", hostSupport: "supported", spaces: [{ space: longAccountSpaces[0].space, desired: true, observed: "connected" }] } }, act: async page => {
    await page.click("#view-settings");
    await page.evaluate(spaces => {
      window.__renderState.catalogSpaces = spaces;
      window.__renderState.account.spaces = spaces.map(({ space }) => ({ space, desired: true, observed: "connected" }));
      window.__pushStatus();
    }, longAccountSpaces);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="connected-space-row"]').length === 12, null, { timeout: 6000 });
    await page.click("#settings-disconnect");
    await page.locator("#account-confirmation:not([hidden])").waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#account-confirm-spaces li").count(), 12);
    assert.match(await page.locator("#account-confirm-spaces li").first().textContent(), /Organization \/ engineering \/ projects/);
    const bounds = await page.locator("#account-confirm-spaces").evaluate(el => {
      const main = el.closest("main");
      return { range: main.scrollHeight - main.clientHeight, right: el.getBoundingClientRect().right, width: window.innerWidth };
    });
    assert.ok(bounds.range > 0, "long lists remain scrollable in the pane");
    assert.ok(bounds.right <= bounds.width, "pathlike names stay within the window");
    assert.equal(await page.locator("#account-confirm").isVisible(), true);
    assert.equal(await page.locator("#account-cancel").isVisible(), true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.accountRequests), []);
  } },
  { name: "account-signedout-connected", state: { installed: true, signedIn: false, connected: true, account: { idpUrl: "https://cloud.cotal.ai/api/auth", sub: "stale-account-owner", mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] } }, act: page => page.click("#view-settings"), expect: async page => {
    assert.equal(await page.locator("#settings-signout").isDisabled(), true);
    assert.equal(await page.locator("#settings-disconnect").isEnabled(), true);
    assert.equal(await page.evaluate(() => window.__renderState.connected), true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.accountRequests), []);
  } },
  { name: "account-signedout-window", state: { installed: true, signedIn: false, connected: false, account: { idpUrl: "https://cloud.cotal.ai/api/auth", mode: "signed-out", hostSupport: "unknown", spaces: [] } }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "You signed out");
    assert.equal(await page.locator("#connection-description").textContent(), "Sign in to use this computer from your spaces again.");
    assert.equal(await page.locator("#sign-in-again").isVisible(), true);
    assert.equal(await page.locator("#sign-in-again").textContent(), "Sign in");
    assert.deepEqual(await page.locator("#connection-view button:visible").allTextContents(), ["Sign in"]);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
    assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: false, label: "Needs you" });
    assert.equal(await page.locator("#dashboard").isVisible(), false);
  } },
  { name: "account-fix-access", state: {
    installed: true, signedIn: true, connected: true, platform: "linux",
    account: { idpUrl: "https://cloud.cotal.ai/api/auth", mode: "account", hostSupport: "supported", spaces: [] },
    logoutAccessTargets: [{ path: `daemon/${"saved-state-".repeat(14)}file.json`, kind: "file", from: "0200", to: "0600" }],
  }, act: async page => {
    await page.click("#view-settings"); await page.click("#settings-signout");
    await page.locator("#account-confirm-spaces li").waitFor();
  }, expect: async page => {
    const row = page.locator("#account-confirm-spaces li");
    assert.match(await row.textContent(), /file\.json: your account can read it again$/);
    assert.equal(await row.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.locator("#account-cancel").evaluate(node => document.activeElement === node), true);
    assert.equal(await page.evaluate(() => window.__renderState.accountRequests.length), 0);
  } },
  ...[
    { name: "checking", hold: true, copy: "Checking which agents are running…" },
    { name: "unknown-space", spaces: ["research"], copy: "Cotal couldn’t check which agents are running in Research. Any agents there stop too." },
    { name: "unknown-spaces", spaces: ["acme-team", "research"], copy: "Cotal couldn’t check which agents are running in Acme team and Research. Any agents there stop too." },
    { name: "reopened", fresh: true, copy: "Review which agents will stop before you sign out. Nothing was stopped or signed out. Signing out stops 1 running agent (reviewer (Claude Code))" },
  ].map(({ name, hold, spaces, fresh, copy }) => ({
    name: `account-signout-${name}`,
    state: {
      installed: true, signedIn: true, connected: true, multiple: true, holdLogoutReview: hold,
      account: { idpUrl: "https://cloud.cotal.ai/api/auth", mode: "account", hostSupport: "supported", spaces: ["acme-team", "research"].map(space => ({ space, desired: true, observed: "connected" })) },
      logoutReviewSpaces: spaces?.map(space => ({ space, agents: null })),
      freshLogoutReview: fresh ? [{ space: "research", agents: [{ id: "uid_reviewer", name: "reviewer", application: "claude-code" }] }] : undefined,
    },
    act: async page => {
      await page.click("#view-settings");
      await page.click("#settings-signout");
      if (fresh) await page.click("#account-confirm");
      await page.waitForFunction(([id, text]) => document.getElementById(id)?.textContent.includes(text), [hold ? "action-progress" : "account-confirm-copy", copy]);
    },
    expect: async page => {
      assert.equal(await page.locator("#account-confirmation").isVisible(), true);
      assert.equal(await page.locator("#account-confirm").isDisabled(), !!hold);
      assert.equal(await page.locator("#account-confirm").getAttribute("aria-describedby"), hold ? "action-progress" : null);
      assert.deepEqual(await page.locator("#account-confirmation [role='status']").evaluateAll(nodes => nodes.map(node => [node.id, node.hasAttribute("data-progress-spinner")])), hold ? [["action-progress", true]] : []);
      assert.equal(await page.locator("#account-cancel").isEnabled(), true);
      assert.equal(await page.evaluate(() => document.activeElement.id), fresh ? "account-confirm-title" : "account-cancel");
      assert.equal(await page.evaluate(() => window.__renderState.accountRequests.length), fresh ? 1 : 0);
    },
  })),
  ...["signout", "disconnect"].flatMap(action => (action === "signout" ? ["confirmation", "agents-confirmation", "cancel", "success", "kept", "refusal", "disconnect-refusal", "retry", "busy"] : ["confirmation", "cancel", "success", "refusal", "partial", "unknown", "outcome-back", "busy"]).map(mode => ({
    name: `account-${action}-${mode}`,
    state: { installed: true, signedIn: true, connected: true, multiple: true, ...(mode === "agents-confirmation" || mode === "disconnect-refusal" ? { logoutReviewSpaces: [{ space: "acme-team", agents: [{ id: "uid_writer", name: "writer-1", application: "codex" }] }], agents: [{ space: "acme-team", state: "read", agents: [{ name: "writer-1", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" }] }] } : {}), accountAction: `${action}-${mode === "retry" ? "refusal" : mode}`, account: { idpUrl: "https://cloud.cotal.ai/api/auth", sub: "account-owner", mode: "account", hostSupport: "supported", spaces: ["acme-team", "research"].map(space => ({ space, desired: true, observed: "connected" })) } },
    act: async page => {
      await page.click("#view-settings");
      await page.click(`#settings-${action}`);
      await page.locator("#account-confirmation:not([hidden])").waitFor();
      if (action === "signout") await page.locator("#account-confirm:enabled").waitFor();
      if (mode === "confirmation" || mode === "agents-confirmation") return;
      if (mode === "cancel") await page.click("#account-cancel");
      else {
        await page.click("#account-confirm");
        if (mode === "busy") await page.waitForFunction(() => window.__renderState.accountRequests.length === 1);
        else if (action === "signout" && mode === "success") {
          await page.locator("#settings-panel").waitFor({ state: "hidden" });
        } else {
          await page.locator("#account-confirmation").waitFor({ state: "hidden" });
          await page.locator("#account-outcome:not([hidden])").waitFor();
          if (mode === "outcome-back") await page.click("#account-outcome-back");
          if (mode === "retry") {
            await page.click("#account-outcome-retry");
            await page.locator("#settings-panel").waitFor({ state: "hidden" });
          }
        }
      }
    },
    expect: async page => {
      const snapshot = await page.evaluate(() => ({ requests: window.__renderState.accountRequests, connected: window.__renderState.connected, signedIn: window.__renderState.signedIn, spaces: window.__renderState.account.spaces }));
      if (mode === "confirmation" || mode === "agents-confirmation" || mode === "cancel") {
        assert.deepEqual(snapshot.requests, []);
        assert.equal(snapshot.connected, true);
        assert.equal(snapshot.signedIn, true);
        assert.equal(await page.locator("#account-confirmation").isVisible(), mode !== "cancel");
        if (mode !== "cancel") {
          assert.equal(await page.locator("#account-confirm-title").textContent(), action === "signout" ? "Sign out of Cotal Cloud, cloud.cotal.ai?" : "Disconnect this computer from Cotal Cloud, cloud.cotal.ai?");
          assert.equal(await page.locator("#account-confirm-copy").textContent(), action === "signout" ? (mode === "agents-confirmation" ? "Signing out stops 1 running agent (writer-1 (Codex)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again." : "Signing out disconnects this computer from your spaces and ends your sign-in here. Your spaces come back automatically when you sign in again.") : "Disconnect these spaces from this computer, one at a time. You can connect them again later; the space owner will be asked to approve this computer again. This computer stays in your dashboard.");
          assert.equal(await page.locator("#account-cancel").evaluate(el => el === document.activeElement), true);
          if (action === "disconnect") {
            assert.match(await page.locator("#account-confirm-spaces").textContent(), /acme-team/);
            assert.match(await page.locator("#account-confirm-spaces").textContent(), /research/);
          }
        } else assert.equal(await page.locator(`#settings-${action}`).evaluate(el => el === document.activeElement), true);
        return;
      }
      assert.equal(snapshot.requests[0].op, action === "signout" ? "logout" : "service-disconnect");
      if (mode === "busy") {
        assert.equal(snapshot.requests.length, 1);
        assert.equal(snapshot.connected, true);
        assert.equal(await page.locator("#account-confirm").isDisabled(), true);
        assert.equal(await page.locator("#account-cancel").isDisabled(), true);
        return;
      }
      if (mode === "outcome-back") {
        assert.equal(await page.locator("#settings-panel").evaluate(el => el.classList.contains("account-outcome-view")), false);
        assert.equal(await page.locator("#settings-title").evaluate(el => el === document.activeElement), true);
        for (const id of ["settings-name", "check-updates", "update-preference", "autostart", "settings-signout", "settings-disconnect", "settings-versions", "release-notes"]) {
          await page.locator(`#${id}`).scrollIntoViewIfNeeded();
          const geometry = await page.locator(`#${id}`).evaluate(el => { const rect = el.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, right: rect.right, height: window.innerHeight, width: window.innerWidth }; });
          assert.equal(await page.locator(`#${id}`).isVisible(), true);
          assert.ok(geometry.top >= 0 && geometry.bottom <= geometry.height && geometry.right <= geometry.width, `${id} fully restored within viewport`);
        }
        assert.equal(await page.locator("#account-outcome-back").isVisible(), false);
        assert.equal(snapshot.connected, false);
        return;
      }
      if (action === "signout" && (mode === "success" || mode === "retry")) {
        assert.equal(snapshot.requests.length, mode === "retry" ? 2 : 1);
        assert.equal(snapshot.requests[0].idp, "https://cloud.cotal.ai/api/auth");
        assert.equal(snapshot.requests[0].stopAgents, true);
        assert.equal(snapshot.connected, false);
        assert.equal(snapshot.signedIn, false);
        assert.equal(await page.locator("#settings-panel").isVisible(), false);
        assert.equal(await page.locator("#view-connection").getAttribute("aria-selected"), "true");
        assert.equal(await page.locator("#connection-title").textContent(), "You signed out");
        assert.equal(await page.locator("#connection-description").textContent(), "Sign in to use this computer from your spaces again.");
        assert.equal(await page.locator("#sign-in-again").isVisible(), true);
        assert.deepEqual(await page.locator("#connection-view button:visible").allTextContents(), ["Sign in"]);
        assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
        assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
        assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: false, label: "Needs you" });
        return;
      }
      assert.equal(await page.locator("#settings-panel").evaluate(el => el.classList.contains("account-outcome-view")), true);
      assert.equal(await page.locator("#settings-versions").isVisible(), false);
      const outcome = (await page.locator("#account-outcome").textContent()).trim();
      assert.ok(outcome, "completed actions always describe their outcome");
      if (action === "signout") {
        assert.equal(snapshot.requests.length, 1);
        assert.equal(snapshot.requests[0].idp, "https://cloud.cotal.ai/api/auth");
        assert.equal(snapshot.requests[0].stopAgents, true);
        assert.equal(snapshot.connected, true);
        assert.equal(snapshot.signedIn, true);
        if (mode === "kept") {
          assert.equal(outcome, "You're still signed in. Cotal kept the newer sign-in.");
          assert.equal(await page.locator("#account-outcome-retry").isVisible(), false);
          await page.click("#account-outcome-back");
          assert.equal(await page.locator("#settings-signout").isEnabled(), true);
          return;
        }
        assert.equal(await page.locator("#account-outcome-retry").isVisible(), true);
        assert.equal(await page.locator("#account-outcome-back").isVisible(), false);
        if (mode === "disconnect-refusal") {
          assert.equal(outcome, "You're still signed in. Cotal couldn't disconnect Research, so it stopped signing out.\nStill connected: Research.\nThese agents were stopped: writer-1 (Codex).");
          await page.locator("#account-outcome-details summary").click();
          const detailText = await page.locator("#account-outcome-detail").textContent();
          assert.equal(detailText, "the governing auth service refused endpoint deregistration");
          assert.ok(!detailText.includes("cotal "), "Details never includes command lines");
        } else {
          assert.equal(outcome, "You're still signed in. Cotal couldn't finish signing out.");
          assert.equal(await page.locator("#account-outcome-detail").textContent(), "The provider refused to revoke this sign-in. Try again.");
        }
      } else {
        assert.equal(await page.locator("#account-outcome-back").isVisible(), true);
        assert.equal(await page.locator("#account-outcome-retry").isVisible(), false);
        assert.deepEqual(snapshot.requests.map(request => request.space), ["acme-team", "research"]);
        assert.match(outcome, /Acme team/);
        assert.match(outcome, /Research/);
        assert.equal(snapshot.connected, mode !== "success");
        assert.deepEqual(snapshot.spaces.map(space => space.desired), mode === "success" ? [false, false] : mode === "partial" ? [false, true] : [true, true]);
        assert.equal(snapshot.signedIn, true, "disconnecting does not sign out");
        if (mode === "refusal" || mode === "partial") {
          for (const space of mode === "partial" ? ["Research"] : ["Acme team", "Research"]) assert.ok(outcome.includes(`${space}: Active sessions prevent disconnecting this space.`));
          if (mode === "partial") assert.ok(outcome.includes("Acme team: disconnected."));
        }
        if (mode === "success") for (const space of ["Acme team", "Research"]) assert.ok(outcome.includes(`${space}: disconnected.`));
        if (mode === "unknown") for (const space of ["Acme team", "Research"]) assert.ok(outcome.includes(`${space}: Disconnect not confirmed (unknown).`));
      }
    },
  }))),
  ...["available", "missing", "current", "failed", "off", "linux", "windows", "toggle-off", "toggle-on", "check"].map(mode => ({
    name: `settings-${mode}`,
    state: { installed: true, signedIn: true, connected: true, missingAsset: mode === "missing", platform: mode === "linux" ? "linux" : mode === "windows" ? "win32" : "darwin", update: { ...update, ...(mode === "current" ? { latest: "0.156.0" } : mode === "failed" ? { latest: undefined, lastResult: "check failed" } : mode === "off" || mode === "toggle-on" ? { notify: false } : {}) } },
    act: async page => { await page.click("#view-settings"); if (mode.startsWith("toggle-")) await page.click("#update-preference"); if (mode === "check") await page.click("#check-updates"); },
    expect: async page => { assert.equal(await page.locator("#settings-panel").isVisible(), true); assert.equal(await page.locator("#autostart").isVisible(), true); },
  })),
  { name: "update-available", state: { installed: true, signedIn: true, connected: true, update }, expect: async page => { assert.match(await page.locator("#update-banner").textContent(), /0.161.0/); } },
  { name: "update-later", state: { installed: true, signedIn: true, connected: true, update }, act: async page => { await page.click("#update-later"); }, expect: async page => { assert.equal(await page.locator("#update-banner").isVisible(), false); } },
  { name: "update-onboarding", state: { installed: true, update, platform: "linux" }, expect: async page => { assert.equal(await page.locator("#update-banner").isVisible(), false); } },
  ...["view", "edit", "save", "cancel", "invalid", "long", "settings"].map(mode => ({
    name: `computer-name-${mode}`, state: { installed: true, signedIn: mode === "settings", connected: mode === "settings" },
    act: async page => {
      if (mode !== "settings") await signIn(page);
      if (mode === "view") return;
      await page.click("#view-settings");
      await page.click("#settings-name");
      if (mode === "edit" || mode === "settings") return;
      await page.fill("#computer-name-input", mode === "invalid" ? "" : mode === "long" ? "Very long computer name ".repeat(5) : "My named computer");
      if (mode === "cancel") await page.press("#computer-name-input", "Escape");
      else await page.press("#computer-name-input", "Enter");
    },
    expect: async page => {
      if (mode === "invalid") {
        assert.match(await page.locator("#computer-name-error").textContent(), /1 to 128/);
        assert.equal(await page.locator("#settings-panel #computer-name-form").isVisible(), true);
      }
      if (mode === "save") assert.equal(await page.locator("#machine-name").textContent(), "My named computer");
      if (mode === "cancel") assert.equal(await page.locator("#machine-name").textContent(), "Studio-Mac");
      if (mode === "long") assert.equal(await page.locator("#machine-name").getAttribute("title"), ("Very long computer name ".repeat(5)).trim());
    },
  })),
  { name: "other-provider-notice", state: { installed: true, otherProviderFailed: true }, act: signIn, expect: async page => {
    assert.equal(await page.locator("#recovery-panel").isVisible(), false);
    assert.match(await page.locator("#notice").textContent(), /Spaces from hack\.cotal\.ai could not be refreshed/);
  } },
  { name: "account-live-list", state: { installed: true, signedIn: true, connected: true, multiple: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] } }, expect: async page => {
    assert.equal(await page.locator("#another-space").textContent(), "Add to another space");
    await page.evaluate(() => { window.__renderState.account.spaces.push({ space: "research", desired: true, observed: "connecting" }); window.__pushStatus(); });
    await page.locator('[data-space="research"]').waitFor({ timeout: 6000 });
    await page.evaluate(() => { window.__renderState.account.spaces.pop(); window.__pushStatus(); });
    await page.locator('[data-space="research"]').waitFor({ state: "detached", timeout: 6000 });
  } },
  { name: "account-first-sign-in", state: { accountAfterLogin: { mode: "account", hostSupport: "supported", spaces: [] } }, act: async page => { await page.click("#login"); await page.locator("#connected-panel:not([hidden])").waitFor(); }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected to your account");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
  } },
  { name: "account-ready", state: { installed: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [] } }, expect: async page => {
    assert.equal(await page.locator("#another-space").textContent(), "Add a space");
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected to your account");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.equal(await page.locator("#dashboard").isVisible(), true);
    assert.equal(await page.locator("#dashboard-spaces-note").isVisible(), false);
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "ok");
  } },
  { name: "account-sign-in-lost-on-connect", state: { installed: true, signedIn: true, platform: "win32", serviceState: "unavailable", waiting: true, trackAppNavigation: true }, act: async page => {
    await page.waitForFunction(() => window.__pushStatus && !document.querySelector("#connect-panel").hidden);
    await page.evaluate(() => {
      const state = window.__renderState;
      // The first account heartbeat can return 401 before this daemon has recorded host support.
      state.account = { mode: "sign-in-required", hostSupport: "unknown", idpUrl: "https://cloud.cotal.ai/api/auth", spaces: [] };
      state.signedIn = false;
      window.__pushStatus();
    });
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word").textContent === "Needs you");
  }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "Sign in to keep this computer connected", "the page follows the canonical sign-in-required state");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
    assert.match(await page.locator("#connection-status").getAttribute("title"), /^Needs you · /);
    assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: false, label: "Needs you" });
    assert.equal(await page.locator("#journey [data-stage=sign-in][data-state=done]:visible").count(), 0);
    assert.equal(await page.locator("#connect:visible, #refresh:visible, #retry-login:visible").count(), 0);
    assert.deepEqual(await page.locator(".connection-card button.primary:visible").allTextContents(), ["Sign in"]);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#approval-code").waitFor();
    assert.deepEqual(await page.evaluate(() => window.__renderState.connectionActions), ["login"]);
    assert.equal(await page.evaluate(() => window.__renderState.loginRequests[0].idp), "https://cloud.cotal.ai/api/auth");
  } },
  { name: "connect-refresh-action-row", state: { installed: true, signedIn: true, platform: "win32", serviceState: "unavailable" }, expect: async page => {
    const connect = await page.locator("#connect").boundingBox(), refresh = await page.locator("#refresh").boundingBox();
    assert.ok(connect && refresh, "both connection actions are reachable");
    assert.ok(Math.abs(connect.y - refresh.y) <= 2 && refresh.x >= connect.x + connect.width, `Refresh status is beside Connect this computer (${JSON.stringify({ connect, refresh })})`);
    await page.locator("#refresh").click();
    assert.equal(await page.locator("#connect").isVisible(), true);
  } },
  ...["connected", "starting", "approval-pending", "removed on this computer", "refusal", "sign-in-required"].map(observed => ({
    name: `account-${observed.replaceAll(" ", "-")}`,
    state: { installed: true, signedIn: true, connected: observed === "connected", account: { mode: observed === "sign-in-required" ? observed : "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed, ...(observed === "refusal" ? { lastRefusal: "Ask the space owner to approve this computer." } : {}) }] } },
    expect: async page => {
      assert.equal(await page.locator("#connected-panel").isVisible(), true);
      assert.equal(await page.locator("#sign-in-again").isVisible(), observed === "sign-in-required");
      const pill = observed === "sign-in-required" || observed === "refusal" ? "Needs you" : ["connected", "removed on this computer"].includes(observed) ? "Working" : "Reconnecting";
      assert.equal(await page.locator("#sidebar-status-word").textContent(), pill);
      assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), pill === "Working" ? "ok" : pill === "Reconnecting" ? "waiting" : "problem");
      assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: pill === "Working", label: pill });
      if (observed === "refusal") {
        assert.equal(await page.locator("#connection-title").textContent(), "Can't connect to your spaces");
      }
      if (observed === "sign-in-required") {
        assert.equal(await page.locator("#connection-title").textContent(), "Sign in to keep this computer connected");
        assert.equal(await page.locator("#connection-description").textContent(), "Approve this computer in your browser to keep managing its spaces.");
        assert.equal(await page.locator("#sign-in-again").textContent(), "Sign in");
        assert.deepEqual(await page.locator("#connection-view button:visible").allTextContents(), ["Sign in"]);
        assert.equal(await page.locator("#sign-in-again").evaluate(el => el.classList.contains("primary")), true);
      }
    },
  })),
  // A space removed on this computer leaves the main list. The quiet line opens it with Add.
  { name: "removed-spaces-other", state: { installed: true, signedIn: true, connected: true, catalogSpaces: [
    { space: "acme-team", label: "Acme team", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_acme", kind: "team", role: "owner" },
    { space: "personal-space", label: "Personal space", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_personal", kind: "personal", role: "owner" },
  ], account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "connected" },
    { space: "personal-space", desired: true, observed: "removed on this computer" },
  ] } }, expect: async page => {
    const main = page.locator('[data-testid="connected-space-row"]');
    assert.deepEqual(await main.locator("strong").allTextContents(), ["Acme team"]);
    assert.equal(await main.locator("button").textContent(), "Remove");
    assert.equal(await page.locator("#spaces-heading").textContent(), "Spaces using this computer (1)");
    const other = page.locator("#other-spaces");
    assert.equal(await other.isVisible(), true);
    assert.equal((await other.locator("summary").textContent())?.trim(), "Other spaces in your account (1)");
    assert.equal(await page.locator('[data-testid="other-space-row"]').isVisible(), false);
    await other.locator("summary").click();
    const removed = page.locator('[data-testid="other-space-row"]');
    assert.equal(await removed.locator("strong").textContent(), "Personal space");
    assert.equal(await removed.locator("button").textContent(), "Add");
    assert.deepEqual(await main.locator("strong").allTextContents(), ["Acme team"]);
  } },
  ...["removed", "connected", "refused"].map(outcome => ({ name: outcome === "removed" ? "remove-space-awaits-status" : `remove-space-awaits-status-${outcome}`, state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "connected" },
  ] } }, act: async page => {
    await page.waitForFunction(() => window.__pushStatus && document.documentElement.dataset.watchMode === "push");
    await page.evaluate(() => {
      const state = window.__renderState;
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args) => {
        if (command === "daemon_request" && args.request.op === "service-disconnect") {
          state.removeReplySent = true;
          const manager = { space: "acme-team", state: "answering", instanceId: "machine-1", connectors: [{ agent: "claude", state: "available" }] };
          return Promise.resolve({ v: 1, event: "result", ok: true, result: { state: "disconnected", manager } });
        }
        return invoke(command, args);
      };
      state.holdSelectionStatus = true;
    });
    const dialogs = [];
    page.on("dialog", dialog => { dialogs.push(dialog.type()); return dialog.dismiss(); });
    await page.getByRole("button", { name: "Remove Acme team", exact: true }).click();
    await page.locator(".remove-confirmation").getByRole("button", { name: "Remove", exact: true }).click();
    await page.waitForFunction(() => window.__renderState.removeReplySent);
    assert.deepEqual(dialogs, [], "Remove asks in the window, never with a script dialog");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }, expect: async page => {
    const row = page.getByTestId("connected-space-row");
    assert.equal(await row.locator(".space-state").textContent(), "Connected to this space.");
    assert.doesNotMatch(await row.textContent(), /Removed on this computer/);
    assert.equal(await page.getByRole("status").filter({ hasText: /^Removing Acme team from this computer…$/ }).isVisible(), true);
    await page.waitForFunction(() => typeof window.__releaseSelectionStatus === "function");
    await page.evaluate(outcome => {
      const state = window.__renderState;
      if (outcome === "removed") state.account.spaces = [];
      if (outcome === "refused") state.account.spaces[0].lastRefusal = "local removal could not stop the space; inspect daemon status";
      state.holdSelectionStatus = false;
      window.__releaseSelectionStatus();
    }, outcome);
    await page.getByRole("status").filter({ hasText: /^Removing Acme team from this computer…$/ }).waitFor({ state: "hidden" });
    if (outcome === "removed") {
      await row.waitFor({ state: "detached" });
    } else {
      assert.doesNotMatch(await row.textContent(), /Removed on this computer/);
      if (outcome === "connected") {
        assert.equal(await row.locator(".space-state").textContent(), "Connected to this space.");
        assert.equal(await row.getByRole("button", { name: "Remove Acme team", exact: true }).isEnabled(), true);
      } else {
        assert.equal(await row.locator(".space-state").textContent(), "Couldn't remove this space from this computer.");
        assert.equal(await row.getByRole("button", { name: "Check again for Acme team", exact: true }).isEnabled(), true);
      }
    }
  } })),
  { name: "space-recovery-reply-before-watch", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "removed on this computer", lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } },
  ] } }, act: async page => {
    await page.waitForFunction(() => window.__pushStatus && document.documentElement.dataset.watchMode === "push");
    await page.evaluate(() => {
      const state = window.__renderState;
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args) => {
        if (command === "daemon_request" && args.request.op === "space-recover") {
          state.accountRequests.push({ ...args.request });
          return Promise.resolve({ v: 1, event: "result", ok: true, result: { state: "ready" } });
        }
        return invoke(command, args);
      };
    });
    const move = page.getByRole("button", { name: "Move to this account for Acme team", exact: true });
    page.once("dialog", dialog => dialog.accept());
    await move.click();
    await page.waitForFunction(() => window.__renderState.accountRequests.some(request => request.op === "space-recover"));
  }, expect: async page => {
    const row = page.getByTestId("review-space-row");
    const move = row.getByRole("button", { name: "Move to this account for Acme team", exact: true });
    await page.waitForFunction(() => [...document.querySelectorAll("#review-spaces button")].some(button => button.textContent === "Move to this account" && !button.disabled));
    assert.equal(await move.isEnabled(), true);
    assert.match(await row.locator(".space-state").textContent(), /another sign-in on this computer/);
    assert.equal(await page.getByRole("status").filter({ hasText: /^Moving Acme team…$/ }).count(), 0);
    await page.evaluate(() => {
      const recovered = window.__renderState.account.spaces[0];
      delete recovered.custodyRecovery; delete recovered.lastRefusal; recovered.observed = "connected";
      window.__pushStatus();
    });
    await page.getByTestId("connected-space-row").getByText("Connected to this space.", { exact: true }).waitFor();
    assert.equal(await move.count(), 0);
  } },
  ...[
    ["ended", "Ended by the space"],
    ["refused", "Refused"],
    ["account-mismatch", "Account mismatch"],
    ["unsupported", "Unsupported by this space"],
    ["stopped", "Stopped"],
    ["credential-expired", "Credential expired"],
    ["not-signed-in", "Not signed in"],
  ].map(([observed, label]) => ({ name: `settled-space-${observed}`, state: { installed: true, signedIn: true, connected: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed }] } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "Can't connect to your spaces");
    assert.equal(await page.locator("#connection-description").textContent(), "Each space below shows what happened.");
    const row = page.locator('[data-testid="connected-space-row"]');
    assert.equal(await row.locator(".space-state").textContent(), label);
    assert.deepEqual(await row.locator("button").allTextContents(), ["Remove"]);
  } })),
  // A failed removal appears once in review. Only the relevant fix is offered.
  { name: "removed-refusal-main", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "removed on this computer", lastRefusal: "local removal could not stop the space; inspect daemon status" },
  ] } }, expect: async page => {
    const row = page.locator('[data-testid="review-space-row"]');
    assert.equal(await row.count(), 1);
    assert.equal(await row.locator("strong").textContent(), "Acme team");
    assert.deepEqual(await row.locator("button").allTextContents(), ["Check again"]);
    assert.match(await row.locator(".space-state").textContent(), /Couldn't remove this space from this computer/);
    assert.equal(await page.locator("#other-spaces").isVisible(), false);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "Can't connect to your spaces");
    await page.locator("#connection-status").click();
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.space), "acme-team");
  } },
  // The same removed row, held by another sign-in, stays in review with Move to this account.
  { name: "removed-custody-main", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "removed on this computer", lastRefusal: "The local space connection is held by https://old.example/api/auth.", custodyRecovery: { holder: "https://old.example/api/auth", candidate: "b".repeat(64) } },
  ] } }, expect: async page => {
    const row = page.locator('[data-testid="review-space-row"]');
    assert.equal(await row.count(), 1);
    assert.equal(await row.locator("strong").textContent(), "Acme team");
    assert.deepEqual(await row.locator("button").allTextContents(), ["Move to this account"]);
    assert.match(await row.locator(".space-state").textContent(), /another sign-in on this computer/);
    assert.equal(await page.locator("#other-spaces").isVisible(), false);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
  } },
  // Once the refusal is gone, the same row leaves review and opens from Other spaces.
  { name: "removed-refusal-clears", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "removed on this computer", lastRefusal: "local removal could not stop the space; inspect daemon status" },
  ] } }, expect: async page => {
    const row = page.locator('[data-testid="review-space-row"]');
    assert.equal(await row.count(), 1);
    assert.deepEqual(await row.locator("button").allTextContents(), ["Check again"]);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    await page.evaluate(() => {
      const row = window.__renderState.account.spaces.find(item => item.space === "acme-team");
      delete row.lastRefusal;
      window.__pushStatus();
    });
    await row.getByText("Cotal couldn’t confirm that this space was removed from this computer.", { exact: true }).waitFor({ timeout: 5000 });
    assert.deepEqual(await row.locator("button").allTextContents(), ["Check again"], "the Manager still answers");
    assert.equal(await page.getByTestId("other-space-row").count(), 0);
    await page.evaluate(() => { window.__renderState.managers = []; window.__pushStatus(); });
    await row.waitFor({ state: "detached", timeout: 5000 });
    await page.locator("#other-spaces").waitFor({ timeout: 6000 });
    assert.equal(await page.locator('[data-testid="connected-space-row"]').count(), 0);
    assert.equal((await page.locator("#other-spaces summary").textContent())?.trim(), "Other spaces in your account (1)");
    await page.locator("#other-spaces summary").click();
    const removed = page.locator('[data-testid="other-space-row"]');
    assert.equal(await removed.locator("strong").textContent(), "Acme team");
    assert.equal(await removed.locator("button").textContent(), "Add");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.equal(await page.locator("#connection-title").textContent(), "No space is using this computer");
  } },
  ...[["offline", "Reconnecting", "No internet connection"], ["unreachable", "Reconnecting", "Can't reach your space"]].map(([observed, word, title]) => ({
    name: `account-network-${observed}`,
    state: { installed: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed }] } },
    expect: async page => {
      assert.equal(await page.locator("#connection-title").textContent(), title);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), word);
      await assertStatusMark(page, word, "waiting");
      assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: false, label: word });
    },
  })),
  ...[
    ["disk-full", { ...connectedApps, statusFields: { diskFull: true } }, "Needs you", "Your disk is full", "problem", "Check again"],
    ["explicit-stop", { installed: true, serviceStopped: true, explicitStop: true }, "Needs you", "The background service is stopped", "problem", "Start service"],
    ["updating", { ...connectedApps, statusFields: { generation: { state: "starting" } } }, "Working", "This computer is connected", "ok"],
    ["repair", { ...accountOnly }, "Needs you", "This computer needs a repair", "problem"],
  ].map(([name, state, word, title, tone, action]) => ({
    name: `sidebar-status-${name}`, state,
    ...(name === "repair" ? { act: async page => {
      await page.waitForFunction(() => window.__pushStatus);
      await page.evaluate(() => {
        window.__renderState.statusFields = { recovery: { reason: "test recovery" } };
        window.__pushStatus();
      });
    } } : {}),
    expect: async page => {
      assert.equal(await page.locator("#connection-title").textContent(), title);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), word);
      await assertStatusMark(page, word, tone);
      assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { connected: word === "Working", label: word });
      if (action) assert.equal(await page.locator("#recover:visible").textContent(), action);
      if (name === "disk-full") {
        const requests = await page.evaluate(() => window.__renderState.statusRequests);
        await page.evaluate(() => { window.__renderState.statusFields.diskFull = false; });
        await page.click("#recover");
        await page.waitForFunction(before => window.__renderState.statusRequests > before && document.querySelector("#sidebar-status-word").textContent === "Working", requests, { timeout: 5000 });
      }
      if (name === "explicit-stop") {
        await page.click("#recover");
        // The service starts and answers; this stub has no account and no Manager, so the window is still at its welcome step, and its
        // title is the step's. The word beside it is the computer's: not set up is Needs you.
        await page.waitForFunction(() => window.__renderState.statusRequests > 0 && document.querySelector("#connection-title").textContent !== "The background service is stopped");
        assert.equal(await page.locator("#connection-title").textContent(), "Welcome to Cotal");
        assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
        assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
        assert.deepEqual(await page.evaluate(() => window.__renderState.startRequests), [{ op: "start" }]);
        assert.equal(await page.evaluate(() => window.__renderState.installRequests ?? 0), 0);
      }
    },
  })),
  { name: "loading", state: { loading: true }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
    assert.equal(await page.locator("#loading-icon .icon-spinner").count(), 1);
    assert.ok(await page.locator(".connection-card").evaluate(el => el.getBoundingClientRect().height) < 100);
  } },
  ...[
    ["disk-full", { diskFull: true }, "Needs you", "Your disk is full", "Free up space on this computer. Cotal continues by itself once there is room."],
    ["updating", { generation: { installed: "0.157.0", running: "0.156.0", waiting: "preparing" } }, "Working", "This computer is connected", "Your spaces can use the agent applications on this computer."],
    ["repair", { recovery: { code: "DAEMON_LOST" } }, "Needs you", "This computer needs a repair", "Repair it to use it from your spaces again."],
  ].map(([name, extra, word, title, description]) => ({
    name: `surface-${name}`,
    state: { installed: true, signedIn: true, connected: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] }, ...extra },
    expect: async page => {
      assert.equal(await page.locator("#sidebar-status-word").textContent(), word);
      assert.equal(await page.locator("#connection-title").textContent(), title);
      assert.equal(await page.locator("#connection-description").textContent(), description);
      if (name === "disk-full") {
        assert.equal(await page.locator("#recover").textContent(), "Check again");
        const before = await page.evaluate(() => window.__renderState.statusRequests ?? 0);
        await page.locator("#recover").click();
        await page.waitForFunction(seen => (window.__renderState.statusRequests ?? 0) > seen, before);
      }
      if (name === "updating") assert.equal(await page.locator("#applied-update").innerText(), "Cotal couldn't confirm the new version is running.");
      // Dropping generation clears the independent update line, not the connection.
      await page.evaluate(key => { delete window.__renderState[key]; window.__pushStatus(); }, Object.keys(extra)[0]);
      if (name === "updating") await page.locator("#applied-update").waitFor({ state: "hidden" });
      await page.waitForFunction(expected => document.querySelector("#sidebar-status-word").textContent === expected, "Working");
    },
  })),
  { name: "service-stop-confirmation", state: { installed: true, connected: true, signedIn: true, confirmNames: ["alpha", "beta"] }, act: async page => {
    await page.click("#view-settings");
    const log = page.locator("#service-log summary");
    assert.equal(await page.locator("#settings-service-tools").evaluate(row => row.getBoundingClientRect().height), 44, "Stop and the closed log share one Settings row");
    await log.click();
    await page.locator("#refresh-log").waitFor();
    assert.equal(await page.locator("#stop-service").isHidden(), true);
    assert.equal(await page.locator("#settings-versions").isHidden(), true);
    await log.click();
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests ?? []), []);
    await page.click("#stop-service");
    await page.locator("#service-confirmation").waitFor();
  }, expect: async page => {
    const confirmation = page.locator("#service-confirmation");
    const names = page.locator("#service-confirm-agents li");
    const requests = () => page.evaluate(() => window.__renderState.powerRequests);
    assert.equal(await confirmation.getByRole("heading", { name: "Stop the background service?", exact: true }).count(), 1);
    assert.equal(await confirmation.locator("p").textContent(), "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:");
    assert.match(await page.locator("#service-confirm-title").getAttribute("aria-describedby") ?? "", /\bservice-confirm-copy\b/, "the focused heading points at its warning");
    assert.deepEqual(await confirmation.getByRole("button").allTextContents(), ["Stop", "Cancel"]);
    assert.deepEqual(await names.allTextContents(), ["alpha", "beta"]);
    const initial = { op: "stop" };
    assert.deepEqual(await requests(), [initial]);
    await page.locator("#view-settings").press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "view-running");
    assert.equal(await page.locator("#view-running").getAttribute("aria-selected"), "true");
    await page.locator("#view-running").press("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "view-apps");
    assert.equal(await page.locator("#view-apps").getAttribute("aria-selected"), "true");
    assert.deepEqual(await requests(), [initial]);
    await page.locator("#view-settings").click();
    assert.equal(await confirmation.isHidden(), true);
    assert.equal(await names.count(), 0);
    await page.click("#stop-service");
    await confirmation.waitFor();
    assert.deepEqual(await requests(), [initial, initial]);
    await page.click("#service-cancel");
    await confirmation.waitFor({ state: "hidden" });
    assert.deepEqual(await requests(), [initial, initial]);
    await page.click("#stop-service");
    await page.evaluate(() => { window.__renderState.confirmNames.push("gamma"); });
    await page.click("#service-confirm");
    await names.filter({ hasText: "gamma" }).waitFor();
    assert.deepEqual(await names.allTextContents(), ["alpha", "beta", "gamma"]);
    const before = [initial, initial, initial, { op: "stop", confirm: true, agents: ["alpha", "beta"] }];
    assert.deepEqual(await requests(), before);
    assert.equal(await page.evaluate(() => window.__renderState.stoppedByYou ?? false), false);
    await confirmation.getByRole("button", { name: "Stop", exact: true }).click();
    await page.locator("#settings-panel").waitFor({ state: "hidden" });
    assert.deepEqual(await requests(), [...before, { op: "stop", confirm: true, agents: ["alpha", "beta", "gamma"] }]);
    assert.equal(await page.evaluate(() => window.__renderState.stoppedByYou), true);
  } },
  { name: "service-stop-older-version", state: { installed: true, connected: true, signedIn: true, platform: "linux", arch: "x64",
    confirmNames: ["writer in Acme", "reviewer in Acme"],
    servicePortrait: { availability: "running", version: "0.189.0", kind: "app", own: true, agents: ["writer in Acme", "reviewer in Acme"] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.getByText("Running · version 0.189.0 · set up by this app.", { exact: true }).waitFor();
    await page.click("#stop-service");
    await page.getByRole("heading", { name: "Stop the background service?" }).waitFor();
    assert.deepEqual(await page.locator("#service-confirm-agents li").allTextContents(), ["writer in Acme", "reviewer in Acme"]);
    await page.evaluate(() => { window.__renderState.stopRefusal = { code: "LIFECYCLE_BLOCKED", native: { code: "RESTART_ADMISSION_UNSUPPORTED" },
      message: "The background service is on an older version (0.189.0) that this app can't stop. Nothing was changed, and its agents keep running." }; });
    await page.click("#service-confirm");
    await page.getByText("The background service is on an older version (0.189.0) that this app can't stop. Nothing was changed, and its agents keep running.", { exact: true }).waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#service-portrait").textContent(), "The background service is on an older version (0.189.0) that this app can't stop. Nothing was changed, and its agents keep running.");
    for (const id of ["service-agent-names", "stop-service-retry", "service-manage-action", "stop-service", "start-service", "restart-service", "remove-service"]) {
      assert.equal(await page.locator(`#${id}`).isHidden(), true, id);
    }
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }, { op: "stop", confirm: true, agents: ["writer in Acme", "reviewer in Acme"] }]);
    await page.click("#view-connection");
    await page.click("#view-settings");
    assert.equal(await page.locator("#service-portrait").textContent(), "Running · version 0.189.0 · set up by this app.");
    assert.deepEqual(await page.locator("#service-agent-names li").allTextContents(), ["writer in Acme", "reviewer in Acme"]);
    for (const id of ["stop-service", "restart-service", "remove-service"]) assert.equal(await page.locator(`#${id}`).isVisible(), true, id);
  } },
  ...[
    ["agents", { code: "TARGET_UNAVAILABLE", message: "The running agents could not be read, so the background service was not stopped." }],
    ["not-sent", { code: "OPERATION_UNKNOWN", native: { code: "STOP_NOT_SENT" }, message: "The background service was not stopped. Automatic start is still on." }],
    ["lock-held", { code: "LOCK_HELD", message: "Another operation is changing the background service. It wasn't stopped." }],
    ["lifecycle-blocked", { code: "LIFECYCLE_BLOCKED", message: "The background service is busy." }],
  ].map(([name, stopRefusal, fallback]) => ({ name: `service-stop-coded-${name}`, state: { installed: true, connected: true, signedIn: true, ...(name === "not-sent" ? { confirmNames: ["old agent"] } : { stopRefusal }) }, act: async page => {
    await page.click("#view-settings");
    await page.click("#stop-service");
    if (name === "not-sent") {
      await page.evaluate(refusal => { window.__renderState.stopRefusal = refusal; }, stopRefusal);
      await page.click("#service-confirm");
    }
  }, expect: async page => {
    const retry = page.getByRole("button", { name: "Stop again", exact: true });
    await retry.waitFor({ timeout: 3500 });
    assert.equal(await retry.count(), 1);
    assert.equal(await page.locator("#service-controls").getByRole("button").count(), 1);
    assert.equal(await page.locator("#service-confirm-agents li").count(), 0);
    assert.equal(await page.locator("#stop-service").isHidden(), true);
    assert.equal(await page.locator("#service-stop-result").isHidden(), true);
    const sentence = fallback ?? stopRefusal.message;
    assert.equal(await page.getByText(sentence, { exact: true }).count(), 1);
    assert.doesNotMatch(await page.locator("#settings-panel").innerText(), /`|cotal daemon stop|launchctl|private-unit/i);
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
    await page.evaluate(() => { delete window.__renderState.stopRefusal; window.__renderState.confirmNames = ["new agent"]; });
    await retry.click();
    await page.getByRole("heading", { name: "Stop the background service?" }).waitFor();
    assert.deepEqual(await page.locator("#service-confirm-agents li").allTextContents(), ["new agent"]);
    const before = name === "not-sent" ? [{ op: "stop" }, { op: "stop", confirm: true, agents: ["old agent"] }] : [{ op: "stop" }];
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [...before, { op: "stop" }]);
  } })),
  ...["running", "stopped", "unreadable", "no-reply", "windows-disable"].map(outcome => ({ name: outcome === "running" ? "service-stop-refused" : `service-stop-unconfirmed-${outcome}`, state: { installed: true, connected: true, signedIn: true, ...(outcome === "no-reply" ? { stopNoReply: true } : { stopRefusal: { code: outcome === "windows-disable" ? "OPERATION_UNKNOWN" : "DAEMON_LOST" } }) }, act: async page => {
    await page.evaluate(() => window.__emitTauri("desktop-stop-service", null));
    await page.locator("#service-stop-result").waitFor({ timeout: 3500 });
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
    await page.evaluate(value => {
      if (value === "stopped") Object.assign(window.__renderState, { serviceStopped: true, stoppedByYou: true });
      if (value === "unreadable") window.__renderState.powerStatusUnavailable = true;
    }, outcome);
  }, expect: async page => {
    assert.equal(await page.locator("#service-confirmation").isHidden(), true);
    assert.equal(await page.locator("#stop-service").isHidden(), true);
    assert.equal(await page.locator("#service-stop-result p").textContent(), "Cotal couldn't confirm that the background service stopped.");
    assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).count(), 0);
    const settles = ["stopped", "unreadable"].includes(outcome);
    await page.locator("#service-stop-result").waitFor({ state: "hidden", timeout: settles ? 6000 : 15000 });
    const reads = await page.evaluate(() => window.__renderState.powerStatusReads);
    assert.equal(settles ? reads === 1 : reads > 1, true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }]);
    if (!["stopped", "unreadable"].includes(outcome)) {
      assert.equal(await page.locator("#settings-panel").isVisible(), true);
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
      const summary = page.locator("#service-stop-refusal");
      assert.equal(await summary.getByText("The background service is still running. It wasn't stopped.", { exact: true }).count(), 1);
      assert.deepEqual(await page.locator("#service-controls").getByRole("button").allTextContents(), ["Stop again"]);
      if (outcome === "windows-disable") {
        await page.evaluate(() => { delete window.__renderState.stopRefusal; window.__renderState.confirmNames = ["new agent"]; });
        await summary.getByRole("button", { name: "Stop again" }).click();
        await page.locator("#service-confirmation").waitFor();
        assert.deepEqual(await page.locator("#service-confirm-agents li").allTextContents(), ["new agent"]);
        assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }, { op: "stop" }]);
      }
    } else assert.equal(await page.locator("#settings-panel").isHidden(), true);
    if (outcome === "stopped") await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
    if (outcome === "unreadable") await page.getByRole("button", { name: "Repair", exact: true }).waitFor();
  } })),
  ...[
    ["conflict", "CONFLICT", "Repair", "Something on this computer needs fixing", "Run `cotal daemon stop` for /private/unit"],
    ["missing", "TARGET_NOT_FOUND", "Repair", "Something on this computer needs fixing"],
    ["permission", "PERMISSION_DENIED", "Repair", "Something on this computer needs fixing"],
    ["other-account", "PEER_UID_MISMATCH", "", "The background service on this computer belongs to another user account, so this app can't stop it."],
  ].map(([name, code, label, title, leak]) => ({ name: `service-stop-coded-${name}`, state: { installed: true, connected: true, signedIn: true, stopRefusal: { code, message: leak ?? "The background service was not stopped." } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#stop-service");
  }, expect: async page => {
    await page.getByRole("heading", { name: title, exact: true }).waitFor({ timeout: 3500 });
    assert.equal(await page.locator("#settings-panel").isHidden(), true);
    assert.equal(await page.getByRole("button", { name: "Stop again", exact: true }).count(), 0);
    assert.equal(label ? await page.locator("#recover").textContent() : await page.locator("#recover").isHidden(), label || true);
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }]);
    assert.match(await page.locator("#refusal-detail").innerText(), new RegExp(`^${code}\\b`));
    if (leak) assert.doesNotMatch(await page.locator("#connection-view").innerText(), /`|cotal daemon stop|\/private\/unit/);
  } })),
  { name: "service-stop-slow", state: { installed: true, connected: true, signedIn: true, stopReadyForMs: 3500 }, act: async page => {
    await page.evaluate(() => window.__emitTauri("desktop-stop-service", null));
    await page.click("#service-confirm");
    await page.locator("#service-stop-result").waitFor({ timeout: 3500 });
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
  }, expect: async page => {
    await page.locator("#settings-panel").waitFor({ state: "hidden", timeout: 12000 });
    assert.equal(await page.getByRole("button", { name: "Stop again", exact: true }).count(), 0);
    assert.equal((await page.evaluate(() => window.__renderState.powerStatusReads)) > 1, true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }, { op: "stop", confirm: true, agents: [] }]);
    await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
  } },
  { name: "service-stop-no-agents", state: { installed: true, connected: true, signedIn: true }, act: async page => {
    await page.click("#view-settings");
    assert.equal(await page.locator("#stop-service").textContent(), "Stop");
    assert.equal(await page.getByRole("button", { name: "Stop", exact: true }).count(), 1);
    await page.click("#stop-service");
    assert.equal(await page.locator("#service-confirm-copy").textContent(), "No agents are running.");
    await page.click("#service-confirm");
    await page.locator("#settings-panel").waitFor({ state: "hidden" });
  }, expect: async page => {
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }, { op: "stop", confirm: true, agents: [] }]);
    assert.equal(await page.locator("#service-confirmation").isVisible(), false);
    await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
  } },
  { name: "service-stop-agents-unread", state: { installed: true, connected: true, signedIn: true, stopUnread: true,
    servicePortrait: { availability: "unknown", version: "0.185.3", kind: "app", own: true, agents: null },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service could not be read.");
    await page.click("#stop-service");
    await page.getByRole("heading", { name: "Stop the background service?" }).waitFor();
    assert.equal(await page.locator("#service-confirm-copy").textContent(), "Cotal couldn\u2019t check which agents are running. Any that are will stop.");
    assert.equal(await page.locator("#service-confirm-agents li").count(), 0);
  }, expect: async page => {
    await page.click("#service-confirm");
    await page.locator("#settings-panel").waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "stop" }, { op: "stop", confirm: true, agents: [] }]);
    await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
  } },
  ...[
    ["agents", { unconfirmed: ["alpha", "beta"] }, "The background service is stopped. Cotal couldn\u2019t confirm that the agents in these spaces stopped, so they may still be running: alpha, beta."],
    ["agents-and-start", { autostart: "unknown", unconfirmed: ["alpha"] }, "The background service is stopped. Cotal couldn\u2019t check that automatic start is off, so it may start again by itself. Cotal couldn\u2019t confirm that the agents in these spaces stopped, so they may still be running: alpha."],
  ].map(([name, stopLeft, said]) => ({ name: `service-stopped-unconfirmed-${name}`, state: { installed: true, connected: true, signedIn: true, stopLeft }, act: async page => {
    await page.click("#view-settings");
    await page.click("#stop-service");
    await page.click("#service-confirm");
    await page.locator("#settings-panel").waitFor({ state: "hidden" });
  }, expect: async page => {
    await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
    assert.equal(await page.locator("#notice").isVisible(), true, "what is not confirmed stays on the screen");
    assert.equal(await page.locator("#notice").textContent(), said);
  } })),
  { name: "service-stop-distinct-hosts", state: { installed: true, connected: true, signedIn: true, confirmLines: [
    { id: "host:one", label: "space's agent host", kind: "host" },
    { id: "host:two", label: "space's agent host", kind: "host" },
  ] }, act: async page => {
    await page.click("#view-settings");
    await page.click("#stop-service");
    await page.locator("#service-confirmation").waitFor();
    assert.deepEqual(await page.locator("#service-confirm-agents li").allTextContents(), ["space's agent host", "space's agent host"]);
    await page.click("#service-confirm");
    await page.locator("#settings-panel").waitFor({ state: "hidden" });
  }, expect: async page => {
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [
      { op: "stop" },
      { op: "stop", confirm: true, agents: ["host:one", "host:two"] },
    ]);
  } },
  { name: "service-portrait-running", state: { installed: true, connected: true, signedIn: true, serviceAgents: ["alpha in Acme", "Acme's agent host"] }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
    assert.equal(await page.locator("#service-agents").textContent(), "Agents running now:");
    assert.deepEqual(await page.locator("#service-agent-names li").allTextContents(), ["alpha in Acme", "Acme's agent host"]);
    assert.equal(await page.locator("#stop-service").textContent(), "Stop");
    assert.equal(await page.locator("#start-service").textContent(), "Start");
    assert.equal(await page.locator("#stop-service").isVisible(), true);
    assert.equal(await page.locator("#start-service").count(), 1);
    assert.equal(await page.locator("#start-service").isVisible(), false);
    await page.click("#restart-service");
    const ask = page.locator("#service-manage-confirmation");
    assert.equal(await ask.getByRole("heading", { name: "Restart the background service?", exact: true }).count(), 1);
    assert.equal(await ask.locator("#service-manage-copy").textContent(), "Restarting can interrupt work in progress. Some agents may lose their conversation history. Agent hosts restart with the service. Affected agents and hosts:");
    assert.match(await page.locator("#service-manage-title").getAttribute("aria-describedby") ?? "", /\bservice-manage-copy\b/, "the focused heading points at its warning");
    assert.deepEqual(await ask.locator("li").allTextContents(), ["alpha in Acme", "Acme's agent host"]);
    assert.deepEqual(await ask.getByRole("button").allTextContents(), ["Restart", "Cancel"]);
    await page.click("#service-manage-cancel");
    assert.equal(await ask.isVisible(), false);
    await page.click("#restart-service");
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-manage-confirmation")?.hidden && document.querySelector("#service-portrait")?.textContent?.startsWith("Running"));
  }, expect: async page => {
    const sent = await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "restart"));
    assert.deepEqual(sent, [{ op: "restart", confirm: true, agents: ["alpha in Acme", "Acme's agent host"] }]);
    assert.equal(await page.locator("#service-manage-confirmation").isVisible(), false);
    assert.match(await page.locator("#service-portrait").textContent(), /^Running.*version/);
  } },
  ...["restart", "remove"].map(action => ({ name: `service-${action}-older-version`, state: { installed: true, connected: true, signedIn: true, platform: "linux", arch: "x64",
    servicePortrait: { availability: "running", version: "0.189.0", kind: "app", own: true, agents: ["writer in Acme", "reviewer in Acme"] },
    serviceManageFails: true, serviceManageCode: "LIFECYCLE_BLOCKED", serviceManageNative: "RESTART_ADMISSION_UNSUPPORTED",
    serviceManageMessage: `The background service is on an older version (0.189.0) that this app can't ${action} without stopping its agents. Nothing was changed, and its agents keep running.`,
  }, act: async page => {
    await page.click("#view-settings");
    await page.getByText("Running · version 0.189.0 · set up by this app.", { exact: true }).waitFor();
    await page.click(`#${action}-service`);
    assert.deepEqual(await page.locator("#service-manage-agents li").allTextContents(), ["writer in Acme", "reviewer in Acme"]);
    await page.click("#service-manage-confirm");
    await page.locator("#service-portrait").filter({ hasText: `this app can't ${action} without stopping its agents` }).waitFor();
  }, expect: async page => {
    for (const id of ["service-manage-confirmation", "service-manage-action", "restart-service", "remove-service", "stop-service", "start-service"]) {
      assert.equal(await page.locator(`#${id}`).isHidden(), true, id);
    }
    const op = action === "restart" ? "restart" : "remove-service";
    const sentence = `The background service is on an older version (0.189.0) that this app can't ${action} without stopping its agents. Nothing was changed, and its agents keep running.`;
    assert.equal(await page.locator("#service-portrait").textContent(), sentence);
    assert.deepEqual(await page.evaluate(op => window.__renderState.serviceRequests.filter(request => request.op === op), op), [
      { op, confirm: true, agents: ["writer in Acme", "reviewer in Acme"] },
    ]);
    await page.click("#view-connection");
    await page.click("#view-settings");
    assert.equal(await page.locator("#service-portrait").textContent(), "Running · version 0.189.0 · set up by this app.");
    assert.deepEqual(await page.locator("#service-agent-names li").allTextContents(), ["writer in Acme", "reviewer in Acme"]);
    assert.equal(await page.locator("#restart-service").isVisible(), true);
    assert.equal(await page.locator("#remove-service").isVisible(), true);
    await page.click(`#${action}-service`);
    await page.click("#service-manage-confirm");
    await page.getByText(sentence, { exact: true }).waitFor();
    assert.equal(await page.locator("#service-manage-action").isHidden(), true);
  } })),
  { name: "service-restart-no-agents", state: { installed: true, connected: true, signedIn: true, serviceStopped: true, explicitStop: true }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Stopped \u00b7 version 0.185.3 \u00b7 set up by this app.");
    assert.equal(await page.locator("#service-agents").textContent(), "No agents are running.");
    assert.equal(await page.locator("#start-service").textContent(), "Start");
    assert.equal(await page.locator("#start-service").isVisible(), true);
    assert.equal(await page.locator("#stop-service").isVisible(), false);
    await page.click("#restart-service");
    assert.equal(await page.locator("#service-manage-copy").textContent(), "No agents are running.");
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent?.startsWith("Running"));
  }, expect: async page => {
    assert.equal(await page.locator("#service-manage-confirmation").isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "restart")), [{ op: "restart", confirm: true, agents: [] }]);
  } },
  { name: "settings-agents-follow-status", state: { installed: true, connected: true, signedIn: true, serviceAgents: [] }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__pushStatus && document.querySelector("#service-agents")?.textContent === "No agents are running.");
    await page.evaluate(() => {
      window.__renderState.serviceAgents = ["reviewer in Acme"];
      window.__renderState.agents = [{ space: "acme-team", state: "read", agents: [{ name: "reviewer", state: "running", application: "codex", cwd: "/projects/acme", startedAt: new Date().toISOString() }] }];
      window.__pushStatus();
    });
    await page.locator("#service-agent-names").getByText("reviewer in Acme", { exact: true }).waitFor({ timeout: 5000 });
    await page.evaluate(() => {
      window.__renderState.serviceAgents = [];
      window.__renderState.agents = [];
      window.__pushStatus();
    });
    await page.waitForFunction(() => document.querySelector("#service-agents")?.textContent === "No agents are running.");
  } },
  { name: "settings-agents-coalesce-status", state: { installed: true, connected: true, signedIn: true, serviceAgents: [], holdNextServiceRead: true }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__pushStatus && window.__releaseServiceRead);
    for (const name of ["reviewer", "writer"]) {
      await page.evaluate(name => {
        window.__renderState.serviceAgents = [`${name} in Acme`];
        window.__renderState.agents = [{ space: "acme-team", state: "read", agents: [{ name, state: "running", application: "codex", cwd: "/projects/acme", startedAt: new Date().toISOString() }] }];
        window.__pushStatus();
      }, name);
      await page.waitForFunction(name => document.querySelector("#agent-list")?.textContent?.includes(name), name, { timeout: 5000 });
      assert.equal(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "service").length), 1);
    }
    await page.evaluate(() => window.__releaseServiceRead());
    await page.locator("#service-agent-names").getByText("writer in Acme", { exact: true }).waitFor({ timeout: 5000 });
    assert.deepEqual(await page.locator("#service-agent-names li").allTextContents(), ["writer in Acme"]);
    assert.equal(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "service").length), 2);
  } },
  { name: "service-restart-emptied", state: { installed: true, connected: true, signedIn: true, serviceAgents: ["alpha in Acme"], restartDropsAgents: true }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
    await page.click("#restart-service");
    await page.click("#service-manage-confirm");
    await page.getByText("No agents are running.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "restart").length), 1);
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-manage-confirmation")?.hidden);
  }, expect: async page => {
    assert.deepEqual(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "restart")), [
      { op: "restart", confirm: true, agents: ["alpha in Acme"] },
      { op: "restart", confirm: true, agents: [] },
    ]);
    assert.match(await page.locator("#service-portrait").textContent(), /^Running.*version/);
  } },
  { name: "service-remove-ask", state: { installed: true, connected: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] } }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
    assert.equal(await page.locator("#spaces-heading").textContent(), "Spaces using this computer (1)");
    await page.click("#remove-service");
    const ask = page.locator("#service-manage-confirmation");
    assert.equal(await ask.getByRole("heading", { name: "Remove the background service?", exact: true }).count(), 1);
    assert.match(await ask.locator("#service-manage-copy").textContent(), /The app and Cotal in the terminal stay available/);
    assert.equal(await ask.locator("li").count(), 0);
    assert.deepEqual(await ask.getByRole("button").allTextContents(), ["Remove", "Cancel"]);
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service is removed.");
  }, expect: async page => {
    assert.deepEqual(await page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op === "remove-service")), [{ op: "remove-service", confirm: true, agents: [] }]);
    await page.getByRole("button", { name: "Set up again", exact: true }).waitFor();
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#remove-service").isHidden(), true);
    assert.equal(await page.locator("#spaces-heading").textContent(), "Spaces using this computer (0)");
    await page.click("#service-manage-action");
    await page.waitForFunction(() => (window.__renderState.installRequests ?? 0) >= 1);
    assert.equal(await page.locator("#spaces-heading").textContent(), "Spaces using this computer (0)");
    assert.equal(await page.locator('[data-testid="connected-space-row"]').count(), 0);
  } },
  { name: "service-remove-not-set-up", state: { installed: true, connected: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] } }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Working");
    await page.click("#remove-service");
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service is removed." && document.querySelector("#service-manage-action")?.disabled === false);
  }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you", "right after Remove the pill needs the person");
    assert.notEqual(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
    assert.notEqual(await page.locator("#sidebar-status-word").textContent(), "Working");
  } },
  { name: "service-portrait-absent", state: { installed: true, connected: true, signedIn: true, servicePortrait: { availability: "absent", version: null, kind: null, own: false, agents: [] } }, act: page => page.click("#view-settings"), expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "No background service is set up.");
    await page.getByRole("button", { name: "Set up again", exact: true }).waitFor();
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#remove-service").isHidden(), true);
  } },
  { name: "service-portrait-unknown", state: { installed: true, connected: true, signedIn: true, servicePortrait: { availability: "running", version: null, kind: null, own: false, agents: [] } }, act: page => page.click("#view-settings"), expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version unknown \u00b7 we couldn't tell what set it up. This app can't restart or remove it.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Repair");
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#remove-service").isHidden(), true);
    assert.equal(await page.locator("#stop-service").isVisible(), false);
    assert.equal(await page.locator("#start-service").isVisible(), false);
  } },
  { name: "service-portrait-other", state: { installed: true, connected: true, signedIn: true, servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: false, agents: [] } }, act: page => page.click("#view-settings"), expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version 0.185.3 \u00b7 set up by another copy of Cotal. This app can't restart or remove it.");
    assert.equal(await page.locator("#service-agents").textContent(), "No agents are running.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Repair");
    assert.equal(await page.locator("#service-manage-action").isVisible(), true);
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#remove-service").isHidden(), true);
    assert.equal(await page.locator("#stop-service").isVisible(), false);
  } },
  { name: "service-unreadable-repair", state: {
    installed: true, connected: true, signedIn: true, serviceReadFails: true,
    repairPlan: { digest: "a".repeat(64), steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "app" }, found: "Another copy of the Cotal app runs the background service.", change: "Use this app for the background service." }] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service could not be read.");
    const action = page.locator("#service-manage-action");
    assert.equal(await action.isVisible(), true);
    assert.equal(await action.textContent(), "Repair", "the unreadable row offers Repair, not Check again");
    await action.click();
    await page.locator("#repair-panel:not([hidden])").waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#settings-panel").isHidden(), true);
    assert.match(await page.locator("#repair-steps").textContent(), /Another copy of the Cotal app runs the background service/);
    assert.equal(await page.locator("#repair-apply").textContent(), "Use this app");
  } },
  { name: "service-agents-check-once", state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: null },
    repairPlan: { digest: "b".repeat(64), steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "app" }, found: "Another copy of the Cotal app runs the background service.", change: "Use this app for the background service." }] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-agents")?.textContent === "The agents could not be read.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Check again");
    await page.click("#service-manage-action");
    await page.waitForFunction(() => document.querySelector("#service-manage-action")?.textContent === "Repair");
    assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).count(), 0);
    await page.click("#service-manage-action");
    await page.locator("#repair-panel:not([hidden])").waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#repair-apply").textContent(), "Use this app");
  } },
  { name: "service-busy-check-stays", state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, busy: true },
    repairPlan: { digest: "c".repeat(64), steps: [{ step: "service-owner", outcome: "cannot", action: "reinstall", found: "Cotal can't confirm the background service on this computer is the one it set up, so Repair won't change it. Download Cotal and install it again to replace the service." }] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service is busy." && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
    await page.click("#service-manage-action");
    await page.waitForFunction(() => (window.__renderState.serviceRequests ?? []).filter((request) => request.op === "service").length >= 2 && document.querySelector("#service-portrait")?.textContent === "The background service is busy." && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
    assert.equal(await page.locator("#repair-panel").isHidden(), true);
    await page.click("#service-manage-action");
    await page.waitForFunction(() => (window.__renderState.serviceRequests ?? []).filter((request) => request.op === "service").length >= 3 && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
  }, expect: async page => {
    assert.equal(await page.locator("#service-portrait").textContent(), "The background service is busy.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Check again");
    assert.equal(await page.locator("#repair-panel").isHidden(), true);
    assert.equal(await page.getByRole("button", { name: "Download installer", exact: true }).count(), 0);
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#remove-service").isHidden(), true);
  } },
  { name: "service-still-restarting-check-stays", state: {
    installed: true, connected: true, signedIn: true,
    serviceManageFails: true, serviceManageCode: "LIFECYCLE_BLOCKED", serviceManageNative: "LIFECYCLE_BLOCKED",
    serviceManageMessage: "The background service is still restarting.",
    serviceBusyAfterRestart: { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, busy: true },
    repairPlan: { digest: "d".repeat(64), steps: [{ step: "service-owner", outcome: "cannot", action: "reinstall", found: "Cotal can't confirm the background service on this computer is the one it set up, so Repair won't change it. Download Cotal and install it again to replace the service." }] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#restart-service")?.hidden === false);
    await page.click("#restart-service");
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service is still restarting." && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
    await page.click("#view-connection");
    await page.click("#view-settings");
    assert.equal(await page.locator("#service-portrait").textContent(), "The background service is still restarting.");
    assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).and(page.locator("#service-manage-action")).isVisible(), true);
    await page.click("#service-manage-action");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service is busy." && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
    assert.equal(await page.locator("#repair-panel").isHidden(), true);
    await page.click("#service-manage-action");
    await page.waitForFunction(() => (window.__renderState.serviceRequests ?? []).filter((request) => request.op === "service").length >= 3 && document.querySelector("#service-portrait")?.textContent === "The background service is busy." && document.querySelector("#service-manage-action")?.textContent === "Check again" && document.querySelector("#service-manage-action")?.disabled === false);
  }, expect: async page => {
    assert.equal(await page.locator("#repair-panel").isHidden(), true);
    assert.equal(await page.getByRole("button", { name: "Download installer", exact: true }).count(), 0);
    assert.equal(await page.locator("#service-manage-action").textContent(), "Check again");
    assert.equal(await page.locator("#service-portrait").textContent(), "The background service is busy.");
  } },
  { name: "service-agents-check-recovers", state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: null },
  }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-manage-action")?.textContent === "Check again");
    await page.evaluate(() => { window.__renderState.servicePortrait = { availability: "running", version: "0.185.3", kind: "app", own: true, agents: [] }; });
    await page.click("#service-manage-action");
    await page.waitForFunction(() => document.querySelector("#service-agents")?.textContent === "No agents are running.");
  }, expect: async page => {
    assert.equal(await page.locator("#restart-service").isVisible(), true);
    assert.equal(await page.locator("#stop-service").isVisible(), true);
    assert.equal(await page.locator("#service-manage-action").isHidden(), true);
    assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).count(), 0);
  } },
  { name: "service-identity-unread", state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null },
  }, act: page => page.click("#view-settings"), expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "We couldn't tell what set it up.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Repair");
    assert.equal(await page.locator("#restart-service").isHidden(), true);
    assert.equal(await page.locator("#stop-service").isVisible(), false);
  } },
  { name: "service-restart-still-on", state: {
    installed: true, connected: true, signedIn: true, serviceManageFails: true, serviceManageNative: "RESTART_FAILED",
    serviceManageMessage: "The background service could not be restarted. Automatic start is still on.",
  }, act: async page => { await page.click("#view-settings"); await page.click("#restart-service"); await page.click("#service-manage-confirm"); }, expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service could not be restarted. Automatic start is still on.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Repair");
    assert.equal(await page.locator("#start-service").isVisible(), false);
  } },
  { name: "service-restart-automatic-off", state: {
    installed: true, connected: true, signedIn: true, serviceManageFails: true, serviceManageNative: "RESTART_STOPPED",
    serviceManageMessage: "The background service could not be restarted. Automatic start is off.",
  }, act: async page => { await page.click("#view-settings"); await page.click("#restart-service"); await page.click("#service-manage-confirm"); }, expect: async page => {
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "The background service could not be restarted. Automatic start is off.");
    assert.equal(await page.locator("#service-manage-action").textContent(), "Start service");
  } },
  { name: "service-restart-host", state: { installed: true, connected: true, signedIn: true, serviceAgents: ["Acme's agent host"] }, act: async page => {
    await page.click("#view-settings");
    await page.click("#restart-service");
  }, expect: async page => {
    assert.equal(await page.locator("#service-manage-copy").textContent(), "These agent hosts stop, and they start again with the background service:");
    assert.deepEqual(await page.locator("#service-manage-agents li").allTextContents(), ["Acme's agent host"]);
  } },
  { name: "service-restart-distinct-hosts", state: { installed: true, connected: true, signedIn: true, servicePortrait: {
    availability: "running", version: "0.185.3", kind: "app", own: true, identityKnown: true,
    agents: ["space's agent host", "space's agent host"],
    lines: [
      { id: "host:one", label: "space's agent host", kind: "host" },
      { id: "host:two", label: "space's agent host", kind: "host" },
    ],
  } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#restart-service");
    assert.equal(await page.locator("#service-manage-copy").textContent(), "These agent hosts stop, and they start again with the background service:");
    assert.deepEqual(await page.locator("#service-manage-agents li").allTextContents(), ["space's agent host", "space's agent host"]);
    await page.click("#service-manage-confirm");
    await page.waitForFunction(() => document.querySelector("#service-manage-confirmation")?.hidden);
  }, expect: async page => {
    assert.deepEqual(await page.evaluate(() => window.__renderState.serviceRequests.filter((request) => request.op === "restart")), [
      { op: "restart", confirm: true, agents: ["host:one", "host:two"] },
    ]);
  } },
  { name: "service-row-stopped-start", state: { installed: true, connected: true, signedIn: true, serviceStopped: true, explicitStop: true }, act: async page => {
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Stopped \u00b7 version 0.185.3 \u00b7 set up by this app.");
    assert.equal(await page.locator("#start-service").isVisible(), true);
    await page.click("#start-service");
    await page.waitForFunction(() => document.querySelector("#service-portrait")?.textContent === "Running \u00b7 version 0.185.3 \u00b7 set up by this app.");
  }, expect: async page => {
    assert.ok((await page.evaluate(() => window.__renderState.powerRequests ?? [])).some(request => request.op === "start"));
    assert.equal(await page.locator("#stop-service").isVisible(), true);
    assert.equal(await page.locator("#restart-service").isVisible(), true);
    assert.equal(await page.locator("#remove-service").isVisible(), true);
  } },
  ...[
    ["takeover", { step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "app" }, found: "Another copy of the Cotal app runs the background service.", change: "Use this app for the background service." }, "Use this app", "Another copy of the Cotal app runs the background service."],
    ["newer", { step: "service-owner", outcome: "cannot", action: "update", found: "A newer copy of Cotal runs the background service. Update this app, then repair again." }, "Check for updates", "Update this app"],
    ["unverified", { step: "service-owner", outcome: "cannot", action: "reinstall", found: "Cotal can't confirm the background service on this computer is the one it set up, so Repair won't change it. Download Cotal and install it again to replace the service." }, "Download installer", "Download Cotal and install it again"],
  ].map(([name, step, label, sentence], index) => ({ name: `service-repair-${name}`, state: {
    installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: false, agents: [] },
    repairPlan: { digest: String(index + 1).repeat(64), steps: [step] },
  }, act: async page => {
    await page.click("#view-settings");
    await page.locator("#service-manage-action", { hasText: "Repair" }).click();
    await page.locator("#repair-panel:not([hidden])").waitFor();
  }, expect: async page => {
    assert.match(await page.locator("#repair-steps").textContent(), new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`)));
    assert.equal(await page.locator("#repair-apply").textContent(), label);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests ?? []), []);
    assert.deepEqual(await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op !== "service")), []);
    if (name === "takeover") assert.match(await page.locator("#repair-consent").textContent(), /moves it to this app/);
  } })),
  { name: "surface-service-stopped", state: { installed: true, signedIn: true, serviceStopped: true, stoppedByYou: true, account: { mode: "account", hostSupport: "supported", spaces: [] } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-description").textContent(), "Start it to manage agents on this computer.");
    assert.equal(await page.locator("#footer-note").isHidden(), true);
  } },
  // A daemon that answers is not an account. A Manager that is still starting stays Starting.
  { name: "surface-starting-manager", state: { installed: true, managers: [{ space: "acme-team", state: "starting", reason: "Synthetic Manager is still starting." }] }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is starting");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "waiting");
    assert.notEqual(await page.evaluate(() => window.__renderState.nativeConnection?.label), "Working");
  } },
  // An intentional stop publishes its word and dot before any account frame exists.
  { name: "surface-stopped-no-account", state: { installed: true, serviceStopped: true, stoppedByYou: true }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "The background service is stopped");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
    assert.equal(await page.evaluate(() => window.__renderState.nativeConnection?.label), "Needs you");
  } },
  // A sign-out frame follows an account. The window must not keep saying Connected from memory.
  { name: "surface-signed-out-after-account", state: { installed: true, account: { mode: "account", hostSupport: "supported", spaces: [] } }, act: async page => {
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Working");
    await page.evaluate(() => { window.__renderState.signedOut = true; window.__pushStatus(); });
  }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is not set up");
  } },
  { name: "surface-not-set-up", state: { signedIn: true, installed: true, missingAfterSignIn: true, account: { mode: "account", hostSupport: "supported", spaces: [] } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is not set up");
  } },
  { name: "spaces-review-summary", state: { installed: true, signedIn: true, connected: true, agents: [],
    account: { mode: "account", idpUrl: "https://cloud.cotal.ai/api/auth", sub: "member-one", hostSupport: "supported", spaces: [
      { space: "acme-team", desired: true, observed: "connected", machineService: "approval-pending" },
      { space: "research", desired: false, observed: "not-requested", removal: { state: "failed" } },
      { space: "removed", desired: false, observed: "removed on this computer" },
    ] },
  }, expect: async page => {
    const using = page.getByTestId("connected-space-row"), review = page.getByTestId("review-space-row");
    assert.equal(await page.locator("#spaces-heading").innerText(), "Spaces using this computer (1)");
    assert.equal(await using.locator(".space-word").innerText(), "Working");
    assert.equal(await using.locator(".space-state").textContent(), "Connected. Sharing computer status needs owner approval.");
    assert.doesNotMatch(await page.locator("main").innerText(), /agents.*keep running/i);
    assert.equal(await page.locator("#connection-title").textContent(), "1 space needs review");
    assert.equal(await page.locator("#sidebar-status-word").innerText(), "Needs you");
    assert.deepEqual(await review.locator("button").allTextContents(), ["Repair"]);
    assert.equal(await page.getByTestId("other-space-row").count(), 1);
    await page.click("#open-row");
    assert.equal(await review.evaluate(el => el === document.activeElement), true);
    await page.evaluate(() => { window.__renderState.account.spaces[1].removal.state = "running"; window.__pushStatus(); });
    await review.getByRole("status").waitFor();
    assert.equal(await review.locator("button").count(), 0);
    assert.equal(await page.locator("#open-row").isVisible(), false);
    await page.evaluate(() => { window.__renderState.account.spaces.splice(1, 1); window.__pushStatus(); });
    await review.waitFor({ state: "detached" });
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
    assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["register-again", "space-intent", "setup", "service-disconnect", "repair-apply"].includes(op))), []);
  } },
  { name: "spaces-review-geometry", state: { installed: true, signedIn: true, connected: true,
    account: { mode: "account", idpUrl: "https://cloud.cotal.ai/api/auth", sub: "member-one", hostSupport: "supported", spaces: [
      { space: "acme-team", desired: true, observed: "connected" },
      { space: "research", desired: true, observed: "approval-pending" },
      { space: "team-with-two-actions", desired: true, observed: "connected", lastRefusal: "local removal could not stop the space; inspect daemon status" },
      { space: "unfinished-removal", desired: false, observed: "not-requested", removal: { state: "failed" } },
      { space: "other-team", desired: false, observed: "removed on this computer" },
    ] },
  }, expect: async page => {
    assert.equal(await page.locator("#spaces-heading").innerText(), "Spaces using this computer (3)");
    assert.equal(await page.getByTestId("connected-space-row").count(), 3);
    assert.equal(await page.locator('#connected-spaces [data-space="acme-team"] .space-word').innerText(), "Working");
    assert.equal(await page.locator('#connected-spaces [data-space="research"] .space-word').innerText(), "Reconnecting");
    assert.deepEqual(await page.locator('#connected-spaces [data-space="team-with-two-actions"] button').allTextContents(), ["Check again", "Remove"]);
    assert.deepEqual(await page.getByTestId("review-space-row").locator("button").allTextContents(), ["Repair"]);
    assert.deepEqual(await page.getByTestId("other-space-row").locator("button").allTextContents(), ["Add"]);
    assert.deepEqual(await page.evaluate(spaceRowReadability), []);
    assert.deepEqual(await page.evaluate(rowGroupGeometry), []);
    assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["space-intent", "setup", "service-disconnect", "repair-apply"].includes(op))), []);
  } },
  // Every space refused. The names have different widths, and one label is a single token longer than the row.
  { name: "spaces-card-geometry", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, catalogSpaces: [
    { space: "cotal-cloud", label: "Cotal Cloud", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_cloud", kind: "team", role: "owner" },
    { space: "personal-space", label: "Personal space", mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_personal", kind: "personal", role: "owner" },
    { space: "long-space", label: `Organization / engineering / projects / 1 / ${"long-unbroken-label".repeat(5)}`, mode: "user", idp: "https://cloud.cotal.ai/api/auth", catalogId: "sp_long", kind: "team", role: "owner" },
  ], account: { mode: "account", hostSupport: "supported", spaces: ["cotal-cloud", "personal-space", "long-space"].map(space => ({ space, desired: true, observed: "connected", lastRefusal: "The local space connection is held by https://cloud.cotal.ai/api/auth." })) } }, expect: spacesCardGeometry },
  { name: "surface-both-refused", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: ["acme-team", "research"].map(space => ({ space, desired: true, observed: "connected", lastRefusal: "This space is set up under another sign-in on this computer." })) } }, expect: async page => {
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#connection-title").textContent(), "Can't connect to your spaces");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "problem");
  } },
  // A launch-ready row (its Manager answers, no saved refusal) whose registration was lost asks for Repair. It must not be drawn in the connected green.
  { name: "repair-row-connected", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] }, statusFields: { serviceIdentityRepair: [{ space: "acme-team" }] } }, expect: async page => {
    const row = page.locator('[data-testid="connected-space-row"]');
    await row.first().waitFor();
    assert.equal(await row.first().locator("small").last().textContent(), "This computer's registration in this space was lost. Repair registers it again.");
    assert.deepEqual(await row.first().locator("button").allTextContents(), ["Repair", "Remove"]);
    const tone = await row.first().evaluate(el => {
      const probe = document.createElement("span"); probe.style.color = "var(--green)"; document.body.append(probe);
      const green = getComputedStyle(probe).color; probe.remove();
      return { green, text: getComputedStyle(el.querySelector(".space-state")).color, dot: getComputedStyle(el.querySelector(".dot")).backgroundColor, dotClass: el.querySelector(".dot").className };
    });
    assert.notEqual(tone.text, tone.green, "the sentence that asks for Repair is not in the connected green");
    assert.notEqual(tone.dot, tone.green, "the dot of a row that asks for Repair is not the connected green");
    assert.doesNotMatch(tone.dotClass, /\bconnected\b/);
  } },
  // Two launch-ready rows ask for a registration repair beside one that needs nothing: the sidebar word and the headline stay Connected, the description points at the rows.
  { name: "repair-rows-connected-two", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: ["acme-team", "research", "docs"].map(space => ({ space, desired: true, observed: "connected" })) }, statusFields: { serviceIdentityRepair: [{ space: "acme-team" }, { space: "research" }] } }, expect: async page => {
    await page.locator('[data-testid="connected-space-row"]').first().waitFor();
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.equal(await page.locator("#sidebar-status-dot").getAttribute("data-tone"), "ok");
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
    assert.equal(await page.locator("#connection-description").textContent(), "2 spaces below need a repair.");
  } },
  { name: "windows-deferred-space-reconnecting", state: { platform: "win32", installed: true, signedIn: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "acme-team", desired: true, observed: "refused", lastRefusal: "The installed release takes effect the next time the background service starts.", windowsActivationDeferred: true },
  ] } }, expect: async page => {
    const row = page.locator('#connected-spaces [data-space="acme-team"]');
    assert.doesNotMatch(await row.textContent(), /takes effect|next time|wait/i);
    assert.equal(await row.locator(".space-state").textContent(), "Cotal is updating this space. It connects again by itself.");
    assert.equal(await row.locator(".space-word").textContent(), "Reconnecting");
    assert.equal(await row.locator("button").count(), 1);
    assert.equal(await row.locator("button", { hasText: /^Remove$/ }).isVisible(), true);
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Reconnecting");
  } },
  { name: "welcome", state: {} },
  { name: "four-steps", state: {}, expect: async page => assert.equal(await page.locator('#connection-view #journey li').count(), 4) },
  { name: "link", state: { link } },
  // A link to a space this account cannot reach says so, and the app connects nothing until the person presses Connect this computer.
  ...[
    ["one-other-space", {}, "Acme team"],
    ["only-a-personal-space", { personal: true }, "Acme team"],
    ["two-spaces", { multiple: true }, undefined],
  ].map(([name, extra, selected]) => ({
    name: `linked-space-unavailable-${name}`,
    state: { link: "cotal://connect?idp=https%3A%2F%2Fcloud.cotal.ai%2Fapi%2Fauth&space=sp_missing", ...extra },
    act: signIn,
    expect: async page => {
      const held = await page.locator("#space").inputValue();
      const notice = (await page.locator("#notice").textContent()).trim();
      const sentence = selected
        ? `The requested space is not available to this account, so ${selected} is selected instead. Ask the requested space's owner for access, then open the link again.`
        : "The requested space is not available to this account. Ask its owner for access, then refresh spaces.";
      assert.equal(notice, sentence, `the select held ${JSON.stringify(held)}`);
      assert.equal(await page.locator("#notice").isVisible(), true);
      assert.equal(await page.locator("#connected-panel").isHidden(), true, "nothing is connected");
      assert.equal(await page.evaluate(() => window.__renderState.setupRequests ?? []).then(rows => rows.length), 0, "no setup was requested");
      if (selected) {
        assert.equal(await page.locator("#space option:checked").textContent(), selected, "the list shows the other space");
        const inNotice = /, so (.+) is selected instead\. /.exec(notice)?.[1];
        const description = (await page.locator("#connection-description").textContent()).trim();
        const inStage = /^Connect this computer to (?:your personal space, )?(.+)\. You can add it to other spaces afterwards\.$/.exec(description)?.[1];
        assert.ok(inNotice && inStage, `both sentences name a space: notice ${JSON.stringify(notice)}, connect stage ${JSON.stringify(description)}`);
        assert.equal(inNotice, inStage, "the notice and the connect stage name the same space");
        assert.equal(await page.locator("#connect").isVisible(), true);
        assert.equal(await page.locator("#connect").isEnabled(), true, "Connect this computer is the one button");
      } else {
        assert.equal(held, "", "nothing is selected");
        assert.equal(await page.locator("#space-panel").isVisible(), true, "the list is offered");
      }
    },
  })),
  // An account the app manages from the finished list never shows the connect stage, so the selection there is silent too.
  ...[
    ["one-other-space", {}],
    ["only-a-personal-space", { personal: true }],
  ].map(([name, extra]) => ({
    name: `linked-space-unavailable-supported-account-${name}`,
    state: { link: "cotal://connect?idp=https%3A%2F%2Fcloud.cotal.ai%2Fapi%2Fauth&space=sp_missing", accountAfterLogin: { idpUrl: "https://cloud.cotal.ai/api/auth", sub: "account-owner", mode: "account", hostSupport: "supported", spaces: [] }, ...extra },
    act: async page => { await page.click("#login"); await page.locator("#connected-panel:not([hidden])").waitFor(); },
    expect: async page => {
      const notice = (await page.locator("#notice").textContent()).trim();
      assert.equal(notice, "The requested space is not available to this account. Ask its owner for access, then open the link again.");
      assert.equal(await page.locator("#notice").isVisible(), true, "the notice is on screen");
      assert.equal(await page.evaluate(() => window.__renderState.setupRequests ?? []).then(rows => rows.length), 0, "no setup was requested");
      await page.click("#another-space");
      await page.locator("#space").waitFor();
      assert.equal(await page.locator("#space").inputValue(), "", "adding a space never preselects another space");
      assert.equal(await page.locator("#space option:checked").textContent(), "Choose a space");
    },
  })),
  { name: "custom-host", state: {}, act: page => page.click("#other-host") },
  { name: "custom-host-back-to-cloud", state: {}, act: async page => { await page.click("#other-host"); await page.getByRole("button", { name: "Use Cotal Cloud", exact: true }).click(); }, expect: async page => {
    assert.equal(await page.locator("#custom-host").isHidden(), true, "the host field closes");
    assert.equal(await page.locator("#login").textContent(), "Continue with Cotal Cloud");
    assert.equal(await page.locator("#other-host").isVisible(), true, "another host can be chosen again");
    await page.click("#login");
    await page.waitForFunction(() => window.__renderState.loginRequests?.some(request => request.idp === "https://cotal.cloud/api/auth"));
  } },
  ...[
    ["damaged", "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer."],
    ["cloud-retry", "Cotal Cloud refused this computer. Cotal asks again by itself."],
    ["empty", undefined],
  ].map(([kind, message]) => {
    const account = {
      idpUrl: "https://cloud.cotal.ai/api/auth", sub: "account-owner", mode: "account", spaces: [],
      hostSupport: kind === "damaged" ? "unknown" : "supported",
      ...(kind === "damaged" ? {} : { machineId: "fixture-machine" }),
      ...(message === undefined ? {} : { message }),
      ...(kind === "cloud-retry" ? { cloud: { state: "retrying", reason: "refused", notice: message } } : {}),
    };
    return {
      name: `settings-account-message-${kind}`,
      state: { installed: true, signedIn: true, empty: true, account: { ...account, accounts: [account] } },
      act: page => page.click("#view-settings"),
      expect: async page => {
        const paragraph = page.locator("#settings-account-message");
        assert.equal(await paragraph.textContent(), message ?? "");
        assert.equal(await paragraph.isHidden(), message === undefined);
        if (message) assert.equal((await page.locator("body").innerText()).split(message).length - 1, 1);
      },
    };
  }),
  (() => {
    const message = "Cotal Cloud refused this computer. Cotal asks again by itself.";
    const cloud = "https://cloud.cotal.ai/api/auth", other = "https://other.example/api/auth";
    const account = (idpUrl, extra) => ({ idpUrl, sub: "account-owner", mode: "account", spaces: [], hostSupport: "supported", machineId: "fixture-machine", ...extra });
    const accounts = [account(cloud, { message, cloud: { state: "retrying", reason: "refused", notice: message } }), account(other)];
    return {
      name: "settings-account-message-two-accounts",
      state: { installed: true, signedIn: true, empty: true, signedInProviders: [cloud, other], account: { ...accounts[0], accounts } },
      act: page => page.click("#view-settings"),
      expect: async page => {
        const paragraph = page.locator("#settings-account-message"), picker = page.locator("#settings-account-picker");
        for (const [provider, shown] of [[cloud, message], [other, ""], [cloud, message]]) {
          await picker.selectOption(provider);
          assert.equal(await paragraph.textContent(), shown, `the sentence belongs to ${provider}`);
          assert.equal(await paragraph.isHidden(), shown === "");
        }
      },
    };
  })(),
  { name: "settings-before-sign-in-tray", state: {}, act: page => page.evaluate(() => window.__emitTauri("desktop-open-settings", null)), expect: async page => {
    assert.equal(await page.locator("#settings-panel").isVisible(), true, "the tray's Settings opens Settings before sign-in");
    assert.match(await page.locator("#settings-versions").textContent(), /^App /);
    assert.equal(await page.locator("#service-log").isVisible(), true, "the service log is reachable before sign-in");
    assert.equal(await page.locator("#settings-account").textContent(), "No account selected");
    assert.equal(await page.locator("#settings-spaces").isHidden(), true);
    assert.equal(await page.locator("#settings-signout").isDisabled(), true);
    assert.equal(await page.locator("#settings-disconnect").isDisabled(), true);
    await page.locator("#view-connection").click();
    assert.equal(await page.locator("#settings-panel").isHidden(), true);
    assert.equal(await page.locator("#sign-in-panel").isVisible(), true, "Connection returns to Welcome");
  } },
  { name: "settings-before-sign-in-sidebar", state: {}, act: page => page.click("#view-settings"), expect: async page => {
    assert.equal(await page.locator("#settings-panel").isVisible(), true, "sidebar Settings opens before sign-in");
    await page.locator("#service-log summary").click();
    await page.locator("#refresh-log").click();
    await page.waitForFunction(() => (window.__renderState.logReads ?? 0) > 0);
  } },
  { name: "welcome-not-installed-quiet", state: {}, expect: async page => {
    assert.equal(await page.locator("#recovery-panel").isHidden(), true, "before the first sign-in a missing service is not a problem");
    assert.equal(await page.locator("#sign-in-panel").isVisible(), true);
  } },
  // Start service shows the service's latest phase while it runs, and leaves no step spinning once it answers.
  { name: "start-service-progress-clears", state: { installed: true, serviceStopped: true, stoppedByYou: true, startHold: true },
    act: page => page.click("#recover"),
    expect: async page => {
      await page.waitForFunction(() => typeof window.__releaseStart === "function");
      assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you", "Start is not proof that the service is running");
      assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "start" }]);
      await page.evaluate(() => window.__releaseStart());
      await page.waitForFunction(() => document.querySelector("#recovery-panel")?.hidden === true);
      assert.equal(await page.locator("#sign-in-panel").isVisible(), true, "the started service returns to Welcome");
      assert.equal(await page.locator("#setup-progress").isHidden(), true, "no step keeps spinning after the service started");
    } },
  { name: "service-start-from-stopped", state: { installed: true, serviceStopped: true, stoppedByYou: true, connected: true, signedIn: true, startStatusHold: true }, act: page => page.click("#recover"), expect: async page => {
    await page.waitForFunction(() => typeof window.__releaseStartStatus === "function");
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Needs you");
    assert.equal(await page.locator("#footer-note").isHidden(), true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "start" }]);
    await page.evaluate(() => window.__releaseStartStatus());
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Working");
    assert.equal(await page.locator("#service-start-result").isHidden(), true);
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads), 1);
  } },
  { name: "sign-in-service-progress-clears", state: { waiting: true, installProgress: ["verifying the recorded installation and owned task before startup"] }, act: page => page.click("#login"), expect: async page => {
    await page.locator("#approval").waitFor();
    assert.equal(await page.locator("#setup-progress").isHidden(), true, "no service step keeps spinning while sign-in waits");
  } },
  { name: "service-start-coded-conflict", state: { installed: true, serviceStopped: true, stoppedByYou: true, connected: true, signedIn: true, startRefusal: { code: "CONFLICT", message: "The owned task is disabled; startup did not enable it." } }, act: page => page.click("#recover"), expect: async page => {
    await page.getByRole("button", { name: "Repair", exact: true }).waitFor({ timeout: 3500 });
    assert.equal(await page.locator("#connection-title").textContent(), "Something on this computer needs fixing");
    assert.equal(await page.locator("#refusal-detail").textContent(), "CONFLICT\nThe owned task is disabled; startup did not enable it.");
    assert.equal(await page.locator("#service-start-result").isHidden(), true);
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "start" }]);
  } },
  ...["stopped", "running", "unreadable", "unknown"].map(outcome => ({ name: outcome === "stopped" ? "service-start-unconfirmed" : `service-start-unconfirmed-${outcome}`, state: { installed: true, serviceStopped: true, stoppedByYou: true, startRefusal: { code: outcome === "unknown" ? "OPERATION_UNKNOWN" : "DAEMON_LOST" }, connected: true, signedIn: true }, act: page => page.click("#recover"), expect: async page => {
    await page.locator("#service-start-result").waitFor();
    assert.equal(await page.locator("#service-start-result p").textContent(), "Cotal couldn't confirm that the background service started.");
    assert.equal(await page.getByRole("button", { name: "Start service", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads ?? 0), 0);
    await page.evaluate(value => {
      if (value === "running") window.__renderState.serviceStopped = false;
      if (value === "unreadable") window.__renderState.powerStatusUnavailable = true;
    }, outcome);
    await page.locator("#service-start-result").waitFor({ state: "hidden", timeout: 6000 });
    assert.equal(await page.evaluate(() => window.__renderState.powerStatusReads), 1);
    assert.deepEqual(await page.evaluate(() => window.__renderState.powerRequests), [{ op: "start" }]);
    if (outcome === "stopped" || outcome === "unknown") await page.getByRole("button", { name: "Start service", exact: true }).waitFor();
    if (outcome === "running") assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    if (outcome === "unreadable") await page.getByRole("button", { name: "Repair", exact: true }).waitFor();
  } })),
  { name: "welcome-service-stopped", state: { serviceStopped: true }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "The background service is not running");
    assert.equal(await page.locator("#recover").textContent(), "Start service");
    await page.locator("#recover").click();
    await page.waitForFunction(() => document.querySelector("#recovery-panel")?.hidden === true);
    assert.equal(await page.locator("#sign-in-panel").isVisible(), true, "the started service returns to Welcome");
  } },
  { name: "waiting", state: { waiting: true }, act: page => page.click("#login") },
  ...[1, 2].map(browserFailureAt => ({
    name: `approval-browser-${browserFailureAt === 1 ? "auto" : "manual"}-failure`,
    state: { waiting: true, platform: "linux", browserFailureAt },
    act: async page => {
      await page.click("#login");
      if (browserFailureAt === 2) await page.click("#open-approval");
      await page.waitForFunction(attempt => window.__renderState.browserOpens === attempt, browserFailureAt);
    },
    expect: async page => {
      assert.equal(await page.locator("#approval").isVisible(), true, "browser failure must not hide the pending approval");
      assert.equal(await page.locator("#approval-code").textContent(), "WDJB-MJHT");
      assert.match(await page.locator("#approval-expiry").textContent(), /^Expires in /);
      assert.equal(await page.locator("#approval-browser-help").isVisible(), true);
      assert.equal(await page.locator("#approval-link").textContent(), "https://cloud.cotal.ai/device?user_code=WDJB-MJHT");
      await page.getByRole("button", { name: "Copy link" }).click();
      assert.equal(await page.evaluate(() => window.__renderState.clipboard), "https://cloud.cotal.ai/device?user_code=WDJB-MJHT");
      assert.equal(await page.locator("#recovery-panel").isHidden(), true);
    },
  })),
  { name: "signed-in", state: {}, act: signIn },
  { name: "spaces", state: { multiple: true }, act: signIn },
  { name: "personal", state: { multiple: true, personal: true }, act: signIn },
  { name: "add-space", state: { installed: true, signedIn: true, connected: true, multiple: true }, act: async page => { await page.click('#another-space'); await page.selectOption('#space', 'research'); } },
  { name: "add-space-with-unreachable-peer", state: { installed: true, signedIn: true, connected: true, multiple: true, connecting: true,
    account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "unreachable" }] } },
  act: async page => {
    await page.click("#another-space");
    await page.selectOption("#space", "research");
    const add = page.locator("#connect");
    assert.equal(await add.isEnabled(), true);
    await add.click();
    await page.waitForFunction(() => typeof window.__advanceSetup === "function", null, { timeout: 5000 });
  } },
  { name: "add-space-while-offline", state: { installed: true, signedIn: true, connected: true, multiple: true, connecting: true,
    account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "offline" }] } },
  act: async page => {
    await page.click("#another-space");
    await page.selectOption("#space", "research");
    const add = page.locator("#connect");
    assert.equal(await add.isDisabled(), true);
    await add.evaluate(button => button.click());
    assert.equal(await page.evaluate(() => typeof window.__advanceSetup), "undefined");
  } },
  { name: "add-space-held-status", state: { installed: true, signedIn: true, connected: true, multiple: true, keepLongTimers: true },
    feedbackTarget: { selector: "#connect", op: "setup" }, act: async page => {
    await page.click("#another-space");
    await page.locator('#space:enabled').waitFor();
    await closeStatusWatch(page);
    await page.evaluate(() => { window.__renderState.holdSelectionStatus = true; });
    await showDesktop(page);
    await page.waitForFunction(() => typeof window.__releaseSelectionStatus === "function", null, PRESS_READ);
    const reads = await page.evaluate(() => window.__renderState.statusRequests);
    await page.selectOption("#space", "research");
    assert.equal(await page.evaluate(() => window.__renderState.statusRequests), reads, "choosing an addable space starts no second read");
  }, expect: async page => {
    assert.equal(await page.locator("#connect").innerText(), "Add to Research");
    assert.equal(await page.locator("#connect").isEnabled(), true, "known addable space must not wait for global status");
    await page.evaluate(() => { window.__renderState.holdSelectionStatus = false; window.__releaseSelectionStatus(); });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await page.locator("#space").inputValue(), "research");
    assert.equal(await page.locator("#connect").isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["space-intent", "setup"].includes(op))), []);
  } },
  ...[true, false].map(phase => ({ name: phase ? "connector-repair-progress" : "connector-repair-old-daemon", state: {
    installed: true, signedIn: true, connected: true,
    managers: [{ space: "acme-team", state: "starting", hostingIntent: true, ...(phase ? { startupPhase: { kind: "connector-repair", startedAt: new Date(Date.now() - 5000).toISOString() } } : {}) }],
  }, expect: async page => {
    if (!phase) {
      assert.notEqual(await page.locator("#connection-description").textContent(), "Updating agent app connectors for acme-team");
      return;
    }
    // A Manager still starting cannot stand behind "Your agents keep running.", so the per-step line takes its place under the title.
    assert.equal(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.equal(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.equal(await page.locator("#connection-description").textContent(), "Updating agent app connectors for acme-team");
    assert.equal(await page.locator("#connection-wait-time").isVisible(), false, "no timer while the word is Working");
    assert.equal(await page.getByRole("button", { name: "Repair", exact: true }).count(), 0);
    await page.evaluate(() => {
      window.__renderState.managers = [{ space: "acme-team", state: "refused", hostingIntent: true, startupFailure: "connector-generation-mismatch" }];
      window.__pushStatus();
    });
    await page.getByRole("button", { name: "Repair", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Repair", exact: true }).count(), 1);
    assert.equal(await page.locator("#connection-wait-time").isVisible(), false);
  } })),
  { name: "connecting", state: { connecting: true }, act: connect },
  { name: "other-installation", state: { otherInstallation: true }, act: connect, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service");
    assert.equal(await page.locator("#recover").textContent(), "Repair", "Repair, not a setup that cannot succeed, is the one button");
    assert.equal(/\/|`/.test(await page.locator("#refusal-detail").textContent()), false, "Details shows no command line");
  } },
  { name: "ready", state: {}, act: connect },
  { name: "later-open", state: { installed: true, signedIn: true, connected: true }, expect: async page => assert.equal(await page.locator("#journey").isVisible(), false) },
  { name: "no-application", state: { noApp: true }, act: connect },
  { name: "no-application-opens-apps", state: { noApp: true, trackConnectorRecovery: true, trackAppNavigation: true }, prepare: connect, act: async page => {
    await page.getByRole("button", { name: "Set up agent apps", exact: true }).click();
    await page.locator("#app-list .app-row").first().waitFor();
  }, expect: async page => {
    assert.equal(await page.locator("#view-apps").getAttribute("aria-selected"), "true");
    const before = await page.evaluate(() => {
      window.__renderState.connectorReply = { space: "another-space", state: "connected" };
      return window.__renderState.connectorChecks?.length ?? 0;
    });
    await page.click("#view-connection");
    await page.waitForFunction(count => (window.__renderState.connectorChecks?.length ?? 0) > count, before);
    assert.deepEqual(await page.locator("#recovery-panel button:visible").allTextContents(), ["Set up agent apps"]);
    assert.equal(await page.evaluate(() => window.__renderState.connectionActions.filter(action => action === "setup").length), 1);
  } },
  { name: "sessions-active", state: { setupError: "SEATS_ACTIVE" }, act: connect },
  { name: "expired", state: { expired: true }, act: page => page.click("#login"), expect: async page => assert.equal(await page.locator("#recover .icon-spinner").count(), 0) },
  { name: "declined", state: { loginError: "DENIED" }, act: page => page.click("#login") },
  { name: "offline", state: { installed: true, signedIn: true, offline: true } },
  { name: "service-not-answering", state: { installNotAnswering: true }, act: signIn, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "The background service has not started");
    assert.equal(await page.locator("#connection-description").textContent(), "Cotal asked the background service on this computer to start, and it has not answered. Repair checks why and fixes what it can.");
    assert.equal(await page.locator("#recover").textContent(), "Repair");
    assert.equal(await page.locator("#refusal-detail").textContent(), "DEPENDENCY_UNAVAILABLE (NOT_ANSWERING)\nCotal asked the background service on this computer to start, and it did not answer within 15 seconds. It refused to start: the native daemon source names another installation; startup refused\nNext: choose Repair.");
  } },
  // The service is killed while sign-in waits on it: say so, and clear once it answers again.
  { name: "sign-in-service-lost", state: { installed: true, loginLost: true }, act: page => page.click("#login"), expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "The background service stopped");
    assert.equal(await page.locator("#connection-description").textContent(), "The background service stopped before Cotal could confirm the result. Repair checks what changed and starts the service again if needed.");
    assert.equal(await page.locator("#recover").textContent(), "Repair");
    assert.ok(!(await page.locator("body").textContent()).includes("cotal daemon"), "no CLI is offered to a desktop user");
    await page.evaluate(() => window.__pushStatus());
    await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent !== "The background service stopped");
    assert.equal(await page.locator("#details").isHidden(), true, "the stopped-service details clear when it answers again");
  } },
  // The app was updated and the background service still runs the previous version while agents work.
  { name: "update-waits-for-agents", state: { installed: true, signedIn: true, connected: true, multiple: true, version: "0.155.0", serviceBehind: true, account: { mode: "account", hostSupport: "supported", label: "david@cotal.ai", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, { space: "research", desired: true, observed: "connected" }] }, agents: [{ space: "acme-team", state: "read", agents: [{ name: "acp_mx2ngejyr3", application: "claude-code", cwd: "/projects/cotal", startedAt: new Date(Date.now() - 600_000).toISOString(), state: "running" }, { name: "acp_uoeconhmic", application: "codex", cwd: "/projects/site", startedAt: new Date(Date.now() - 120_000).toISOString(), state: "running" }] }] }, expect: async page => {
    await page.locator("#agent-list .agent-row").first().waitFor({ state: "attached" });
    assert.ok(await page.locator("#connection-view").isVisible());
    assert.equal(await page.locator("#notice").isHidden(), true, "no sentence about waiting for agents");
    assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal was updated");
    assert.equal(await page.locator("#recovery-panel").isHidden(), true, "the window stays usable");
    assert.equal(await page.locator("#agent-list .agent-row").count(), 2, "the waiting agents are listed");
    assert.equal(await page.evaluate(() => window.__renderState.serviceUpdates ?? 0), 0, "no update is attempted while agents run");
    assert.ok(!(await page.locator("body").textContent()).includes("cotal daemon"), "no CLI is offered");
    await page.evaluate(() => { window.__renderState.agents = [{ space: "acme-team", state: "read", agents: [] }]; window.__emitTauri("desktop-hidden", null); window.__emitTauri("desktop-shown", null); });
    await page.waitForFunction(() => window.__renderState.serviceUpdates === 1 && !window.__renderState.serviceBehind);
    await page.waitForFunction(() => document.querySelector("#notice")?.hidden !== false && document.querySelector("#recovery-panel")?.hidden === true && document.querySelector("#connected-panel")?.hidden === false);
  } },
  // A refusal with several spaces listed keeps its explanation; the multi-space layout hides it only for the space list.
  { name: "refusal-several-spaces-explained", state: { installed: true, signedIn: true, connected: true, multiple: true, version: "0.155.0", omitAgents: true,
    managers: ["acme-team", "research"].map((space, index) => ({ space, state: "answering", instanceId: `machine-${index + 1}`, connectors: [{ agent: "claude", state: "available" }] })), account: { mode: "account", hostSupport: "supported", label: "david@cotal.ai", spaces: [{ space: "acme-team", desired: true, observed: "connected" }, { space: "research", desired: true, observed: "connected" }] } }, expect: async page => {
    await page.waitForFunction(() => document.querySelector("#connection-title")?.textContent === "This computer is connected");
    assert.ok(await page.evaluate(() => document.querySelectorAll("#connected-spaces li").length) >= 2, "both spaces are listed without a misleading activation claim");
    assert.equal(await page.locator("#connection-description").textContent(), "Your spaces can use the agent applications on this computer.");
    assert.equal(await page.locator("#connection-description").isVisible(), true, "the sentence is shown");
    assert.equal(await page.locator("#connection-icon").count(), 0, "no separate pane status icon");
  } },
  { name: "no-spaces", state: { empty: true }, act: signIn },
  { name: "connected-and-pending", state: { installed: true, signedIn: true, connected: true, multiple: true, serviceState: "approval-pending" }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
    assert.equal(await page.locator('[data-testid="connected-space-row"]').count(), 2);
  } },
  { name: "approval-pending", state: { installed: true, signedIn: true, serviceState: "approval-pending" }, expect: async page => {
    assert.equal(await page.locator("#refresh").isVisible(), true);
    assert.equal(await page.locator("#refresh").textContent(), "Check approval");
    assert.equal(await page.locator("#connection-title").textContent(), "Waiting for owner approval");
    assert.equal(await page.locator("#dashboard").isVisible(), false);
    assert.equal(await page.locator("#view-apps").isVisible(), true);
    assert.match(await page.locator("#connected-spaces").textContent(), /Waiting for (?:the space )?owner (?:to approve|approval)/);
    assert.equal(await page.locator(".connection-card.has-refusal").count(), 0);
  } },
  { name: "approval-refresh", state: { installed: true, signedIn: true, serviceState: "approval-pending" }, act: async page => {
    await page.evaluate(() => { window.__renderState.connected = true; window.__renderState.serviceState = "connected"; });
    await page.click("#refresh");
    await page.waitForFunction(() => document.querySelector("#connection-title").textContent === "This computer is connected");
  }, expect: async page => { assert.equal(await page.locator("#refresh").isVisible(), false); assert.equal(await page.locator("#dashboard").isVisible(), true); } },
  // The window's own attempt to bring an older service onto its version, as it is today: it sends setup by itself only when it knows
  // that no agent runs. A running agent or an unreadable agent list sends nothing.
  ...[
    ["busy", { agents: [runningWriter] }, false],
    ["inventory-unknown", { agents: [{ space: "acme-team", state: "unreadable" }] }, false],
    ["idle", { agents: [], serviceBehind: true }, true],
  ].map(([name, extra, sends]) => ({ name: `older-service-automatic-attempt-${name}`, state: { ...stuckOlderService, ...extra },
    expect: async page => {
      if (sends) await page.waitForFunction(() => (window.__renderState.setupRequests ?? []).length > 0, null, { timeout: 10_000 });
      else await page.waitForTimeout(3000);
      const sent = await page.evaluate(() => ({ setups: (window.__renderState.setupRequests ?? []).length, restarts: (window.__renderState.serviceRequests ?? []).filter(request => request.op === "restart").length }));
      assert.equal(sent.restarts, 0, "the window never sends a restart by itself");
      if (sends) assert.ok(sent.setups >= 1, "with no agent running, the window sends setup by itself, as it does today");
      else assert.equal(sent.setups, 0, `${name}: nothing is sent by itself`);
    } })),
  // The legacy generation has no explicit phase. Neither an agent count nor an old diagnostic resolves it.
  ...[
    ["agents-running", { agents: [{ space: "acme-team", state: "read", agents: [runningWriter.agents[0], { ...runningWriter.agents[0], name: "reviewer", lifecycleUid: "lc-reviewer" }] }] }, "Cotal couldn't confirm the new version is running."],
    ["no-agents", { agents: [] }, "Cotal couldn't confirm the new version is running.", false, true],
    ["agents-running-other-space-unreadable", { agents: [{ space: "acme-team", state: "read", agents: [runningWriter.agents[0], { ...runningWriter.agents[0], name: "reviewer", lifecycleUid: "lc-reviewer" }] },
      { space: "other-team", state: "unreadable" }] }, "Cotal couldn't confirm the new version is running.", true],
  ].map(([name, extra, description, noSetup, ownSetup]) => ({ name: `older-service-after-update-${name}`, state: { ...stuckOlderService, ...extra,
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true } }, expect: async page => {
    await page.waitForFunction(() => document.querySelector("#sidebar-status-word")?.textContent === "Working", null, { timeout: 10_000 });
    if (ownSetup) {
      await page.waitForFunction(() => (window.__renderState.setupRequests ?? []).length >= 1, null, { timeout: 10_000 });
      await page.waitForFunction(text => document.querySelector("#applied-update")?.textContent === text, description, { timeout: 10_000 });
    }
    assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
    assert.equal(await page.locator("#applied-update").textContent(), description);
    if (noSetup) {
      await page.waitForTimeout(3000);
      assert.equal(await page.evaluate(() => (window.__renderState.setupRequests ?? []).length), 0, "an unknown total sends no setup by itself");
    }
    await page.click("#view-settings");
    assert.equal(await page.locator("#settings-update-summary").textContent(), description, "Settings says what Home says");
  } })),
  // With no running agent known, the card's button sends setup, as it does today; the review is only for running agents. The agent list
  // is unreadable here, so the window's own attempt stays off (it needs a known count of 0) and the setup counted comes from the press.
  // A known count of 0 takes the same branch of the button (stuckServiceWithAgents is false for 0 and for unknown), but there the
  // window's own setup would race the press.
  { name: "older-service-stuck-press-without-agents-sends-setup", state: { ...stuckOlderService, agents: [{ space: "acme-team", state: "unreadable" }],
      servicePortrait: { availability: "running", version: "0.155.0", kind: "app", own: true, identityKnown: true, agents: [], lines: [] } },
    act: async page => {
      await page.waitForTimeout(3000);
      assert.equal(await page.evaluate(() => (window.__renderState.setupRequests ?? []).length), 0, "nothing is sent before the press");
      await page.click("#view-settings");
      await page.waitForFunction(() => document.querySelector("#settings-service-fix")?.textContent === "Restart background service", null, { timeout: 10_000 });
      await page.click("#settings-service-fix");
    },
    expect: async page => {
      await page.waitForFunction(() => (window.__renderState.setupRequests ?? []).length > 0, null, { timeout: 10_000 });
      assert.equal(await page.locator("#service-manage-confirmation").isVisible(), false, "no review without a running agent");
      assert.equal(await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "restart").length), 0, "no restart request");
    } },
  { name: "version-mismatch", state: { installed: true, signedIn: true, version: "old" }, expect: async page => {
    // The app is newer than the running service and no space is confirmed here. The word follows the spaces, so the main screen
    // does not say Cotal is updating or that agents keep running, and it offers no button; the card is in Settings.
    assert.notEqual(await page.locator("#sidebar-status-word").textContent(), "Working");
    assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal is updating");
    assert.notEqual(await page.locator("#connection-title").textContent(), "Cotal was updated");
    assert.notEqual(await page.locator("#connection-description").textContent(), "Your agents keep running.");
    assert.equal(await page.locator("#recovery-panel").isHidden(), true, "no card and no button on the main screen");
    await page.click("#view-settings");
    // The approved words: what happened, what the button does, and that agents are never stopped.
    assert.match(await page.locator("#settings-service-copy").textContent(), /Cotal was updated/);
    assert.match(await page.locator("#settings-service-copy").textContent(), /Restart the background service to finish the update\./);
    assert.equal(await page.locator("#settings-service-fix").textContent(), "Restart background service");
    assert.ok(!(await page.locator("#settings-panel").textContent()).includes("connection needs"), "the internal word is gone");
  } },
  { name: "progress-done", state: { connecting: true }, prepare: connect, act: async page => {
    const row = page.getByTestId("progress-3");
    await page.getByTestId("progress-2").locator('.progress-mark[data-icon="spinner"]').waitFor();
    await page.evaluate(() => window.__advanceSetup());
    await row.locator('.progress-mark[data-icon="check"]').waitFor();
    assert.equal(await row.getAttribute("data-state"), "done");
    assert.equal(await row.locator(".icon-spinner").count(), 0);
  } },
  ...[false, true].map(failed => ({ name: `connect-while-starting${failed ? "-failed" : ""}`, state: { connecting: true, releaseSetupFailure: failed }, prepare: connect, expect: async page => {
    assert.match(await page.getByTestId("progress-2").innerText(), /Starting Acme team/);
    assert.equal(await page.getByTestId("progress-4").getAttribute("data-state"), "waiting");
    assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), []);
    if (failed) {
      await page.evaluate(() => window.__finishSetup());
      await page.locator("#recover:visible").waitFor();
      assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), ["Repair"]);
    }
  } })),
  ...[false, true].map(failed => ({ name: `repair-while-checking${failed ? "-failed" : ""}`, state: { installed: true, signedIn: true, connected: true, holdRepairPlan: true, repairPlanFails: failed }, act: async page => {
    await page.click("#view-settings");
    const elapsed = await page.evaluate(() => {
      const start = performance.now();
      document.querySelector("#settings-repair").click();
      return document.querySelector("#repair-progress").getClientRects().length ? performance.now() - start : Infinity;
    });
    assert.ok(elapsed < 100, `Repair feedback took ${elapsed} ms`);
  }, expect: async page => {
    assert.equal(await page.locator("#repair-progress").textContent(), "Checking this computer…");
    assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), []);
    if (failed) {
      await page.evaluate(() => window.__finishRepairPlan());
      await page.locator("#recover:visible").waitFor();
      assert.deepEqual(await page.locator(".connection-card button:visible").allTextContents(), ["Repair"]);
    } else await page.getByRole("tab", { name: "Home" }).click();
  } })),
  { name: "settings-tab-press-no-progress", state: { installed: true, signedIn: true, connected: true, serviceHold: true }, act: async page => {
    const before = await page.locator("#view-settings").evaluate(el => { const box = el.getBoundingClientRect(); return [box.width, box.height]; });
    await page.evaluate(box => { window.__tabBefore = box; }, before);
    await page.click("#view-settings");
  }, expect: async page => {
    await page.getByRole("tabpanel").locator("#service-portrait").getByText("Checking the background service…", { exact: true }).waitFor();
    const tab = page.locator("#view-settings");
    assert.equal(await tab.getAttribute("aria-busy"), null, "a pressed tab is never busy");
    assert.equal(await tab.getAttribute("data-progress-control"), null, "a pressed tab is never a progress control");
    assert.deepEqual(await tab.evaluate(el => { const box = el.getBoundingClientRect(); return [box.width, box.height]; }), await page.evaluate(() => window.__tabBefore), "the tab keeps its box");
    assert.equal(await page.locator(".sidebar").evaluate(el => el.scrollWidth <= el.clientWidth && el.querySelector("#desktop-views").scrollWidth <= el.querySelector("#desktop-views").clientWidth), true, "the sidebar does not scroll sideways");
    await page.evaluate(() => window.__releaseService());
  } },
  { name: "sign-in-line-ends-when-the-browser-opens", state: { waiting: true }, act: async page => {
    await page.click("#login");
    await page.locator("#approval").waitFor();
    await page.waitForFunction(() => !document.body.textContent.includes("Opening your browser to sign in…"));
  }, expect: async page => {
    assert.equal(await page.getByText("Opening your browser to sign in…").count(), 0, "no stale line on Home once the approval stage shows");
    await page.click("#view-settings");
    assert.equal(await page.locator("#settings-panel [data-action-progress]").count(), 0, "no progress line in Settings for work started on Home");
    assert.equal(await page.locator("#settings-panel .action-progress").count(), 0);
    await page.click("#view-connection");
    assert.equal(await page.locator("#connection-title").textContent(), "Approve sign-in in your browser");
    assert.equal(await page.locator("#approval").isVisible(), true);
    assert.equal(await page.getByText("Opening your browser to sign in…").count(), 0, "no stale line after coming back");
  } },
  { name: "settings-check-now-line-stays-in-settings", state: { installed: true, signedIn: true, connected: true, autoUpdates: false, nativeManualCheckHold: true, appUpdate: { phase: "current", checkedAt: Date.now() }, update }, act: async page => {
    await page.click("#view-settings");
    await page.click("#check-updates");
    await page.waitForFunction(() => document.querySelector("#settings-update-summary").hasAttribute("data-action-progress"));
    await page.click("#view-connection");
  }, expect: async page => {
    assert.equal(await page.locator("[data-action-progress]:visible").count(), 0, "no progress line on Home for work started in Settings");
    await page.click("#view-settings");
    await page.waitForFunction(() => document.querySelector("#settings-update-summary").hasAttribute("data-action-progress"));
    await page.evaluate(() => window.__releaseCheck());
    await page.waitForFunction(() => !document.querySelector("#settings-update-summary").hasAttribute("data-action-progress"));
  } },
  ...["signout", "disconnect"].map(action => ({
    name: `${action}-line-visible-in-the-first-frame`,
    state: { installed: true, signedIn: true, connected: true, multiple: true, accountAction: `${action}-busy`, account: { idpUrl: "https://cloud.cotal.ai/api/auth", sub: "account-owner", mode: "account", hostSupport: "supported", spaces: ["acme-team", "research"].map(space => ({ space, desired: true, observed: "connected" })) } },
    act: async page => {
      await page.click("#view-settings");
      await page.waitForFunction(id => !document.querySelector(id).disabled, `#settings-${action}`);
      await page.click(`#settings-${action}`);
      await page.locator("#account-confirmation:not([hidden])").waitFor();
      await page.evaluate(() => {
        document.querySelector("#account-confirm").click();
        window.__firstFrame = new Promise(resolve => requestAnimationFrame(() => {
          const line = [...document.querySelectorAll("#settings-panel [data-action-progress]")].find(element => element.textContent.trim());
          resolve(line ? { text: line.textContent.trim(), visible: line.checkVisibility({ checkVisibilityCSS: true }) } : null);
        }));
      });
    },
    expect: async page => {
      const frame = await page.evaluate(() => window.__firstFrame);
      assert.ok(frame, "a progress line is in the Settings pane in the first frame");
      assert.equal(frame.visible, true, `the line ${JSON.stringify(frame.text)} is visible, not only present`);
      assert.match(frame.text, action === "signout" ? /^Signing out/ : /^Disconnecting/);
    },
  })),
  { name: "tab-then-repair-in-one-task", state: { installed: true, signedIn: true, connected: true, holdRepairPlan: true }, act: async page => {
    await page.evaluate(() => { document.querySelector("#view-settings").click(); document.querySelector("#settings-repair").click(); });
  }, expect: async page => {
    const tab = page.locator("#view-settings");
    assert.equal(await tab.getAttribute("aria-busy"), null, "the tab is not credited with the repair");
    assert.equal(await tab.getAttribute("data-progress-control"), null);
    assert.equal(await page.locator("#repair-progress").textContent(), "Checking this computer…");
    assert.equal(await page.locator("#repair-progress").getAttribute("data-action-progress"), "", "the repair line carries the progress");
    await page.evaluate(() => window.__finishRepairPlan());
  } },
  { name: "disconnected", state: { installed: true, signedIn: true, connected: true }, act: async page => {
    const dialogs = [];
    page.on("dialog", dialog => { dialogs.push(dialog.type()); return dialog.dismiss(); });
    await page.click("#connected-spaces button");
    await page.locator(".remove-confirmation").getByRole("button", { name: "Remove", exact: true }).click();
    assert.deepEqual(dialogs, [], "Remove asks in the window, never with a script dialog");
  }, expect: async page => { assert.equal(await page.locator("#notice").isVisible(), false); assert.equal(await page.locator("#spaces-heading").isVisible(), false); assert.equal(await page.locator(".connected-spaces-scroll").isVisible(), false); assert.equal(await page.locator("#another-space").textContent(), "Add a space"); } },
  { name: "notice", state: { waiting: true, copyFailure: true }, prepare: page => page.click("#login"), act: page => page.click("#copy-code") },
  { name: "details-open", state: { noApp: true }, prepare: connect, act: page => page.locator("#details summary").click() },
  { name: "audit-service-install", state: { installWait: true }, act: page => page.click("#login"), expect: async page => { assert.equal(await page.locator("#connection-title").textContent(), "Preparing your sign-in"); assert.equal(await page.getByRole("status").filter({ hasText: /^Preparing the background service…$/ }).count(), 1); } },
  { name: "audit-credential-expired", state: { loginError: "CREDENTIAL_EXPIRED" }, act: page => page.click("#login"), expect: async page => { assert.equal(await page.locator("#connection-title").textContent(), "Sign in again"); assert.equal(await page.locator("#recover").textContent(), "Sign in again"); } },
  { name: "audit-unreachable", state: { loginError: "UNREACHABLE" }, act: page => page.click("#login"), expect: async page => { assert.equal(await page.locator("#connection-title").textContent(), "We cannot reach your connection"); assert.equal(await page.locator("#recover").textContent(), "Try again"); } },
  { name: "audit-approval-refusal", state: { installed: true, offline: true, offlineCode: "APPROVAL_PENDING" }, expect: async page => { assert.equal(await page.locator("#connection-title").textContent(), "Waiting for owner approval"); assert.equal(await page.locator("#recover").textContent(), "Check approval"); } },
  { name: "audit-default-refusal", state: { installed: true, offline: true, offlineCode: "OPERATION_FAILED" }, expect: async page => { assert.equal(await page.locator("#connection-title").textContent(), "Something on this computer needs fixing"); assert.equal(await page.locator("#recover").textContent(), "Repair"); } },
  { name: "audit-close-explained", state: { installed: true, signedIn: true, connected: true }, act: page => page.evaluate(() => window.__emitTauri("desktop-close-explained", "Cotal stays in your system tray. Open it from the tray or menu bar. Quit app leaves the background service running.")), expect: async page => { assert.match(await page.locator("#notice").textContent(), /Cotal stays in your system tray/); } },
  { name: "audit-settings-npm-linux", state: { installed: true, signedIn: true, connected: true, platform: "linux", update: { ...update, channel: "npm", latest: "0.156.0", lastResult: "up to date" } }, act: page => page.click("#view-settings"), expect: async page => { assert.equal(await page.locator("#update-preference-label").textContent(), "Install updates automatically"); } },
  // Linux reads the release feed only on Check now. A macOS or Windows build without an updater key
  // reads it on its own background check, so it never stays unchecked: the installer-only cases cover that.
  { name: "audit-settings-unchecked", state: { installed: true, signedIn: true, connected: true, platform: "linux", update: { ...update, latest: undefined, lastCheck: undefined, lastResult: "none" } }, act: page => page.click("#view-settings"), expect: async page => { assert.equal(await page.locator("#settings-last-check").textContent(), "Not checked yet"); } },
  { name: "audit-settings-unavailable", state: { installed: true, signedIn: true, connected: true, platform: "linux" }, act: page => page.click("#view-settings"), expect: async page => {
    assert.equal(await page.locator("#settings-update-summary").textContent(), "Version 0.156.0");
    for (const id of ["settings-name", "check-updates", "settings-signout", "release-notes"]) {
      const outline = await page.locator(`#${id}`).evaluate(el => {
        const style = getComputedStyle(el);
        return style.borderTopStyle === "solid" && parseFloat(style.borderTopWidth) > 0 && style.borderTopColor !== "rgba(0, 0, 0, 0)";
      });
      assert.ok(outline, `${id} has a visible outline`);
    }
    assert.equal(await page.getByRole("button", { name: "Sign out", exact: true }).count(), 1);
    const disconnect = page.locator('section[aria-labelledby="advanced-heading"] .settings-row').filter({ has: page.locator("#settings-disconnect") });
    assert.equal(await disconnect.getByRole("button", { name: "Disconnect", exact: true }).count(), 1);
    assert.equal(await disconnect.getByRole("heading").textContent(), "Disconnect this computer");
    assert.match(await disconnect.textContent(), /Your spaces stop using this computer\. It stays in your account\./);
  } },
  ...["connected", "approval-pending", "not-requested"].map(state => ({
    name: state === "connected" ? "audit-app-found-later" : `connector-return-${state}`,
    state: { noApp: true, trackConnectorRecovery: true, trackAppNavigation: true }, prepare: connect,
    act: async page => {
      await page.getByRole("button", { name: "Set up agent apps", exact: true }).click();
      await page.locator("#app-list .app-row").first().waitFor();
      await page.evaluate(serviceState => { window.__renderState.connectorReply = { state: serviceState }; }, state);
      await page.click("#view-connection");
    }, expect: async page => {
      const title = state === "connected" ? "This computer is connected" : state === "approval-pending" ? "Waiting for owner approval" : "Ready to connect";
      await page.waitForFunction(expected => document.querySelector("#connection-title").textContent === expected, title);
      assert.equal(await page.locator("#recovery-panel").isVisible(), false);
      assert.equal(await page.evaluate(() => window.__renderState.connectionActions.filter(action => action === "setup").length), 1);
      assert.equal(await page.evaluate(() => window.__renderState.nativeConnection.connected), state === "connected");
    },
  })),
  { name: "hidden-status-cadence", state: { installed: true, signedIn: true, connected: true, readyAccountSpaces: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] } }, expect: async page => {
    assert.equal(await page.evaluate(() => document.documentElement.dataset.watchMode), "push");
    assert.equal(await page.evaluate(() => window.__renderState.statusWatchRequests), 1);
    const afterStart = await page.evaluate(() => window.__renderState.statusRequests);
    await page.evaluate(() => window.__emitTauri("desktop-hidden", null));
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.__emitTauri("desktop-tray-open", null));
    await page.evaluate(() => window.__emitTauri("desktop-shown", null));
    assert.equal(await page.evaluate(() => window.__renderState.statusRequests), afterStart, "status-watch stays open across hide, tray open, and show without polling status");
  } },
  // After an update the window starts five requests at once against four slots. The app holds the fifth until one finishes: no card, no word, and it resolves.
  // This is a guard, not the proof of the fix: the stub only delays the answer in the page, so it passes without the Rust change.
  // The proof is the request_slots tests in desktop/src-tauri/src/request_slots.rs, which were red before the fix.
  { name: "start-up-request-waits-for-a-slot", state: { installed: true, signedIn: true, connected: true, slotWait: "spaces",
    appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true } }, expect: async page => {
    await page.waitForFunction(() => window.__renderState.slotWaiting === true);
    assert.notEqual(await page.locator("#connection-title").textContent(), "That didn't finish", "no card while the request waits");
    assert.equal(await page.locator("#recovery-panel").isHidden(), true, "no Try again card while it waits");
    assert.equal(await page.locator("#details").isHidden(), true, "no Details while it waits");
    await page.evaluate(() => window.__releaseSlot());
    await page.waitForFunction(() => window.__renderState.slotResolved === true && typeof window.__pushStatus === "function" && !document.querySelector(".app").classList.contains("loading"));
    await page.evaluate(() => window.__pushStatus());
    await page.waitForTimeout(300);
    assert.equal(await page.locator("#space option[value='acme-team']").count(), 1, "the held request resolved and filled the space list");
    assert.notEqual(await page.locator("#connection-title").textContent(), "That didn't finish");
    assert.equal(await page.locator("#recovery-panel").isHidden(), true, "no Try again card");
    assert.equal(await page.locator("#details").isHidden(), true, "no Details");
    assert.doesNotMatch((await page.locator("#refusal-detail").textContent()) ?? "", /Too many app requests/);
  } },
  // A Stop or Restart confirmation opens where it can be read and answered. A list that fits the window opens with its
  // heading, sentence, first and last names and both buttons in view, before any key is pressed. A list taller than the
  // window opens with its heading, sentence and first name in view, and Tab then shows each button in turn. Every check
  // measures against the window and each clipping ancestor, before anything a click would scroll.
  ...["stop", "restart"].flatMap(op => [["one-agent", 1], ["mixed", 2], ["24", 24], ["50", 50]].map(([shape, count]) => {
    const lines = Array.from({ length: count }, (_, index) => shape === "mixed" && index === 1
      ? { id: "host:acme", label: "Acme's agent host", kind: "host" }
      : { id: `agent:acme:a${index + 1}`, label: `agent ${index + 1} in Acme`, kind: "agent" });
    const parts = op === "stop"
      ? { open: "#stop-service", panel: "#service-confirmation", title: "#service-confirm-title", copy: "#service-confirm-copy", names: "#service-confirm-agents li", confirm: "#service-confirm", cancel: "#service-cancel" }
      : { open: "#restart-service", panel: "#service-manage-confirmation", title: "#service-manage-title", copy: "#service-manage-copy", names: "#service-manage-agents li", confirm: "#service-manage-confirm", cancel: "#service-manage-cancel" };
    const tall = count === 50;
    return { name: `service-${op}-confirmation-in-view-${shape}`, state: { installed: true, connected: true, signedIn: true,
      ...(op === "stop" ? { confirmLines: lines } : { servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: lines.map(line => line.label), lines } }) }, act: async page => {
      await page.click("#view-settings");
      await page.click(parts.open);
      await page.locator(parts.panel).waitFor();
      await page.waitForTimeout(120);
    }, expect: async page => {
      /** Whether an element shows in full: its box cut by the window and by every ancestor that clips. */
      const shown = (selector, nth = 0) => page.evaluate(([selector, nth]) => {
        const element = document.querySelectorAll(selector)[nth < 0 ? document.querySelectorAll(selector).length + nth : nth];
        const box = element.getBoundingClientRect();
        let top = Math.max(box.top, 0), bottom = Math.min(box.bottom, window.innerHeight), left = Math.max(box.left, 0), right = Math.min(box.right, window.innerWidth);
        for (let node = element.parentElement; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (!/(auto|scroll|hidden|clip)/.test(style.overflowY + style.overflowX)) continue;
          const clip = node.getBoundingClientRect();
          top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); left = Math.max(left, clip.left); right = Math.min(right, clip.right);
        }
        return box.height > 0 && bottom - top >= box.height - 0.5 && right - left >= box.width - 0.5;
      }, [selector, nth]);
      /** The confirmation's own height against the height its scrolling ancestor, or the window, can show. */
      const room = await page.evaluate(selector => {
        const panel = document.querySelector(selector);
        let scroller = panel.parentElement;
        while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
        const view = scroller ? Math.min(scroller.getBoundingClientRect().bottom, window.innerHeight) - Math.max(scroller.getBoundingClientRect().top, 0) : window.innerHeight;
        return { panel: panel.getBoundingClientRect().height, view };
      }, parts.panel);
      const focused = selector => page.evaluate(selector => document.activeElement === document.querySelector(selector), selector);
      const mutations = () => page.evaluate(() => [...(window.__renderState.powerRequests ?? []), ...(window.__renderState.serviceRequests ?? [])]
        .filter(request => request.confirm === true || (request.op !== "service" && request.op !== "stop" && request.op !== "restart")));
      if (tall) assert.ok(room.panel > room.view, `the 50-entry question is taller than the room it has (${room.panel} > ${room.view})`);
      else assert.ok(room.panel <= room.view, `the question fits the room it has (${room.panel} <= ${room.view})`);
      assert.equal(await focused(parts.title), true, "the heading has focus");
      assert.equal(await shown(parts.title), true, "the heading is in view on opening");
      assert.equal(await shown(parts.copy), true, "its sentence is in view on opening");
      assert.equal(await shown(parts.names, 0), true, "the first name is in view on opening");
      if (!tall) {
        assert.equal(await shown(parts.names, -1), true, "the last name is in view on opening");
        assert.equal(await shown(parts.confirm), true, `${op === "stop" ? "Stop" : "Restart"} is in view on opening`);
        assert.equal(await shown(parts.cancel), true, "Cancel is in view on opening");
      } else {
        await page.keyboard.press("Tab");
        assert.equal(await focused(parts.confirm), true, `the first Tab reaches ${op === "stop" ? "Stop" : "Restart"}`);
        await page.waitForTimeout(120);
        assert.equal(await shown(parts.confirm), true, `${op === "stop" ? "Stop" : "Restart"} is in view once it has focus`);
        await page.keyboard.press("Tab");
        assert.equal(await focused(parts.cancel), true, "the second Tab reaches Cancel");
        await page.waitForTimeout(120);
        assert.equal(await shown(parts.cancel), true, "Cancel is in view once it has focus");
      }
      assert.deepEqual(await mutations(), [], "nothing is confirmed or changed while the question is read");
      await page.locator(parts.cancel).press("Enter");
      await page.locator(parts.panel).waitFor({ state: "hidden" });
      assert.deepEqual(await mutations(), [], "Cancel confirms nothing");
    } };
  })),
  // Fix in Connection after another copy takes over the background service: the press checks, once, which copy runs it and
  // lands on Home with the answer, and nothing else runs. Nine starts (the six installs that hand the service over, another
  // copy at startup, a command-line copy learned on focus, and one that has gone back to this copy by the press), each pressed
  // from the list and from the app's detail.
  ...[
    ...["claude", "codex", "opencode", "pi", "jcode", "hermes"].map(name => [`install-${name}`, { agentApps: noApps, ownerChangesOnInstall: true }, name, true]),
    ["startup-app", { agentApps: noApps, appManagement: "other-copy", serviceOwner: { kind: "app" } }, "claude", true],
    ["focus-cli", { agentApps: noApps, laterOwner: "cli" }, "claude", true],
    ["back-to-service", { agentApps: noApps, laterOwner: "cli", backToService: true }, "claude", false],
  ].flatMap(([start, extra, name, other]) => [false, true].map(onDetail => ({ name: `agent-apps-fix-connection-checks-owner-${start}-${onDetail ? "detail" : "list"}`,
    state: { ...connectedApps, platform: "darwin", ...extra }, act: async page => {
      await openApps(page);
      if (start.startsWith("install-")) {
        await appButton(page, `Install: ${{ claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "pi", jcode: "Jcode", hermes: "Hermes" }[name]}`).click();
        await page.locator("#apps-owner.warning").waitFor();
      }
      if (extra.laterOwner) {
        await page.evaluate(kind => { window.__renderState.appManagement = "other-copy"; window.__renderState.serviceOwner = { kind }; }, extra.laterOwner);
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator("#apps-owner.warning").waitFor();
      }
      if (onDetail) await page.locator(`#app-list [data-app="${name}"] .app-open`).click();
      if (extra.backToService) await page.evaluate(() => { window.__renderState.appManagement = "service"; delete window.__renderState.serviceOwner; });
    }, expect: async page => {
      const before = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads ?? 0, ops: (window.__renderState.daemonOps ?? []).length }));
      await page.locator("#apps-fix-connection").click();
      await page.waitForFunction(reads => (window.__renderState.ownershipReads ?? 0) > reads && !document.querySelector("[data-action-progress]"), before.reads, PRESS_READ);
      assert.equal(await page.getByRole("tab", { name: "Home" }).getAttribute("aria-selected"), "true", "Home is selected");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "connection-title", "the heading has focus");
      if (other) {
        assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service");
        assert.equal(await page.locator("#recover").textContent(), "Repair");
        assert.equal(await page.locator("#recover").isEnabled(), true);
      } else {
        assert.equal(await page.locator("#connection-title").textContent(), "This computer is connected");
        assert.equal(await page.locator("#recovery-panel #recover").isVisible(), false, "no Repair");
      }
      const ops = await page.evaluate(n => (window.__renderState.daemonOps ?? []).slice(n), before.ops);
      assert.equal(await page.evaluate(() => window.__renderState.ownershipReads) - before.reads, 1, "one ownership read");
      const forbidden = ["agent-apps", "agent-app-install", "agent-app-sign-in", "repair-plan", "repair-apply", "setup", "install", "login", "restart", "stop", "start", "service-disconnect"];
      assert.deepEqual(ops.filter(op => forbidden.includes(op)), [], "no inventory read, install, sign-in, plan, apply, setup, restart, stop or disconnect");
      assert.deepEqual(await page.evaluate(() => window.__renderState.openedUrls ?? []), [], "no page opens");
    } }))),

  // Remove the background service opens its question with the heading, its sentence, every listed name and both buttons in
  // view, as Restart and Stop do, whether the service runs or is stopped and whatever the list; and again when a changed
  // list asks once more. Measured against the window and every clipping ancestor before any scrolling click. Cancel and
  // the question's approval ids are unchanged.
  ...["running", "stopped"].flatMap(availability => [0, 1, 2].map(count => {
    const names = Array.from({ length: count }, (_, index) => `agent ${index + 1} in Acme`);
    return { name: `service-remove-confirmation-in-view-${availability}-${count}`, state: { installed: true, connected: true, signedIn: true,
      ...(availability === "stopped" ? { serviceStopped: true } : {}),
      servicePortrait: { availability, version: "0.185.3", kind: "app", own: true, agents: names } }, act: async page => {
      await page.click("#view-settings");
      await page.click("#remove-service");
      await page.locator("#service-manage-confirmation").waitFor();
      await page.waitForTimeout(120);
    }, expect: async page => {
      await expectRemoveInView(page, count);
      const before = await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service").length);
      await page.locator("#service-manage-cancel").press("Enter");
      await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service").length), before, "Cancel sends nothing");
    } };
  })),
  // A tall list: 24 names fit the room, so the whole question shows on opening; a review that changes from 50 names to 24
  // shows the whole question again. Measured on opening, before any key, after a real pointer press.
  { name: "service-remove-confirmation-in-view-24", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: Array.from({ length: 24 }, (_, index) => `agent ${index + 1} in Acme`) } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#remove-service");
    await page.locator("#service-manage-confirmation").waitFor();
    await page.waitForTimeout(120);
  }, expect: async page => {
    await expectRemoveInView(page, 24);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "service-manage-confirm", "the first Tab reaches Remove");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "service-manage-cancel", "the second Tab reaches Cancel");
  } },
  // These two re-ask cases press the old question's Remove to send the changed answer, and that click already scrolls the
  // panel into view before the question is asked again. They are controls that must stay in view, not coverage of the
  // re-ask's own reveal. On main, changed-list passes at both widths, and 50-to-24 passes at 880 but fails at 560; both
  // passes come from that scroll.
  { name: "service-remove-confirmation-in-view-50-to-24", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: Array.from({ length: 50 }, (_, index) => `agent ${index + 1} in Acme`) } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#remove-service");
    await page.locator("#service-manage-confirmation").waitFor();
    await page.evaluate(() => { window.__renderState.servicePortrait = { ...window.__renderState.servicePortrait, agents: window.__renderState.servicePortrait.agents.slice(0, 24) }; });
    await page.locator("#service-manage-confirm").click();
    await page.waitForFunction(() => document.querySelectorAll("#service-manage-agents li").length === 24);
    await page.waitForTimeout(120);
  }, expect: async page => {
    await expectRemoveInView(page, 24);
    const confirmed = await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service" && request.confirm === true).map(request => request.agents.length));
    assert.deepEqual(confirmed, [50], "only the 50-name list was confirmed");
  } },
  // The list grows from one name to 24 between the question and the answer, and the answer is given from the keyboard, so
  // nothing scrolls the panel before the re-ask: the re-asked question must come into view on its own.
  { name: "service-remove-confirmation-in-view-1-to-24", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: ["agent 1 in Acme"] } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#remove-service");
    await page.locator("#service-manage-confirmation").waitFor();
    await page.evaluate(() => { window.__renderState.servicePortrait = { ...window.__renderState.servicePortrait, agents: Array.from({ length: 24 }, (_, index) => `agent ${index + 1} in Acme`) }; });
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "service-manage-confirm", "Tab reaches Remove");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("#service-manage-agents li").length === 24);
    await page.waitForTimeout(120);
  }, expect: async page => {
    await expectRemoveInView(page, 24);
    const removals = () => page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service" && request.confirm === true).map(request => request.agents));
    assert.deepEqual(await removals(), [["agent 1 in Acme"]], "only the one-name list was confirmed");
    await page.locator("#service-manage-cancel").press("Enter");
    await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
    assert.deepEqual(await removals(), [["agent 1 in Acme"]], "Cancel sends no second removal");
  } },
  { name: "service-remove-confirmation-in-view-changed-list", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: ["agent 1 in Acme"] } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#remove-service");
    await page.locator("#service-manage-confirmation").waitFor();
    // The list changes before the answer: the service asks again with two names.
    await page.evaluate(() => { window.__renderState.servicePortrait = { ...window.__renderState.servicePortrait, agents: ["agent 1 in Acme", "agent 2 in Acme"] }; });
    await page.locator("#service-manage-confirm").click();
    await page.locator("#service-manage-agents li").nth(1).waitFor();
    await page.waitForTimeout(120);
  }, expect: async page => {
    await expectRemoveInView(page, 2);
    const confirmed = await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service" && request.confirm === true).map(request => request.agents));
    assert.deepEqual(confirmed, [["agent 1 in Acme"]], "only the first list was confirmed");
  } },

  // Cancel returns focus to the button that asked the question: Remove's Cancel lands on Remove, and Enter then does not
  // open Restart. Running and stopped, 0 and 1 names, by Enter and by pointer, and after a changed list asks again.
  // Cancel sends nothing and leaves the approval ids alone.
  ...["running", "stopped"].flatMap(availability => [0, 1].flatMap(count => ["enter", "pointer"].map(how => ({
    name: `service-remove-cancel-returns-to-remove-${availability}-${count}-${how}`, state: { installed: true, connected: true, signedIn: true,
      ...(availability === "stopped" ? { serviceStopped: true } : {}),
      servicePortrait: { availability, version: "0.185.3", kind: "app", own: true, agents: Array.from({ length: count }, (_, index) => `agent ${index + 1} in Acme`) } }, act: async page => {
      await page.click("#view-settings");
      await page.click("#remove-service");
      await page.locator("#service-manage-confirmation").waitFor();
    }, expect: async page => {
      const before = await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op !== "service").length);
      if (how === "enter") await page.locator("#service-manage-cancel").press("Enter");
      else await page.locator("#service-manage-cancel").click();
      await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.activeElement?.id), "remove-service", "focus returns to Remove");
      await page.keyboard.press("Enter");
      await page.locator("#service-manage-confirmation").waitFor();
      assert.equal(await page.locator("#service-manage-title").textContent(), "Remove the background service?", "Enter asks Remove again, not Restart");
      assert.equal(await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op !== "service").length), before, "Cancel and re-opening send nothing");
    } })))),
  { name: "service-remove-cancel-returns-to-remove-changed-list", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: ["agent 1 in Acme"] } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#remove-service");
    await page.locator("#service-manage-confirmation").waitFor();
    await page.evaluate(() => { window.__renderState.servicePortrait = { ...window.__renderState.servicePortrait, agents: ["agent 1 in Acme", "agent 2 in Acme"] }; });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.locator("#service-manage-agents li").nth(1).waitFor();
  }, expect: async page => {
    await page.locator("#service-manage-cancel").press("Enter");
    await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.id), "remove-service", "focus returns to Remove after a changed list");
    const confirmed = await page.evaluate(() => (window.__renderState.serviceRequests ?? []).filter(request => request.op === "remove-service" && request.confirm === true).map(request => request.agents));
    assert.deepEqual(confirmed, [["agent 1 in Acme"]], "only the first list was confirmed, and Cancel sent nothing more");
  } },
  // Control: Restart's Cancel still returns to Restart.
  { name: "service-restart-cancel-returns-to-restart", state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: ["agent 1 in Acme"] } }, act: async page => {
    await page.click("#view-settings");
    await page.click("#restart-service");
    await page.locator("#service-manage-confirmation").waitFor();
  }, expect: async page => {
    await page.locator("#service-manage-cancel").press("Enter");
    await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.id), "restart-service", "focus returns to Restart");
  } },
  // A reply that arrives after Cancel can take Restart and Remove away while one of them has focus. The service line
  // takes that focus: Enter then does nothing, and Tab reaches the button shown instead.
  ...["restart", "remove"].flatMap(name => [
    ["absent", { availability: "absent" }, "Set up again"],
    ["unreadable", { availability: "unknown", version: null, kind: "app", own: true, agents: null }, "Repair"],
  ].map(([reply, portrait, action]) => ({ name: `service-${name}-focus-after-a-reply-hides-it-${reply}`, state: { installed: true, connected: true, signedIn: true,
    servicePortrait: { availability: "running", version: "0.185.3", kind: "app", own: true, agents: ["agent 1 in Acme"] } }, act: async page => {
    const button = `${name}-service`;
    await page.click("#view-settings");
    await page.waitForFunction(() => window.__pushStatus && document.querySelector("#service-agent-names li"));
    await page.click(`#${button}`);
    await page.locator("#service-manage-confirmation").waitFor();
    await page.locator("#service-manage-cancel").press("Enter");
    await page.locator("#service-manage-confirmation").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.id), button, "Cancel returns to the button that asked");
    await page.evaluate(portrait => {
      window.__renderState.servicePortrait = portrait;
      window.__renderState.agents = [{ space: "acme-team", state: "read", agents: [{ name: "reviewer", state: "running", application: "codex", cwd: "/projects/acme", startedAt: new Date().toISOString() }] }];
      window.__pushStatus();
    }, portrait);
    await page.locator("#service-manage-action").getByText(action, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator(`#${button}`).isVisible(), false, "the reply hides the button");
  }, expect: async page => {
    const active = () => page.evaluate(() => document.activeElement?.id);
    const changes = () => page.evaluate(() => window.__renderState.serviceRequests.filter(request => request.op !== "service").length);
    const before = await changes();
    assert.equal(await active(), "service-portrait", "the service line has the focus");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#service-manage-confirmation").isVisible(), false, "Enter opens no question");
    assert.equal(await changes(), before, "Enter sends nothing");
    await page.keyboard.press("Tab");
    if (reply === "unreadable") {
      assert.equal(await active(), "stop-service", "Stop stays available for a service that cannot be read");
      await page.keyboard.press("Tab");
    }
    assert.equal(await active(), "service-manage-action", "Tab reaches the button shown instead");
  } }))),
  // The press's one ownership read is held: Home shows "Checking your connection…" once, with the heading focused and
  // nothing else running; when the answer comes the line ends, and leaving for Settings meanwhile takes no focus back.
  // Another copy, or this copy, lands as before; a rejected or unreadable answer on a Home that was healthy offers Repair,
  // and only pressing Repair asks for one plan and one more ownership read, applying nothing.
  // Each runs at both widths, so the app owner's darwin-at-560 and win32-at-880 pairs are both covered.
  ...["darwin", "win32"].flatMap(platform => ["other", "same", "rejected", "malformed"].flatMap(answer =>
    ["enter", "pointer", "pointer-leave"].map(press => ({ name: `agent-apps-fix-connection-held-${platform}-${answer}-${press}`,
      state: { ...connectedApps, platform, agentApps: noApps, ownerChangesOnInstall: true }, act: async page => {
        await openApps(page);
        await appButton(page, "Install: Claude Code").click();
        await page.locator("#apps-owner.warning").waitFor();
        await page.locator('#app-list [data-app="claude"] .app-open').click();
        await page.evaluate(answer => {
          const state = window.__renderState;
          state.holdOwnership = true;
          if (answer === "same") { state.appManagement = "service"; delete state.serviceOwner; }
          if (answer === "rejected" || answer === "malformed") state.ownershipAnswer = answer;
        }, answer);
      }, expect: async page => {
        const before = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads ?? 0, ops: (window.__renderState.daemonOps ?? []).length }));
        if (press === "enter") { await page.locator("#apps-fix-connection").focus(); await page.keyboard.press("Enter"); }
        else await page.locator("#apps-fix-connection").click();
        await page.waitForFunction(reads => (window.__renderState.ownershipReads ?? 0) > reads, before.reads, PRESS_READ);
        assert.deepEqual(await page.locator("[data-action-progress]:visible").allTextContents(), ["Checking your connection…"], "one visible line while the answer is held");
        assert.equal(await page.evaluate(() => document.activeElement?.id), "connection-title", "the heading has focus while held");
        if (press === "pointer-leave") await page.click("#view-settings");
        await page.evaluate(() => window.__releaseOwnership());
        await page.waitForFunction(() => !document.querySelector("[data-action-progress]"));
        if (press === "pointer-leave") {
          assert.equal(await page.getByRole("tab", { name: "Settings" }).getAttribute("aria-selected"), "true", "the person stays where they went");
          assert.notEqual(await page.evaluate(() => document.activeElement?.id), "connection-title", "no focus is taken back");
          await page.click("#view-connection");
        }
        const title = await page.locator("#connection-title").textContent();
        if (answer === "other") {
          assert.equal(title, "Another copy of Cotal runs the background service");
          assert.equal(await page.locator("#recover").textContent(), "Repair");
        } else if (answer === "same") {
          assert.equal(title, "This computer is connected");
          assert.equal(await page.locator("#recovery-panel #recover").isVisible(), false);
        } else {
          assert.equal(title, "Cotal couldn’t check which copy runs the background service");
          assert.equal(await page.locator("#connection-description").textContent(), "Repair checks the service and shows you what you can change.");
          assert.equal(await page.locator("#recover").textContent(), "Repair");
        }
        const forbidden = ["agent-apps", "agent-app-install", "agent-app-sign-in", "repair-plan", "repair-apply", "setup", "install", "login", "restart", "stop", "start", "service-disconnect"];
        assert.deepEqual((await page.evaluate(n => (window.__renderState.daemonOps ?? []).slice(n), before.ops)).filter(op => forbidden.includes(op)), [], "the press starts nothing else");
        assert.equal(await page.evaluate(() => window.__renderState.ownershipReads) - before.reads, 1, "one ownership read");
        if (answer === "rejected" || answer === "malformed") {
          const pressed = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads, plans: window.__renderState.repairPlans ?? 0 }));
          await page.evaluate(() => { delete window.__renderState.ownershipAnswer; });
          await page.locator("#recover").click();
          await page.waitForFunction(plans => (window.__renderState.repairPlans ?? 0) > plans, pressed.plans);
          assert.equal(await page.evaluate(() => window.__renderState.repairPlans) - pressed.plans, 1, "Repair asks for one plan");
          assert.equal(await page.evaluate(() => window.__renderState.ownershipReads) - pressed.reads, 1, "and one more ownership read");
          assert.equal((await page.evaluate(() => window.__renderState.daemonOps ?? [])).filter(op => op === "repair-apply").length, 0, "nothing is applied");
        }
      } })))),

  // Guards: an older service with another copy recorded first. Fix in Connection's ownership read only observes. When it
  // finds this copy now runs the service, it does not start the update a settled answer would start, whether agents are
  // idle, running or unreadable, and whether another copy is still recorded; nothing appears between the press and its answer.
  ...["same", "other"].flatMap(owner => ["idle", "running", "unreadable"].map(agents => ({ name: `agent-apps-fix-connection-guard-${owner}-${agents}`,
    state: { ...stuckOlderService, agentApps: noApps, appManagement: "other-copy", serviceOwner: { kind: "app" },
      agents: [agents === "idle" ? { space: "acme-team", state: "read", agents: [] } : agents === "running" ? runningWriter : { space: "acme-team", state: "unreadable" }] },
    act: async page => {
      await openApps(page);
      await page.locator("#apps-owner.warning").waitFor();
      if (owner === "same") await page.evaluate(() => { window.__renderState.appManagement = "service"; delete window.__renderState.serviceOwner; });
    }, expect: async page => {
      const before = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads ?? 0, setups: (window.__renderState.setupRequests ?? []).length, ops: (window.__renderState.daemonOps ?? []).length }));
      await page.locator("#apps-fix-connection").click();
      await page.waitForFunction(reads => (window.__renderState.ownershipReads ?? 0) > reads && !document.querySelector("[data-action-progress]"), before.reads, PRESS_READ);
      await page.waitForTimeout(3000);
      assert.equal(await page.evaluate(() => (window.__renderState.setupRequests ?? []).length) - before.setups, 0, "no setup after the press, whatever the answer");
      assert.equal(await page.evaluate(() => window.__renderState.ownershipReads) - before.reads, 1, "one ownership read");
      const forbidden = ["agent-apps", "repair-plan", "repair-apply", "setup", "install", "restart", "stop", "start"];
      assert.deepEqual((await page.evaluate(n => (window.__renderState.daemonOps ?? []).slice(n), before.ops)).filter(op => forbidden.includes(op)), [], "the press starts nothing");
      if (owner === "other") assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service");
    } }))),

  // After an unreadable or rejected check, a newer supported list brings back Install and retires only the app-specific
  // unknown-owner prompt. A list that merely says another copy is no ownership evidence: Home keeps the unknown-owner card,
  // not a confirmed owner. A list starts no ownership read or setup, and the check's stale answer, released only after the
  // list, does not bring the app's advice back.
  ...["rejected", "malformed"].flatMap(answer => ["supported", "list-says-other", "stale-after-list"].map(then => ({ name: `agent-apps-fix-connection-unknown-then-${then}-${answer}`,
    state: { ...connectedApps, platform: "darwin", agentApps: noApps, ownerChangesOnInstall: true }, act: async page => {
      await openApps(page);
      await appButton(page, "Install: Claude Code").click();
      await page.locator("#apps-owner.warning").waitFor();
      await page.evaluate(answer => { window.__renderState.ownershipAnswer = answer; }, answer);
      const reads = await page.evaluate(() => window.__renderState.ownershipReads ?? 0);
      if (then === "stale-after-list") await page.evaluate(() => { window.__renderState.holdOwnership = true; });
      await page.locator("#apps-fix-connection").click();
      if (then === "stale-after-list") await page.waitForFunction(reads => (window.__renderState.ownershipReads ?? 0) > reads && typeof window.__releaseOwnership === "function", reads, PRESS_READ);
      else await page.waitForFunction(() => !document.querySelector("[data-action-progress]"));
    }, expect: async page => {
      const unknownTitle = "Cotal couldn’t check which copy runs the background service";
      if (then !== "stale-after-list") assert.equal(await page.locator("#connection-title").textContent(), unknownTitle, "the unreadable check is shown first");
      else assert.equal(await page.evaluate(() => typeof window.__releaseOwnership), "function", "the press's ownership read is held before the list");
      const before = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads ?? 0, setups: (window.__renderState.setupRequests ?? []).length }));
      await page.evaluate(says => {
        const state = window.__renderState;
        if (says) { state.appManagement = "other-copy"; state.serviceOwner = { kind: "app" }; }
        else { state.appManagement = "service"; delete state.serviceOwner; }
        state.agentApps = state.agentApps.map(app => app.name === "claude" ? { ...app, state: "missing", missing: ["claude"] } : app);
      }, then === "list-says-other");
      await openApps(page);
      await page.waitForFunction(says => says ? !!document.querySelector("#apps-owner.warning") : document.querySelector("#apps-owner").hidden, then === "list-says-other");
      if (then === "stale-after-list") {
        await page.evaluate(() => window.__releaseOwnership());
        await page.waitForFunction(() => !document.querySelector("[data-action-progress]"));
      }
      await page.click("#view-connection");
      const title = await page.locator("#connection-title").textContent();
      if (then === "list-says-other") assert.equal(title, unknownTitle, "a list is no ownership evidence: the unknown-owner card stays");
      else {
        assert.notEqual(title, unknownTitle, "the supported list retired the app-specific unknown prompt");
        assert.notEqual(title, "Another copy of Cotal runs the background service");
        await openApps(page);
        assert.equal(await appButton(page, "Install: Claude Code").isEnabled(), true, "Install is back");
        assert.equal(await page.locator("#apps-owner").isHidden(), true, "no app-only advice comes back");
      }
      assert.equal(await page.evaluate(() => (window.__renderState.setupRequests ?? []).length) - before.setups, 0, "the list authorizes no setup");
      assert.equal(await page.evaluate(() => window.__renderState.ownershipReads ?? 0) - before.reads, 0, "a list is not an ownership check");
    } }))),

  // Positive control: the press gets a real answer that another copy runs the service. A later supported list brings back
  // Install, and the independently proved warning on Home stays.
  { name: "agent-apps-fix-connection-proved-other-then-supported-list", state: { ...connectedApps, platform: "darwin", agentApps: noApps, ownerChangesOnInstall: true }, act: async page => {
    await openApps(page);
    await appButton(page, "Install: Claude Code").click();
    await page.locator("#apps-owner.warning").waitFor();
    const reads = await page.evaluate(() => window.__renderState.ownershipReads ?? 0);
    await page.locator("#apps-fix-connection").click();
    await page.waitForFunction(reads => (window.__renderState.ownershipReads ?? 0) > reads && !document.querySelector("[data-action-progress]"), reads, PRESS_READ);
  }, expect: async page => {
    assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service", "the press proved another copy");
    const before = await page.evaluate(() => ({ reads: window.__renderState.ownershipReads ?? 0, setups: (window.__renderState.setupRequests ?? []).length }));
    await page.evaluate(() => {
      const state = window.__renderState;
      state.appManagement = "service";
      state.agentApps = state.agentApps.map(app => app.name === "claude" ? { ...app, state: "missing", missing: ["claude"] } : app);
    });
    await openApps(page);
    await page.waitForFunction(() => document.querySelector("#apps-owner").hidden);
    assert.equal(await appButton(page, "Install: Claude Code").isEnabled(), true, "Install is back");
    await page.click("#view-connection");
    assert.equal(await page.locator("#connection-title").textContent(), "Another copy of Cotal runs the background service", "the proved warning stays");
    assert.equal(await page.evaluate(() => (window.__renderState.setupRequests ?? []).length) - before.setups, 0);
    assert.equal(await page.evaluate(() => window.__renderState.ownershipReads ?? 0) - before.reads, 0, "a list is not an ownership check");
  } },

];

// Audit regressions use the same real UI entry points as the original fixtures.
const auditCase = (source, name, expect) => {
  const original = scenarios.find(scenario => scenario.name === source);
  assert.ok(original, `audit fixture exists: ${source}`);
  scenarios.push({ ...original, name, expect: async page => {
    if (original.expect) await original.expect(page);
    await expect(page);
  } });
};
// "Show this space" highlights the row it names for about 1.5 s: the mark is gone afterwards, a second press restarts it, and
// under reduced motion it shows and clears without any animation on the row.
const highlightOf = page => page.evaluate(() => document.querySelector('#connected-spaces li[data-space="acme-team"]')?.hasAttribute("data-highlight") ?? null);
for (const reduced of [false, true]) {
  auditCase("settled-space-refused", `show-this-space-highlight${reduced ? "-reduced-motion" : ""}`, async page => {
    if (reduced) await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await highlightOf(page), false, "no highlight before the press");
    await page.click("#open-row");
    assert.equal(await highlightOf(page), true, "the row is highlighted in the same frame");
    if (reduced) {
      const moving = await page.evaluate(() => document.getAnimations({ subtree: true }).filter(a => a.effect?.target?.closest?.('#connected-spaces li[data-space="acme-team"]')).length);
      assert.equal(moving, 0, "reduced motion: nothing animates on the row");
    }
    await page.waitForTimeout(1000);
    await page.click("#open-row");
    await page.waitForTimeout(900);
    assert.equal(await highlightOf(page), true, "a second press restarted it: still shown 1.9 s after the first");
    await page.waitForFunction(() => !document.querySelector('#connected-spaces li[data-space="acme-team"]').hasAttribute("data-highlight"), undefined, { timeout: 3000 });
    assert.equal(await highlightOf(page), false, "the highlight is gone afterwards");
  });
}
for (const source of ["settings-available", "settings-missing", "audit-pin-offer", "audit-pin-message"]) {
  auditCase(source, `audit-e1-${source}`, async page => {
    await page.locator("#release-notes").scrollIntoViewIfNeeded();
    const geometry = await page.locator("#settings-panel").evaluate(card => {
      const about = document.querySelector("#settings-versions").closest(".settings-row");
      const main = card.closest("main");
      const box = main.getBoundingClientRect();
      const row = about.getBoundingClientRect();
      return { nestedScroll: getComputedStyle(card).overflowY,
        scroll: main.scrollHeight - main.clientHeight,
        contained: row.top >= box.top - 1 && row.bottom <= box.bottom + 1 };
    });
    console.log(`${source} Settings geometry: ${JSON.stringify(geometry)}`);
    assert.equal(geometry.contained, true, "About is fully reachable in the main scroller");
    assert.doesNotMatch(geometry.nestedScroll, /^(auto|scroll)$/, "Settings has no separate scroller");
  });
}
auditCase("audit-pin-message", "audit-e4-pin-message-order", async page => {
  const renders = [];
  for (let render = 0; render < 3; render++) {
    renders.push(await page.locator("#settings-startup").evaluate(startup => {
      const preferences = startup.querySelector("#preferences");
      const message = startup.querySelector("#pin-availability");
      return !!preferences && !!message && !!(preferences.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING)
        && preferences.getBoundingClientRect().bottom <= message.getBoundingClientRect().top;
    }));
    await page.click("#check-updates");
    await page.waitForFunction(() => !document.querySelector("#check-updates").disabled);
  }
  console.log(`E4 startup order: ${JSON.stringify(renders)}`);
  assert.deepEqual(renders, [true, true, true], "E4: Open at login precedes the pin message across repeated Settings renders");
});
auditCase("audit-move-offer", "audit-e4-move-offer-spacing", async page => {
  const spacing = await page.locator("#move-offer").evaluate(offer => {
    const style = getComputedStyle(offer);
    const explanation = document.querySelector("#service-explanation").getBoundingClientRect();
    return { margin: parseFloat(style.marginTop), divider: parseFloat(style.borderTopWidth),
      gap: offer.getBoundingClientRect().top - explanation.bottom };
  });
  assert.ok(spacing.margin >= 16 && spacing.divider >= 1 && spacing.gap >= 16,
    `E4: move offer has a top divider and breathing room: ${JSON.stringify(spacing)}`);
});
auditCase("account-signout-disconnect-refusal", "audit-e5-post-signout-labels", async page => {
  const copy = await page.locator("#account-outcome").textContent();
  console.log(`E5 signout disconnect refusal: ${copy}`);
  assert.match(copy, /Research/, "E5: sign-out disconnect refusal names Research");
  assert.doesNotMatch(copy, /acme-team|research/, "E5: sign-out disconnect refusal does not fall back to raw slugs");
  await page.click("#view-connection");
  assert.deepEqual(await page.locator('[data-testid="connected-space-row"] strong').allTextContents(),
    ["Acme team", "Research"], "E5: Connected view retains labels after sign-out refusal");
});
for (const outcome of ["success", "partial", "refusal", "unknown"]) {
  auditCase(`account-disconnect-${outcome}`, `audit-e5-disconnect-${outcome}-labels`, async page => {
    const copy = await page.locator("#account-outcome").textContent();
    console.log(`E5 disconnect ${outcome}: ${copy}`);
    assert.match(copy, /Acme team:/, `E5: ${outcome} outcome names Acme team`);
    assert.match(copy, /Research:/, `E5: ${outcome} outcome names Research`);
    assert.doesNotMatch(copy, /(?:acme-team|research):/, `E5: ${outcome} outcome does not use raw slug labels`);
  });
}

// An agent row whose agent goes missing and returns while the row's removal fade runs. A paused fade ends only when the cell finishes it.
const returnState = { installed: true, signedIn: true, connected: true, agentTerminal: true, agents: [runningWriter] };
const returnCounts = { omitted: "(could not read)", empty: "(0)", unreadable: "(could not read)" };
const returnOps = ["agent-stop", "agent-terminal"];
const rowsShown = page => page.locator("#agent-list .agent-row").count();
const buttonsShown = page => page.locator("#agent-list button").count();
const enabledShown = page => page.locator("#agent-list button:visible:enabled").count();
const focusedId = page => page.evaluate(() => document.activeElement?.id);
const countIs = (page, text) => page.waitForFunction(text => document.querySelector("#agents-heading .agent-count")?.textContent === text, text, PRESS_READ);
const pushAgents = (page, kind) => page.evaluate(({ kind, row }) => {
  const state = window.__renderState, agent = row.agents[0];
  const marked = { ...agent, model: "pushed-model" };
  state.omitAgents = kind === "omitted";
  state.agents = { omitted: [], empty: [], unreadable: [{ space: row.space, state: "unreadable" }], present: [row],
    marked: [{ ...row, agents: [marked] }], replaced: [{ ...row, agents: [{ ...marked, lifecycleUid: "lc-writer-2" }] }] }[kind];
  window.__pushStatus();
}, { kind, row: runningWriter });
const holdFades = page => page.evaluate(() => {
  const animate = Element.prototype.animate;
  window.__fades = [];
  Element.prototype.animate = function (...args) {
    const animation = animate.apply(this, args);
    if (this.classList.contains("agent-row")) { animation.pause(); window.__fades.push(animation); }
    return animation;
  };
});
const holdAgentRequests = page => page.evaluate(() => {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__agentRequests = [];
  window.__TAURI_INTERNALS__.invoke = (command, args) => {
    if (command !== "daemon_request" || !["agent-stop", "agent-terminal"].includes(args.request.op)) return invoke(command, args);
    window.__agentRequests.push(args.request);
    return new Promise(resolve => { window.__releaseAgent = success => resolve(success ? { v: 1, event: "result", ok: true, result: { started: true } } : { v: 1, event: "result", ok: false, error: { code: "TARGET_NOT_FOUND", message: "The selected local agent is no longer running." } }); });
  };
});
const readyReturnRow = async (page, prepare) => {
  await page.click("#view-running");
  await page.locator("#agent-list .agent-row button:visible").first().waitFor();
  await prepare(page);
};
const leave = async (page, kind) => { await pushAgents(page, kind); await countIs(page, returnCounts[kind]); };
const comeBack = async (page) => {
  await pushAgents(page, "present");
  await countIs(page, "(1)");
  await page.evaluate(() => { for (const fade of window.__fades) fade.finish(); });
  await page.waitForTimeout(230);
};
const expectReturned = async (page, label) => {
  assert.equal(await rowsShown(page), 1, `${label}: rows`);
  assert.equal(await enabledShown(page), 2, `${label}: enabled buttons`);
  assert.equal(await page.locator("#agents-heading .agent-count").textContent(), "(1)", `${label}: count`);
};

for (const kind of Object.keys(returnCounts)) {
  scenarios.push({
    name: `agents-row-return-bug-${kind}`,
    state: returnState,
    act: page => readyReturnRow(page, holdFades),
    expect: async page => {
      await leave(page, kind);
      await comeBack(page);
      await expectReturned(page, `${kind}, back within the fade`);
    },
  });
  for (const op of returnOps) {
    scenarios.push({
      name: `agents-row-return-design-${kind}-${op}`,
      state: returnState,
      act: page => readyReturnRow(page, async page => { await holdFades(page); await page.locator(`#agent-list button[data-op="${op}"]`).focus(); }),
      expect: async page => {
        await leave(page, kind);
        assert.equal(await rowsShown(page), 0, `${kind}: rows while the agent is missing`);
        assert.equal(await buttonsShown(page), 0, `${kind}: buttons while the agent is missing`);
        assert.equal(await focusedId(page), "agents-heading", `${kind}: focus while the agent is missing`);
        await comeBack(page);
        await expectReturned(page, `${kind}, back within the fade`);
        assert.equal(await focusedId(page), "agents-heading", `${kind}: focus after the return`);
      },
    });
  }
}

// Pressing twice sends one request. Whatever the next status says, the pressed row keeps its pending state until the held reply is released.
const heldCases = [["design", "empty", 0], ["design", "unreadable", 0], ["control", "marked", 2], ["design", "replaced", 2]];
for (const op of returnOps) for (const [label, kind, enabledAfter] of heldCases) {
  scenarios.push({
    name: `agents-row-return-held-${label}-${kind}-${op}`,
    state: returnState,
    act: page => readyReturnRow(page, holdAgentRequests),
    expect: async page => {
      await page.evaluate(op => {
        const button = document.querySelector(`#agent-list button[data-op="${op}"]`);
        window.__pressedButton = button;
        button.click(); button.click();
      }, op);
      await page.waitForFunction(() => window.__agentRequests.length > 0, undefined, PRESS_READ);
      assert.equal(await enabledShown(page), 0, "disabled at once");
      assert.deepEqual(await page.evaluate(() => window.__agentRequests), [{ op, space: "acme-team", lifecycleUid: "lc-writer" }], "one request, only op, space and the original lifecycleUid");
      await pushAgents(page, kind);
      if (kind === "empty" || kind === "unreadable") await countIs(page, returnCounts[kind]);
      else await page.getByText("Codex · pushed-model").waitFor();
      if (kind === "unreadable") assert.equal(await rowsShown(page), 0, "rows after an unreadable status");
      else assert.equal(await rowsShown(page), 1, `rows after a ${kind} status`);
      if (kind === "empty") assert.doesNotMatch(await page.locator(".agent-time").textContent(), /^Running/, "the pending row does not claim Running");
      if (kind === "replaced") assert.equal(await page.evaluate(() => window.__pressedButton.isConnected), false, "the pressed button is a different one");
      assert.equal(await enabledShown(page), kind === "replaced" ? 2 : 0, `enabled buttons after a ${kind} status`);
      await page.evaluate(() => window.__releaseAgent());
      await page.waitForFunction(() => document.querySelector("#running-message").textContent.includes("The selected local agent is no longer running."), undefined, PRESS_READ);
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => window.__agentRequests.length), 1, "no replay after TARGET_NOT_FOUND");
      assert.equal(await enabledShown(page), enabledAfter, `enabled buttons after the reply`);
    },
  });
}

scenarios.push(...runningAccountCases(returnState, page => readyReturnRow(page, holdAgentRequests)));
for (const op of returnOps) scenarios.push({
  name: `running-same-name-two-spaces-${op}`,
  state: { ...returnState, agents: [runningWriter, { ...runningWriter, space: "research" }] },
  act: page => readyReturnRow(page, holdAgentRequests),
  expect: async page => {
    // The bridge addresses a lifecycle within its space. Use identical visible names and IDs to isolate that boundary.
    const row = space => page.locator("#agent-list .agent-row").filter({ has: page.locator(".agent-space", { hasText: space }) });
    const first = row("acme-team"), second = row("research");
    await countIs(page, "(2)");
    await first.locator(`button[data-op="${op}"]`).click();
    await page.waitForFunction(() => window.__agentRequests.length === 1, undefined, PRESS_READ);
    await page.evaluate(() => { window.__firstReply = window.__releaseAgent; });
    assert.equal(await first.locator("button:disabled").count(), 2);
    assert.equal(await second.locator("button:enabled").count(), 2);
    await second.locator(`button[data-op="${op}"]`).click();
    await page.waitForFunction(() => window.__agentRequests.length === 2, undefined, PRESS_READ);
    await page.evaluate(() => {
      window.__renderState.agents = window.__renderState.agents.filter(item => item.space === "research");
      window.__pushStatus();
    });
    await countIs(page, "(1)");
    assert.equal(await first.locator(".agent-time").innerText(), op === "agent-stop" ? "Stopping…" : "Opening…");
    assert.equal(await enabledShown(page), 0);
    await page.evaluate(() => window.__releaseAgent(true));
    await second.locator('button:enabled').first().waitFor();
    assert.equal(await first.locator("button:disabled").count(), 2);
    await page.evaluate(() => window.__firstReply(false));
    await first.waitFor({ state: "detached" });
    await expectReturned(page, "only the second writer remains");
    assert.equal(await second.locator("button:enabled").count(), 2);
    assert.match(await page.locator("#running-message").innerText(), /writer \(acme-team\):/);
    assert.deepEqual(await page.evaluate(() => window.__agentRequests), ["acme-team", "research"].map(space => ({ op, space, lifecycleUid: "lc-writer" })));
  },
});
scenarios.push({ name: "running-first-frame", state: returnState, expect: async page => {
  const tabs = page.locator('#desktop-views [role="tab"]');
  assert.deepEqual(await tabs.evaluateAll(items => items.map(tab => tab.id)), ["view-connection", "view-apps", "view-running", "view-settings"]);
  assert.equal(await page.locator("#agent-list").count(), 1);
  const running = page.getByRole("tab", { name: "Running", exact: true });
  assert.equal(await running.count(), 1);
  await running.evaluate(tab => {
    window.__runningFrame = new Promise(resolve => tab.addEventListener("click", () => requestAnimationFrame(() => {
      resolve({ selected: tab.ariaSelected, focused: document.activeElement === tab, pane: tab.getAttribute("aria-controls"),
        visible: [...document.querySelectorAll('main [role="tabpanel"]')].filter(el => el.getClientRects().length).map(el => el.id) });
    }), { once: true }));
  });
  await running.click();
  assert.deepEqual(await page.evaluate(() => window.__runningFrame), { selected: "true", focused: true, pane: "running-panel", visible: ["running-panel"] });
  const check = async id => {
    assert.equal(await focusedId(page), id);
    assert.deepEqual(await tabs.evaluateAll(items => items.filter(tab => tab.tabIndex === 0).map(tab => tab.id)), [id]);
    assert.equal(await page.getByRole("tab", { selected: true }).getAttribute("id"), id);
    assert.equal(await page.getByRole("tabpanel").getAttribute("aria-labelledby"), id);
  };
  await check("view-running");
  for (const [key, name] of [["ArrowDown", "settings"], ["ArrowRight", "connection"], ["ArrowUp", "settings"], ["ArrowLeft", "running"], ["Home", "connection"], ["End", "settings"]]) {
    await page.keyboard.press(key);
    await check(`view-${name}`);
  }
} });

scenarios.push({ name: "running-inventory", state: returnState, act: page => page.click("#view-running"), expect: async page => {
  const list = await page.locator("#agent-list").elementHandle();
  const missed = { space: "research", state: "unreadable" };
  const withdrawn = { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: false, observed: "removed on this computer" }] };
  const states = [
    [null, "could not read", 0, "Agent list unavailable."], [[], "0", 0, ""],
    [[runningWriter, missed], "could not read", 1, "Could not read agents in research."],
    [[runningWriter, { ...missed, starting: true }], "1 so far", 1, "Agents in research show here once it has started."],
    [[runningWriter], "1", 1, ""], [[runningWriter], "0", 0, "", withdrawn],
    [[runningWriter], "1", 1, ""], [null, "could not read", 0, "Agent list unavailable."],
  ];
  for (const [agents, count, rows, warning, account] of states) {
    await page.evaluate(({ agents, account }) => {
      Object.assign(window.__renderState, { agents, account, omitAgents: agents === null });
      window.__pushStatus();
    }, { agents, account });
    await countIs(page, `(${count})`);
    assert.equal(await page.getByRole("heading", { name: `Running in visible spaces (${count})`, exact: true }).count(), 1);
    assert.equal(await rowsShown(page), rows);
    assert.equal(await enabledShown(page), rows * 2);
    assert.equal(await page.locator("#agents-empty").isVisible(), !warning && !rows);
    assert.equal(await page.locator("#agents-unavailable").isVisible(), !!warning);
    if (warning) assert.equal(await page.locator("#agents-unavailable").innerText(), warning);
    assert.ok(await list.evaluate(node => node === document.querySelector("#agent-list")));
  }
} });

for (const op of returnOps) scenarios.push({ name: `running-${op}`, state: returnState,
  act: page => readyReturnRow(page, holdAgentRequests), expect: async page => {
    const selector = `#agent-list button[data-op="${op}"]`;
    const old = await page.locator(selector).elementHandle();
    const home = await page.locator("#refusal-detail").textContent();
    await pushAgents(page, "replaced");
    await page.getByText("Codex · pushed-model").waitFor();
    await old.evaluate(button => button.click());
    assert.deepEqual(await page.evaluate(() => window.__agentRequests), []);
    assert.deepEqual(await page.locator(selector).evaluate(button => {
      button.click(); button.click();
      return [button.disabled, !!document.querySelector("#running-panel [data-action-progress]")?.getClientRects().length];
    }), [true, true]);
    await page.waitForFunction(() => window.__agentRequests.length > 0, undefined, PRESS_READ);
    await page.evaluate(() => window.__releaseAgent());
    await page.locator("#running-message").filter({ hasText: "The selected local agent is no longer running." }).waitFor();
    assert.equal(await page.locator(selector).isEnabled(), true);
    assert.equal(await page.locator("#refusal-detail").textContent(), home);
    assert.deepEqual(await page.evaluate(() => window.__agentRequests), [{ op, space: "acme-team", lifecycleUid: "lc-writer-2" }]);
  } });

// Exercise both elapsed labels that gave the same folder different amounts of room.
for (const hour of [1, 3]) scenarios.push({ name: `running-folder-4d-${hour}h`, state: returnState,
  act: async page => {
    await page.clock.setFixedTime(new Date(Date.parse(runningWriter.agents[0].startedAt) + (96 + hour) * 3_600_000));
    await page.click("#view-running");
    await pushAgents(page, "marked");
  }, expect: async page => {
    await page.getByText("Codex · pushed-model").waitFor();
    assert.equal(await page.locator(".agent-time").innerText(), `Running · 4d ${hour}h`);
    const path = await page.locator(".agent-path").evaluate(el => {
      const head = el.querySelector(".agent-path-head"), tail = el.querySelector(".agent-path-tail");
      const a = head.getBoundingClientRect(), b = tail.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(head);
      return { title: head.title + tail.title, adjacent: a.right === b.left, contained: b.right <= el.getBoundingClientRect().right,
        excess: range.getBoundingClientRect().right - a.right, width: a.width, scroll: head.scrollWidth, client: head.clientWidth };
    });
    console.log(`Running folder 4d ${hour}h at ${page.viewportSize().width}:`, path);
    assert.equal(path.title, runningWriter.agents[0].cwd);
    assert.ok(path.adjacent && path.contained, "the two path segments fit without overlapping");
    assert.ok(path.excess <= 1, `the short folder prefix must fit at 4d ${hour}h (excess ${path.excess}px)`);
    const width = await page.locator(".agent-folder").evaluate(el => el.getBoundingClientRect().width);
    const other = hour === 1 ? 3 : 1;
    await page.clock.setFixedTime(new Date(Date.parse(runningWriter.agents[0].startedAt) + (96 + other) * 3_600_000));
    await pushAgents(page, "marked");
    await page.getByText(`Running · 4d ${other}h`, { exact: true }).waitFor();
    const after = await page.locator(".agent-folder").evaluate(el => {
      const folder = el.getBoundingClientRect(), row = el.closest(".agent-row");
      const time = row.querySelector(".agent-time").getBoundingClientRect();
      const buttons = row.querySelector(".agent-actions").getBoundingClientRect();
      return { width: folder.width, clearOfTime: folder.top >= time.bottom || folder.right <= time.left,
        clearOfButtons: folder.right <= buttons.left || folder.bottom <= buttons.top };
    });
    assert.equal(after.width, width, "the elapsed label cannot take space away from a folder");
    assert.ok(after.clearOfTime && after.clearOfButtons, "folder, time and actions stay separate");
  } });

scenarios.push({ name: "running-scroll-from-home", state: { ...returnState, agents: [{ ...runningWriter,
  agents: Array.from({ length: 24 }, (_, i) => ({ ...runningWriter.agents[0], name: `writer-${i+1}`, lifecycleUid: `lc-${i+1}`, cwd: "/work" })) }] },
  expect: async page => {
    await page.waitForFunction(() => document.querySelectorAll("#agent-list .agent-row").length === 24, undefined, PRESS_READ);
    assert.ok(await page.locator("#agent-list").isHidden());
    await page.click("#view-running");
    const main = page.locator("main"), last = page.getByRole("button", { name: "Stop writer-24", exact: true });
    const distance = await main.evaluate(el => el.scrollHeight - el.clientHeight);
    assert.ok(distance > 0, "the pane has to scroll");
    assert.ok(await last.evaluate(el => el.getBoundingClientRect().top >= innerHeight), "the last action starts offscreen");
    await main.hover();
    await page.mouse.wheel(0, distance + 100);
    await page.waitForFunction(() => {
      const main = document.querySelector("main");
      return main.scrollTop >= main.scrollHeight - main.clientHeight - 1;
    }, undefined, PRESS_READ);
    assert.ok(await last.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && el === document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    }), "a pointer can reach the last Stop without pressing it");
    await page.click("#view-connection");
    assert.equal(await main.evaluate(el => el.scrollTop), 0);
  } });

// A disconnect reply is not the final space inventory. Keep the two panes on the same status.
for (const removed of [true, false]) scenarios.push({
  name: `running-during-remove-${removed ? "confirmed" : "refused"}`,
  state: { ...returnState, multiple: true, holdDisconnect: true, readyAccountSpaces: true,
    account: { mode: "account", hostSupport: "supported", spaces: ["acme-team", "research"].map(space => ({ space, desired: true, observed: "connected" })) },
    agents: [runningWriter, { space: "research", state: "read", agents: [{ ...runningWriter.agents[0], name: "reviewer", lifecycleUid: "lc-reviewer" }] }] },
  expect: async page => {
    await page.waitForFunction(() => window.__pushStatus && document.documentElement.dataset.watchMode === "push", undefined, PRESS_READ);
    const row = page.locator('#connected-spaces [data-space="acme-team"]');
    const remove = row.getByRole("button", { name: "Remove Acme team", exact: true });
    const question = row.locator(".remove-confirmation");
    const requests = () => page.evaluate(() => window.__renderState.accountRequests);
    const progress = page.getByRole("status").filter({ hasText: /^Removing Acme team from this computer…$/ });
    await remove.click();
    assert.ok(await question.isVisible());
    await question.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(await requests(), [], "Cancel does not disconnect");
    await remove.click();
    await question.getByRole("button", { name: "Remove", exact: true }).click();
    await page.waitForFunction(() => typeof window.__releaseDisconnect === "function", undefined, PRESS_READ);
    assert.ok(await remove.isDisabled());
    assert.ok(await progress.isVisible());
    await page.click("#view-running");
    assert.equal(await enabledShown(page), 4, "neither space has been withdrawn yet");
    assert.ok(await progress.isHidden(), "Home progress does not follow the user into Running");
    await page.evaluate(() => { window.__renderState.holdSelectionStatus = true; window.__releaseDisconnect(); });
    await page.waitForFunction(() => typeof window.__releaseSelectionStatus === "function", undefined, PRESS_READ);
    await page.click("#view-connection");
    assert.ok(await progress.isVisible(), "the result still needs a status read");
    assert.ok(await remove.isDisabled());
    await page.click("#view-running");
    await page.evaluate(removed => {
      const state = window.__renderState, space = state.account.spaces[0];
      if (removed) Object.assign(space, { desired: false, observed: "removed on this computer" });
      else space.lastRefusal = "local removal could not stop the space; inspect daemon status";
      state.agents[1].agents[0].model = "checked";
      state.holdSelectionStatus = false;
      window.__releaseSelectionStatus();
    }, removed);
    await page.getByText("Codex · checked", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await page.locator("#view-running").getAttribute("aria-selected"), "true");
    assert.deepEqual(await page.locator("#agent-list .agent-name").allTextContents(), removed ? ["reviewer"] : ["writer", "reviewer"]);
    assert.equal(await enabledShown(page), removed ? 2 : 4);
    await page.click("#view-connection");
    assert.ok(await progress.isHidden());
    if (removed) assert.equal(await row.count(), 0);
    else assert.equal(await row.locator(".space-state").textContent(), "Couldn't remove this space from this computer.");
    assert.deepEqual(await requests(), [{ op: "service-disconnect", space: "acme-team", reviewed: { agents: [] } }]);
    assert.equal(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["setup", "space-intent", "agent-stop"].includes(op)).length), 0);
  },
});

scenarios.push(...restoreCases, ...appsFocusCases(appState, openApps));
for (const platform of ["darwin", "win32", "linux"]) for (const receipt of [false, true]) scenarios.push({
  name: `activation-space-${platform}-${receipt ? "installed" : "plain"}`,
  state: { installed: true, signedIn: true, connected: true, platform,
    ...(receipt ? { appReceipt: { schema: 1, from: "0.155.0", target: "0.156.0", phase: "installed", reopen: true } } : {}),
    account: { mode: "account", hostSupport: "supported", spaces: [{ space: "acme-team", desired: true, observed: "connected" }] },
    generation: { installed: "0.156.0", running: "0.155.0", state: "preparing", waiting: "activation failed: obsolete" },
  },
  expect: async page => {
    await page.waitForFunction(() => window.__pushStatus && window.__renderState.nativeConnection?.connected);
    const line = page.locator("#applied-update");
    assert.equal(await line.innerText(), "Preparing the Cotal update…");
    for (const id of ["another-space", "dashboard"]) assert.equal(await page.locator(`#${id}:visible:enabled`).count(), 1);
    await page.locator("#dashboard").focus();
    await page.evaluate(() => {
      const state = window.__renderState;
      state.account.spaces[0].observed = "starting";
      state.managers = [{ space: "acme-team", state: "starting" }];
      window.__pushStatus();
    });
    await page.waitForFunction(() => window.__renderState.nativeConnection?.label === "Reconnecting");
    assert.equal(await page.evaluate(() => document.activeElement.id), "connection-title");
    for (const phase of ["preparing", "retry-pending", "attempt-failed", "unknown"]) {
      await page.evaluate(phase => { window.__renderState.generation.state = phase; window.__pushStatus(); }, phase);
      const expected = { preparing: "Preparing the Cotal update…", "retry-pending": "Cotal will try switching versions again.", "attempt-failed": "Cotal couldn't switch to the new version.", unknown: "Cotal couldn't confirm the new version is running." }[phase];
      await page.waitForFunction(value => document.querySelector("#applied-update").textContent === value, expected);
      assert.equal(await line.isVisible(), true);
      assert.equal(await page.locator("#connected-spaces .space-word").innerText(), "Reconnecting");
      assert.deepEqual(await page.evaluate(() => window.__renderState.nativeConnection), { label: "Reconnecting", connected: false });
      assert.equal(await page.locator("#another-space:visible, #dashboard:visible").count(), 0);
      assert.doesNotMatch(await page.locator("main").innerText(), /Your agents keep running|obsolete/);
    }
    await page.evaluate(() => {
      const state = window.__renderState;
      state.account.spaces[0].observed = "connected";
      delete state.managers;
      delete state.generation;
      window.__pushStatus();
    });
    await page.waitForFunction(() => window.__renderState.nativeConnection?.connected);
    assert.equal(await page.locator("#another-space:visible, #dashboard:visible").count(), 2);
    assert.deepEqual(await page.evaluate(() => window.__renderState.daemonOps.filter(op => ["setup", "install", "space-intent", "service-disconnect", "restart"].includes(op))), []);
  },
});
for (const ready of [true, false]) scenarios.push({
  name: `review-removed-answering-${ready ? "ready" : "no-identity"}`,
  state: { installed: true, signedIn: true, connected: true, multiple: true,
    account: { mode: "account", hostSupport: "supported", spaces: [
      { space: "acme-team", desired: false, observed: "removed on this computer" },
      { space: "research", desired: true, observed: "connected" },
    ] }, managers: [
      { space: "acme-team", state: "answering", ...(ready ? { instanceId: "old-host", connectors: [{ agent: "codex", state: "available" }] } : {}) },
      { space: "research", state: "answering", instanceId: "working-host", connectors: [{ agent: "codex", state: "available" }] },
    ] },
  expect: async page => {
    const review = page.getByTestId("review-space-row"), using = page.getByTestId("connected-space-row");
    assert.deepEqual(await using.locator("strong").allTextContents(), ["Research"]);
    assert.deepEqual(await review.locator("strong").allTextContents(), ["Acme team"]);
    assert.equal(await review.locator(".space-word").innerText(), "Needs you");
    assert.deepEqual(await review.locator("button").allTextContents(), ["Check again"]);
    assert.equal(await page.getByTestId("other-space-row").count(), 0);
    const left = locator => locator.evaluate(el => el.getBoundingClientRect().left);
    const delta = Math.abs(await left(review.locator(".space-state")) - await left(using.locator(".space-state")));
    assert.ok(delta <= 1, `status columns differ by ${delta}px`);
    const start = await page.evaluate(() => window.__renderState.statusRequests);
    await review.getByRole("button", { name: "Check again for Acme team" }).click();
    await page.waitForFunction(n => window.__renderState.statusRequests > n, start, PRESS_READ);
    await page.locator("#review-spaces button:enabled").waitFor({ timeout: 5000 });
    await page.click("#another-space");
    await page.locator("#space:enabled").waitFor({ timeout: 5000 });
    assert.equal(await page.locator("#space").inputValue(), "");
    assert.equal(await page.locator('#space option[value="acme-team"]:enabled').count(), 0);
    const forbidden = ["space-intent", "setup", "service-disconnect", "manager-start", "repair-apply"];
    assert.deepEqual(await page.evaluate(ops => window.__renderState.daemonOps.filter(op => ops.includes(op)), forbidden), []);
  },
});

import { linuxUpdateScenarios } from "./linux-update-scenarios.mjs";
scenarios.push(...linuxUpdateScenarios);
